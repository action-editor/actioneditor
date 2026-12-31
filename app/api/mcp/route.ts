import {
	parseScheduledFor,
	ScheduleCallError,
	SCHEDULABLE_TOOLS,
	scheduleToolCall,
	takeScheduledFor,
} from "@/lib/mcp/scheduled-calls";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import { after, type AppRequest } from "@/src/web/http";
import { runUpkeepSoon } from "@/lib/fleet/upkeep";
import { isLivestreamAdminUser } from "@/lib/livestream/admin";
import { scheduledRunOnFor, takeRunOn, withRunOnPick } from "@/lib/mcp/run-on-arg";
import { siteGpuOfferNow } from "@/lib/site/settings";
import { withRunOn } from "@/lib/mcp/scheduled-run-on";
import type { McpUser } from "@/lib/mcp/api-key";
import { bearerChallengeHeaders, getMcpUser } from "@/lib/oauth/bearer";
import { hashArgs, logToolCall } from "@/lib/mcp/call-log";
import {
	findReusableJob,
	idempotencyKeyOf,
	isIdempotentTool,
} from "@/lib/mcp/idempotency";
import {
	allowMcpTool,
	type McpCatalog,
	requestedCatalog,
	resolveCatalog,
} from "@/lib/mcp/link-catalog";
import { isPublicSkillUri } from "@/lib/mcp/markdown-loader";
import {
	type McpClientIdentity,
	resolveMcpClientIdentity,
} from "@/lib/mcp/mcp-client";
import { rateLimited, rateLimitScope } from "@/lib/mcp/rate-limit";
import {
	advertiseOutputSchemaByDefault,
	getTool,
	listToolDescriptors,
} from "@/lib/mcp/registry";
import {
	isAccountAsk,
	type UpgradeAsk,
	upgradeAskFromBody,
	upgradeAskFromError,
	upgradeReply,
} from "@/lib/mcp/account-asks";
import {
	dispatchBrowserJob,
	dispatchWithinClientWindow,
} from "@/lib/mcp/relay";
import { listResources, readResource } from "@/lib/mcp/resources";
import { McpToolError, type ToolDef } from "@/lib/mcp/types";
import {
	describeCorrections,
	validateToolArgs,
} from "@/lib/mcp/validate-args";
import { withoutWorkflowStamps } from "@/lib/mcp/workflow-args";
import { withStoreAccount } from "@/lib/source/store/account";
import { getServiceSupabase } from "@/lib/supabase/service";
import { withAgentTrial } from "@/lib/job/requirements";
import { trialNoticeForTool } from "@/lib/plan/trial-credits";

/**
 * Remote MCP server (Streamable HTTP transport, JSON response mode).
 *
 * Exposes the content-pipeline tool registry (lib/mcp/registry.ts) to remote
 * MCP clients, authenticated with a personal API key (Authorization: Bearer
 * ec_...). Server-runtime tools execute here against Supabase; browser-runtime
 * tools are relayed to a connected browser session (lib/mcp/relay.ts).
 *
 * We implement the JSON-RPC handling directly (returning application/json per
 * POST) rather than wiring the SDK's Node-req/res transport, because App Router
 * route handlers use Web Request/Response. This is the transport's supported
 * "the server MAY respond with application/json" mode.
 *
 * GET returns a completed (not held-open) text/event-stream body. The spec
 * allows 405 when the server has no SSE notification stream; Claude.ai and
 * ChatGPT treat that 405 as a failed reconnect. Closing immediately keeps
 * POST JSON-only semantics and does not hold a Vercel invocation open.
 */

export const maxDuration = 300;

const PROTOCOL_VERSION = "2025-06-18";
// `title` is the name a client shows for the connection; `name` is its id,
// shown by clients that predate `title`.
const SERVER_INFO = { name: "action-editor", title: "Action Editor", version: "0.2.0" };

export const MCP_INSTRUCTIONS =
	"Follow result.nextStep.tool with result.nextStep.args; when a result includes askUser, put that question to the user first. A nextStep without tool ends the chain: its alternatives are only for when the user asks. A result with status 'running' carries jobId: poll mcp_job_status { jobId, waitMs: 55000 } until done, then follow result.nextStep. " +
	"Unsure which tool does something: capabilities_find. Skills at action-editor://skills/<slug> hold the rules a schema cannot (append #heading to read one section). Read the one a tool description names before calling it: " +
	"action-editor://skills/template-authoring before any editor_* call; action-editor://skills/publish-workflow before an empty pipeline or template→publish; action-editor://skills/clip-pipeline before sources → clip ideas → generate_videos_from_clips; action-editor://skills/template-components before template_component_list / compose / insert; action-editor://skills/motion-graphics before editor_set_motion or a graphic insert; action-editor://skills/scene3d before editor_add_scene3d / editor_add_object3d; action-editor://skills/choose-a-voice before narration or cloning; action-editor://skills/ai-content before pipeline_generate_ai_content, editor_ai_scene, editor_animate_scene, editor_compose_image or avatar_* generate; action-editor://skills/media-understand before media_understand; action-editor://skills/sets before set_create / set_generate_room; action-editor://skills/product-lab before product_lab_*; action-editor://skills/where-jobs-run before worker_use, editor_begin, source_transcribe, generate_social_meta, queue_qc_render or a clone: voice; action-editor://skills/livestream before livestream_*. " +
	"Invariants: A clip in review goes out only when the user approves it: ask them, then pass userApproved: true. If After videos is Leave in review, do not call queue_auto_schedule unless the user asks. Before editor_begin, pipeline_list and ask which pipeline the video should live on. editor_set_project bindMergeField uses key, not mergeKey. editor_add_object3d op take uses path, not waypoints; op speech uses mediaId or audioUrl. Do not pass a Chrome instanceId into Comfy tools; worker_prefetch takes bundle, not id. " +
	"Each open template is its own editor session: editor_begin and editor_open return sessionId; pass it on later editor_* calls only when more than one template is open (a quiet saved session wakes on the next edit). " +
	"Arguments are repaired before a tool runs (near-miss keys, enum spellings, types) and the result says so; a rejected call carries retry.args — resend it with the missing fields. Generation tools accept idempotencyKey; a repeat with the same key returns the job already started. " +
	"Do not call livestream_start unless you are support@. (The catalog page action-editor://skills/tool-reference is generated from tools/list; capabilities_find is the cheaper lookup.)";

/**
 * What a `?catalog=guided` connection is told instead of MCP_INSTRUCTIONS: a
 * small model gets five sentences it can hold, and every macro tool's result
 * carries the next call in `nextStep`.
 */
export const GUIDED_INSTRUCTIONS =
	"This connection uses the guided catalog. Call capabilities_find with a few words of what the user wants to learn which tool does it and the arguments it takes. " +
	"Follow result.nextStep.tool with result.nextStep.args; a nextStep without tool means stop there. When a result has status 'running', call check_status with its jobId. " +
	"When a result includes askUser, put that question to the user before calling the tool. " +
	"Before narrate, talking_scene or publish, the editor must be open: editor_begin (new) or editor_open (existing template). " +
	"If a call is rejected, the error carries retry.args: send that call again with the missing fields filled in.";

const LIVESTREAM_INSTRUCTIONS =
	" Livestream playlists (create/add/remove/reorder/obs_link) are for every account; livestream_start/stop/speak are support@ and push RTMP from a worker. Details: action-editor://skills/livestream.";

const FLEET_INSTRUCTIONS =
	" Fleet (support@): worker_fleet lists Clore boxes; worker_status + worker_use occupy one; worker_test / worker_chrome_reload / worker_rtmp / worker_dedicate / worker_cordon / worker_llm pin work to instanceId. Stream keys live on the box (worker_rtmp). Dedicated boxes and cordoning: action-editor://skills/where-jobs-run#fleet.";

// ─── CORS ─────────────────────────────────────────────────────────────────────

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "POST, GET, OPTIONS",
	"Access-Control-Allow-Headers":
		"Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version",
	"Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(
	body: unknown,
	status = 200,
	extraHeaders?: Record<string, string>,
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			...CORS_HEADERS,
			...extraHeaders,
		},
	});
}

export function OPTIONS(): Response {
	return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function GET(): Response {
	return new Response(": connected\n\n", {
		status: 200,
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			Connection: "close",
			...CORS_HEADERS,
		},
	});
}

// ─── JSON-RPC helpers ──────────────────────────────────────────────────────────

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

function rpcResult(
	id: string | number | null,
	result: unknown,
): JsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

function rpcError(
	id: string | number | null,
	code: number,
	message: string,
): JsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

// ─── Output-schema validation (strict) ─────────────────────────────────────────
// Every tool result is validated against the tool's advertised `outputSchema`
// before it's returned as `structuredContent`. Compiled validators are cached
// per tool across warm invocations. Set MCP_OUTPUT_VALIDATION=warn to log
// mismatches instead of failing the call (rollout safety valve).

const ajv = new Ajv2020({ strict: false, allErrors: true });
const validatorCache = new Map<string, ValidateFunction | null>();

function getOutputValidator(tool: ToolDef): ValidateFunction | null {
	if (!tool.outputSchema) return null;
	if (validatorCache.has(tool.name))
		return validatorCache.get(tool.name) ?? null;
	try {
		const validate = ajv.compile(tool.outputSchema);
		validatorCache.set(tool.name, validate);
		return validate;
	} catch (err) {
		// A broken schema must not take the tool down — log and skip validation.
		console.error(
			`[mcp] failed to compile outputSchema for ${tool.name}:`,
			err,
		);
		validatorCache.set(tool.name, null);
		return null;
	}
}

/**
 * Validate a tool result against its outputSchema. Returns an error string when
 * it fails in strict mode (the caller turns it into an isError result), or null
 * when valid / when validation is downgraded to warn-only.
 */
function validateToolOutput(tool: ToolDef, result: unknown): string | null {
	const validate = getOutputValidator(tool);
	if (!validate) return null;
	// A poll handle is not this tool's result: mcp_job_status carries that later.
	const handle = result as { status?: unknown; jobId?: unknown } | null;
	if (handle?.status === "running" && typeof handle.jobId === "string") return null;
	if (validate(result)) return null;
	const errors = ajv.errorsText(validate.errors, { separator: "; " });
	if (process.env.MCP_OUTPUT_VALIDATION === "warn") {
		console.warn(
			`[mcp] ${tool.name} output failed schema validation: ${errors}`,
		);
		return null;
	}
	return errors;
}

/**
 * An upgrade question as a tool result: not isError, since nothing broke. When
 * output schemas are advertised (MCP_ADVERTISE_OUTPUT_SCHEMA=1) and the reply
 * does not fit the tool's, it goes as isError so a client that checks
 * structuredContent against the schema does not reject the call.
 */
function accountAskResult(
	tool: ToolDef | null,
	reply: Record<string, unknown>,
): Record<string, unknown> {
	const validate =
		tool && advertiseOutputSchemaByDefault() ? getOutputValidator(tool) : null;
	const fits = !validate || validate(reply);
	return {
		content: [{ type: "text", text: JSON.stringify(reply) }],
		structuredContent: reply,
		...(fits ? {} : { isError: true }),
	};
}

/** The upgrade reply, with the account's free credits counted when it runs on them. */
async function upgradeAskReply(
	name: string,
	ask: UpgradeAsk,
	userId: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const notice = await trialNoticeForTool(userId, name, args).catch(() => null);
	if (!notice) return upgradeReply(name, ask);
	return upgradeReply(name, {
		...ask,
		trial: {
			...(ask.trial ?? {}),
			bucket: ask.trial?.bucket ?? notice.bucket,
			remaining: notice.trialRemaining,
			limit: notice.trialLimit,
		},
	});
}

function keepRunningAfterResponse(work: Promise<unknown>): void {
	after(async () => {
		await work;
	});
}

/**
 * Run one tool: route editor_ai_scene generate to the server when it can,
 * relay browser tools, call server handlers. Macro tools
 * reach the same path through `ctx.invoke`, so a composed call is validated,
 * catalog-checked and relayed exactly like a client call.
 */
async function executeTool(
	tool: ToolDef,
	args: Record<string, unknown>,
	user: McpUser,
	client: McpClientIdentity,
	catalog: McpCatalog,
	nested = false,
): Promise<unknown> {
	const invoke = async (name: string, nested: Record<string, unknown>) => {
		const inner = getTool(name);
		if (!inner) throw new McpToolError(`Unknown tool: ${name}`);
		// A macro may compose primitives outside the guided list.
		const checked = validateToolArgs(inner, nested);
		if (!checked.ok)
			throw new McpToolError(
				`${name}: ${checked.problems.join("; ")}`,
			);
		return executeTool(inner, checked.args, user, client, catalog, true);
	};

	if (
		tool.name === "editor_ai_scene" &&
		(args.op === "generate" || args.op === "regenerate")
	) {
		const { tryServerAiSceneGenerate } = await import(
			"@/lib/mcp/ai-scene-server"
		);
		const servered = await tryServerAiSceneGenerate(args, {
			userId: user.userId,
			supabase: getServiceSupabase(),
			invoke,
			catalog,
		});
		if (servered != null) return servered;
	}
	// A retried generation returns the job it already started.
	const idemKey = idempotencyKeyOf(args);
	if (idemKey && isIdempotentTool(tool.name, tool.longRunning)) {
		const reused = await findReusableJob(
			getServiceSupabase(),
			user.userId,
			tool.name,
			idemKey,
		);
		if (reused) return reused;
	}

	if (tool.runtime === "browser") {
		const dispatch = {
			userId: user.userId,
			tool: tool.name,
			args: withAgentTrial(tool.name, args),
			// Which caller this is, so editor_* calls land on that
			// caller's session instead of whichever one was touched last.
			mcpClientId: client.clientId,
			// Long renders hand off to polling immediately (return a
			// jobId once the browser claims the job) instead of holding
			// the connection past the serverless cap / idle watchdog.
			handoff: tool.longRunning === true,
		};
		// A macro reads its step's result, so only a client's own call gets a handle.
		return nested
			? dispatchBrowserJob(dispatch)
			: dispatchWithinClientWindow(dispatch, keepRunningAfterResponse);
	}
	if (tool.handler) {
		// An agent's key carries no session cookie, so the account the search store works in is set here
		// (lib/source/store/account.ts): without it every store request of the tool is refused.
		return withStoreAccount(user.userId, async () =>
			tool.handler?.(args, {
				userId: user.userId,
				supabase: getServiceSupabase(),
				invoke,
				catalog,
				keepRunning: nested ? undefined : keepRunningAfterResponse,
			}),
		);
	}
	throw new McpToolError(`Tool ${tool.name} has no handler`, 500);
}

async function handleMessage(
	msg: JsonRpcRequest,
	user: McpUser | null,
	client: McpClientIdentity,
	conn: { catalogRequest: string | null; userAgent: string | null },
): Promise<JsonRpcResponse | null> {
	const id = msg.id ?? null;

	// Notifications (no id) get no response.
	const isNotification = msg.id === undefined || msg.id === null;

	switch (msg.method) {
		case "initialize": {
			const requested =
				(msg.params?.protocolVersion as string) || PROTOCOL_VERSION;
			const admin = user
				? await isLivestreamAdminUser(getServiceSupabase(), user.userId)
				: false;
			const catalog = resolveCatalog(conn.catalogRequest);
			return rpcResult(id, {
				protocolVersion: requested,
				capabilities: {
					tools: { listChanged: false },
					resources: {},
				},
				serverInfo: SERVER_INFO,
				instructions:
					catalog === "guided"
						? GUIDED_INSTRUCTIONS
						: admin
							? MCP_INSTRUCTIONS + LIVESTREAM_INSTRUCTIONS + FLEET_INSTRUCTIONS
							: MCP_INSTRUCTIONS + LIVESTREAM_INSTRUCTIONS,
			});
		}
		case "notifications/initialized":
		case "notifications/cancelled":
			return null; // notification, no reply
		case "ping":
			return rpcResult(id, {});
		case "resources/list":
			return rpcResult(id, { resources: listResources() });
		case "resources/read": {
			const uri = msg.params?.uri as string;
			if (!uri || typeof uri !== "string") {
				return rpcError(id, -32602, "resources/read requires params.uri");
			}
			if (!isPublicSkillUri(uri)) {
				return rpcError(id, -32602, `Unknown or private resource: ${uri}`);
			}
			try {
				const started = Date.now();
				const read = readResource(uri);
				if (user) {
					logToolCall(getServiceSupabase(), {
						userId: user.userId,
						keyId: user.keyId,
						clientId: client.clientId,
						userAgent: conn.userAgent,
						catalog: "full",
						tool: "resources/read",
						validation: "ok",
						ok: true,
						isError: false,
						bytesIn: uri.length,
						bytesOut: read.contents.reduce(
							(n, c) => n + (c.text?.length ?? 0),
							0,
						),
						durationMs: Date.now() - started,
						argsHash: uri.slice(0, 24),
					});
				}
				return rpcResult(id, read);
			} catch (err) {
				const message =
					err instanceof Error ? err.message : "Resource not found";
				return rpcError(id, -32602, message);
			}
		}
		case "tools/list":
			if (!user) {
				return rpcError(
					id,
					-32001,
					"Unauthorized: provide a valid API key as a Bearer token",
				);
			}
			{
				const admin = await isLivestreamAdminUser(
					getServiceSupabase(),
					user.userId,
				);
				const catalog = resolveCatalog(conn.catalogRequest);
				return rpcResult(id, {
					tools: listToolDescriptors({
						includeLivestream: admin,
						catalog,
					}),
				});
			}
		case "tools/call": {
			if (!user) {
				return rpcError(
					id,
					-32001,
					"Unauthorized: provide a valid API key as a Bearer token",
				);
			}
			const name = msg.params?.name as string;
			const catalog = resolveCatalog(conn.catalogRequest);
			if (!allowMcpTool(catalog, name)) {
				return rpcError(
					id,
					-32602,
					`${name} is not in the guided catalog. Call capabilities_find to see which tool does this, or connect without ?catalog=guided for the full tool list.`,
				);
			}
			// Without a HighLevel workflow's stamps: never a client's to send (lib/mcp/workflow-args.ts).
			const rawArgs = withoutWorkflowStamps(
				(msg.params?.arguments as Record<string, unknown>) ?? {},
			);
			const tool = getTool(name);
			if (!tool) {
				return rpcError(id, -32602, `Unknown tool: ${name}`);
			}
			const started = Date.now();
			const bytesIn = JSON.stringify(rawArgs).length;
			const supabase = getServiceSupabase();
			const log = (
				row: Omit<
					Parameters<typeof logToolCall>[1],
					| "userId"
					| "keyId"
					| "clientId"
					| "userAgent"
					| "catalog"
					| "tool"
					| "bytesIn"
					| "durationMs"
					| "argsHash"
				>,
			) =>
				logToolCall(supabase, {
					userId: user.userId,
					keyId: user.keyId,
					clientId: client.clientId,
					userAgent: conn.userAgent,
					catalog,
					tool: name,
					bytesIn,
					durationMs: Date.now() - started,
					argsHash: hashArgs(name, rawArgs),
					...row,
				});

			// Run later: split scheduledFor off, check the rest as if it ran now,
			// and keep the call (lib/mcp/scheduled-calls.ts).
			const { scheduledFor, rest: afterSchedule } = takeScheduledFor(rawArgs, tool.inputSchema);
			// Where this one call runs (lib/mcp/run-on-arg.ts), applied once its arguments pass.
			const { runOn, rest: callArgs } = takeRunOn(afterSchedule, tool.inputSchema);
			const wantsLater = scheduledFor !== undefined && scheduledFor !== null && scheduledFor !== "";
			let runAt: Date | null = null;
			if (wantsLater) {
				try {
					if (!SCHEDULABLE_TOOLS.has(name)) {
						throw new ScheduleCallError(`${name} cannot be scheduled; call it without scheduledFor.`);
					}
					runAt = parseScheduledFor(scheduledFor);
				} catch (e) {
					const body = { ok: false, error: e instanceof Error ? e.message : "Bad scheduledFor" };
					const text = JSON.stringify(body);
					log({ validation: "rejected", problems: [body.error], ok: false, isError: true, bytesOut: text.length });
					return rpcResult(id, { content: [{ type: "text", text }], structuredContent: body, isError: true });
				}
			}

			// Repair what can be repaired (near-miss keys, enum spellings, types)
			// and reject the rest with the closest call the model can resend.
			const checked = validateToolArgs(tool, callArgs);
			if (!checked.ok) {
				const body = {
					ok: false,
					error: `Invalid arguments for ${name}: ${checked.problems.join("; ")}.`,
					missing: checked.missing,
					retry: checked.retry,
					corrections: checked.corrections,
				};
				const text = JSON.stringify(body);
				log({
					validation: "rejected",
					corrections: checked.corrections,
					problems: checked.problems,
					ok: false,
					isError: true,
					bytesOut: text.length,
				});
				return rpcResult(id, {
					content: [{ type: "text", text }],
					structuredContent: body,
					isError: true,
				});
			}
			let args = checked.args;
			const correctionNote = describeCorrections(checked.corrections);
			try {
				args = runAt
					? withRunOn(name, args, scheduledRunOnFor(name, args, runOn, { siteGpu: siteGpuOfferNow() !== "nobody" }))
					: withRunOnPick(name, args, runOn, { siteGpu: siteGpuOfferNow() !== "nobody" });
			} catch (e) {
				const body = { ok: false, error: e instanceof Error ? e.message : "Bad runOn" };
				const text = JSON.stringify(body);
				log({ validation: "rejected", problems: [body.error], ok: false, isError: true, bytesOut: text.length });
				return rpcResult(id, { content: [{ type: "text", text }], structuredContent: body, isError: true });
			}

			if (runAt) {
				let body: Record<string, unknown>;
				let isError = false;
				try {
					body = { ...(await scheduleToolCall(supabase, { userId: user.userId, tool: name, args, at: runAt })) };
					if (correctionNote) body.corrections = correctionNote;
				} catch (e) {
					body = { ok: false, error: e instanceof Error ? e.message : "Could not schedule" };
					isError = true;
				}
				const text = JSON.stringify(body);
				log({
					validation: correctionNote ? "corrected" : "ok",
					corrections: checked.corrections,
					ok: !isError,
					isError,
					bytesOut: text.length,
				});
				return rpcResult(id, { content: [{ type: "text", text }], structuredContent: body, ...(isError ? { isError } : {}) });
			}

			try {
				const result = await executeTool(tool, args, user, client, catalog);

				// A handler that answered with a 402 body: the upgrade question, not an error.
				const askInBody =
					result &&
					typeof result === "object" &&
					((result as { ok?: unknown }).ok === false ||
						(result as { status?: unknown }).status === "error")
						? upgradeAskFromBody(result)
						: null;
				if (askInBody) {
					const reply = await upgradeAskReply(name, askInBody, user.userId, args);
					log({
						validation: correctionNote ? "corrected" : "ok",
						corrections: checked.corrections,
						ok: false,
						isError: false,
						bytesOut: JSON.stringify(reply).length,
					});
					return rpcResult(id, accountAskResult(tool, reply));
				}

				// Strict: the structured result must match the advertised schema.
				const outputError = validateToolOutput(tool, result);
				if (outputError) {
					log({
						validation: correctionNote ? "corrected" : "ok",
						corrections: checked.corrections,
						ok: false,
						isError: true,
						bytesOut: 0,
					});
					return rpcResult(id, {
						content: [
							{
								type: "text",
								text: `Error: ${name} produced a result that does not match its declared outputSchema: ${outputError}`,
							},
						],
						isError: true,
					});
				}

				const failedResult =
					result &&
					typeof result === "object" &&
					((result as { ok?: unknown }).ok === false ||
						(result as { status?: unknown }).status === "error");
				const asked = isAccountAsk(result);

				// A Free account on trial credits: tell the agent what is left.
				const trial = await trialNoticeForTool(user.userId, tool.name, args);

				// Compact JSON: the pretty-printed form was ~25% whitespace, and
				// the model pays for every byte of it on every turn.
				const text = JSON.stringify(result);
				log({
					validation: correctionNote ? "corrected" : "ok",
					corrections: checked.corrections,
					ok: !failedResult,
					isError: Boolean(failedResult),
					bytesOut: text.length,
				});
				return rpcResult(id, {
					content: [
						{ type: "text", text },
						...(correctionNote
							? [{ type: "text", text: correctionNote }]
							: []),
						...(trial ? [{ type: "text", text: trial.text }] : []),
					],
					...(trial
						? {
								_meta: {
									trialBucket: trial.bucket,
									trialRemaining: trial.trialRemaining,
									trialLimit: trial.trialLimit,
									upgradeUrl: trial.upgradeUrl,
								},
							}
						: {}),
					// With an outputSchema, pass the raw result through (SEP-2106
					// allows array/primitive roots). Otherwise keep the object-only
					// fallback for older clients.
					structuredContent: tool.outputSchema
						? (result as Record<string, unknown>)
						: result && typeof result === "object"
							? (result as Record<string, unknown>)
							: { value: result },
					// Long-running polls used to return HTTP 200 + status:error with
					// no isError, which audit runners recorded as ok:true.
					...(failedResult && !asked ? { isError: true } : {}),
				});
			} catch (err) {
				// Who the person is, not a failure: the plan or credits they need.
				const ask = upgradeAskFromError(err);
				if (ask) {
					const reply = await upgradeAskReply(name, ask, user.userId, args);
					log({
						validation: correctionNote ? "corrected" : "ok",
						corrections: checked.corrections,
						ok: false,
						isError: false,
						bytesOut: JSON.stringify(reply).length,
					});
					return rpcResult(id, accountAskResult(tool, reply));
				}
				// Tool-level errors are returned as isError results so the model sees them.
				const message =
					err instanceof McpToolError
						? err.message
						: err instanceof Error
							? err.message
							: "Tool execution failed";
				log({
					validation: correctionNote ? "corrected" : "ok",
					corrections: checked.corrections,
					ok: false,
					isError: true,
					bytesOut: message.length,
				});
				return rpcResult(id, {
					content: [{ type: "text", text: `Error: ${message}` }],
					isError: true,
				});
			}
		}
		default:
			if (isNotification) return null;
			return rpcError(id, -32601, `Method not found: ${msg.method}`);
	}
}

function requiresAuth(method: string): boolean {
	return method === "tools/list" || method === "tools/call";
}

export async function POST(request: AppRequest): Promise<Response> {
	const user = await getMcpUser(request);

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return json(rpcError(null, -32700, "Parse error: invalid JSON"), 400);
	}

	const messages = (Array.isArray(body) ? body : [body]) as JsonRpcRequest[];
	const needsAuth = messages.some((m) => requiresAuth(m.method));
	if (needsAuth && !user) {
		return json(
			rpcError(
				null,
				-32001,
				"Unauthorized: provide a valid API key as a Bearer token",
			),
			401,
			bearerChallengeHeaders(request),
		);
	}

	const initializing = messages.find((m) => m.method === "initialize");
	const client = resolveMcpClientIdentity({
		request,
		keyId: user?.keyId ?? null,
		clientInfoName:
			(initializing?.params?.clientInfo as { name?: string } | undefined)
				?.name ?? null,
		mint: Boolean(initializing),
	});
	// A compliant client echoes this on every later request, which is what turns
	// "some agent on this key" into "this agent". Advisory: a client that drops it
	// still works, it just falls back to the connection fingerprint.
	const sessionHeaders = client.sessionHeader
		? { "Mcp-Session-Id": client.sessionHeader }
		: undefined;

	if (user) {
		// Budget per template/session rather than per key, so concurrent agents
		// don't throttle each other. See lib/mcp/rate-limit.ts.
		const scoped = messages.map((m) =>
			rateLimitScope(
				(m.params?.arguments as Record<string, unknown> | undefined) ?? null,
				client.clientId,
			),
		);
		const over = scoped.some((scope) => rateLimited(user.keyId, scope));
		if (over) {
			return json(
				rpcError(
					null,
					-32000,
					"Rate limit exceeded. Slow down and retry shortly.",
				),
				429,
				sessionHeaders,
			);
		}
		// Work goes on while only an AI app is there: no tab is open and no machine asks (lib/fleet/upkeep.ts).
		runUpkeepSoon();
	}

	const conn = {
		catalogRequest: requestedCatalog(request),
		userAgent: request.headers.get("user-agent"),
	};

	// Batch or single.
	if (Array.isArray(body)) {
		const responses: JsonRpcResponse[] = [];
		for (const msg of messages) {
			const res = await handleMessage(msg, user, client, conn);
			if (res) responses.push(res);
		}
		// A batch of only notifications yields 202 Accepted with no body.
		if (responses.length === 0) {
			return new Response(null, {
				status: 202,
				headers: { ...CORS_HEADERS, ...sessionHeaders },
			});
		}
		return json(responses, 200, sessionHeaders);
	}

	const res = await handleMessage(body as JsonRpcRequest, user, client, conn);
	if (!res) {
		return new Response(null, {
			status: 202,
			headers: { ...CORS_HEADERS, ...sessionHeaders },
		});
	}
	return json(res, 200, sessionHeaders);
}
