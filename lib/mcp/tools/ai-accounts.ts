/**
 * lib/mcp/tools/ai-accounts.ts — A person's own AI accounts (HeyGen, Higgsfield) over MCP.
 *
 * Two server tools that do what the AI accounts panel does, for the caller's own keys only:
 *
 *   - `ai_account`: op list | browse | import | models | estimate. Reads, and the one copy into
 *     the library. Nothing here spends the person's vendor balance.
 *   - `ai_account_generate`: starts a generation on the person's own key and answers a `jobId`
 *     that `mcp_job_status` settles (lib/generators/external-job.ts). The row is filed under
 *     PROVIDER_GENERATE_TOOL, the same as one the panel starts.
 *
 * They are not `provider_*` tools: `provider_browse` (tools/generation.ts) lists a storage
 * location (HighLevel, SharedStorage) from the person's desktop browser, and `provider` on
 * the source tools means that storage. An AI account is a different thing with the same word.
 *
 * Every op goes through the handlers the panel's routes use (lib/generators/provider-http.ts),
 * so a list, a refusal and a failed vendor call read the same in both places. A key is never in
 * an answer: a connection is its stored hint, what the vendor said about the account, and its
 * state. `userId` is the caller's own, from the API key or the session.
 */

import type { ProviderRouteDeps } from "@/lib/generators/provider-http";
import type { ListedProvider } from "@/lib/generators/registry";
import type { ProviderModel } from "@/lib/generators/types";
import type { ProviderConnectionInfo } from "@/lib/credentials/provider-credentials";
import { guestNeedsAccountMessage, signupReply } from "../account-asks";
import { accountRequestInput } from "../account-provider";
import {
	type JsonSchemaNode,
	type McpToolContext,
	McpToolError,
	optNumber,
	optString,
	type ToolDef,
} from "../types";

const SKILL = "action-editor://skills/where-jobs-run#ai-accounts";

/** Where a person adds or replaces a key. An agent cannot do it for them. */
const CONNECT_WHERE = "Only the person can add or replace a key: Settings, Keys, AI accounts.";

export const AI_ACCOUNT_OPS = ["list", "browse", "import", "models", "estimate"] as const;
type AiAccountOp = (typeof AI_ACCOUNT_OPS)[number];

/** Stand-ins for everything outside this file. Tests only. */
export interface AiAccountDeps extends ProviderRouteDeps {
	listedProviders?: () => ListedProvider[];
	listProviderConnections?: (supabase: McpToolContext["supabase"], userId: string) => Promise<ProviderConnectionInfo[]>;
	workingProviderConnection?: typeof import("@/lib/credentials/provider-credentials").workingProviderConnection;
}

type Body = Record<string, unknown>;

async function offered(deps: AiAccountDeps): Promise<ListedProvider[]> {
	if (deps.listedProviders) return deps.listedProviders();
	const { listedProviders } = await import("@/lib/generators/registry");
	return listedProviders();
}

/** The same lookups for the route handlers, so a provider the list shows is one the handlers know. */
function routeDeps(ctx: McpToolContext, deps: AiAccountDeps, listed: ListedProvider[]): ProviderRouteDeps {
	return {
		...deps,
		supabase: deps.supabase ?? ctx.supabase,
		...(deps.listedProviders && !deps.describe
			? {
					describe: (id: string) => {
						const p = listed.find((l) => l.id === id);
						return p ? { label: p.label, descriptor: p.descriptor } : null;
					},
				}
			: {}),
	};
}

/** `provider` as an id the registry knows: "HeyGen" and " heygen " are `heygen`. */
function providerId(args: Body): string {
	const raw = optString(args, "provider");
	if (!raw) throw new McpToolError('"provider" is required: an id from ai_account op "list" (for example heygen).');
	return raw.trim().toLowerCase();
}

function inputOf(args: Body): Body {
	const input = args.input;
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new McpToolError('"input" (object) is required: the model\'s field values by key, from ai_account op "models".');
	}
	return input as Body;
}

/**
 * A refused call as the error the caller reads. Never status 402: the route reads a 402 as
 * "this needs a plan" (upgradeAskFromError), and an empty vendor balance is the person's own
 * account, not ours.
 */
function refusal(status: number, body: Body, provider: string, listed: ListedProvider[]): McpToolError {
	const code = typeof body.code === "string" ? body.code : "";
	const said = typeof body.error === "string" && body.error ? body.error : typeof body.message === "string" && body.message ? body.message : "That did not work. Try again.";
	const known = listed.find((l) => l.id === provider);
	let message = said;
	if (code === "unknown_provider") {
		message = `No AI account is called "${provider.replace(/[^\w-]/g, "").slice(0, 40)}" here. Offered: ${listed.map((l) => l.id).join(", ") || "none"}.`;
	} else if (code === "not_connected" || code === "bad_key") {
		message = `${said} ${CONNECT_WHERE}`;
	} else if (code === "unknown_kind" && known) {
		message = `${said} Its lists: ${known.descriptor.browse.map((b) => b.kind).join(", ")}.`;
	}
	return new McpToolError(message, status === 402 || status === 401 ? 400 : status);
}

async function answerOf(response: Response, provider: string, listed: ListedProvider[]): Promise<Body> {
	const body = ((await response.json().catch(() => null)) ?? {}) as Body;
	if (!response.ok) throw refusal(response.status, body, provider, listed);
	return body;
}

/** What comes out of this account is kept out of training; said on every answer that makes a file. */
function policyNote(listed: ListedProvider[], provider: string): Body {
	const p = listed.find((l) => l.id === provider);
	if (!p) return {};
	return {
		trainingExcluded: p.descriptor.outputPolicy.trainingExcluded,
		...(p.descriptor.outputPolicy.trainingExcluded
			? { note: `Made with ${p.label}: it cannot be used to clone a voice, build a 3D model or train anything here.` }
			: {}),
	};
}

function accountRow(p: ListedProvider, connection: ProviderConnectionInfo | undefined): Body {
	const account = connection?.account ?? null;
	return {
		provider: p.id,
		label: p.label,
		summary: p.summary,
		connected: connection?.status === "ok",
		...(connection
			? {
					status: connection.status,
					// The stored hint as it is: the last characters of the key, never more.
					hint: connection.hint,
					...(account?.label ? { accountLabel: account.label } : {}),
					...(account?.balance ? { balance: account.balance } : {}),
					...(connection.status === "needs_reconnect" && connection.lastError ? { lastError: connection.lastError } : {}),
					lastVerifiedAt: connection.lastVerifiedAt,
				}
			: {}),
		capabilities: p.descriptor.capabilities,
		lists: p.descriptor.browse.map((b) => ({
			kind: b.kind,
			label: b.label,
			importable: b.importable,
			pickable: b.pickable,
			...(b.searchable ? { searchable: true } : {}),
		})),
		trainingExcluded: p.descriptor.outputPolicy.trainingExcluded,
	};
}

/** A model without its form: enough to choose one, then ask for its fields by id. */
function modelSummary(m: ProviderModel): Body {
	return {
		id: m.id,
		label: m.label,
		output: m.output,
		...(m.about ? { about: m.about } : {}),
		required: m.fields.filter((f) => f.required).map((f) => f.key),
		optional: m.fields.filter((f) => !f.required).map((f) => f.key),
	};
}

const LOCAL = "https://mcp.invalid";

export async function runAiAccount(args: Body, ctx: McpToolContext, deps: AiAccountDeps = {}): Promise<unknown> {
	// No account: nothing is read and no vendor is asked.
	if (!ctx.userId) return signupReply("ai_account", guestNeedsAccountMessage("ai_account"));
	const op = optString(args, "op") as AiAccountOp | undefined;
	if (!op || !AI_ACCOUNT_OPS.includes(op)) {
		throw new McpToolError(`"op" must be one of: ${AI_ACCOUNT_OPS.join(", ")}.`);
	}
	const listed = await offered(deps);

	if (op === "list") {
		const list = deps.listProviderConnections ?? (await import("@/lib/credentials/provider-credentials")).listProviderConnections;
		const connections = await list(deps.supabase ?? ctx.supabase, ctx.userId);
		const working = deps.workingProviderConnection ?? (await import("@/lib/credentials/provider-credentials")).workingProviderConnection;
		const accounts = await Promise.all(
			listed.map(async (p) => accountRow(p, (await working(deps.supabase ?? ctx.supabase, ctx.userId as string, p.id, connections.find((c) => c.provider === p.id) ?? null)) ?? undefined)),
		);
		return {
			accounts,
			hasConnected: accounts.some((a) => a.connected === true),
			connectIn: CONNECT_WHERE,
		};
	}

	const provider = providerId(args);
	const http = await import("@/lib/generators/provider-http");
	const rd = routeDeps(ctx, deps, listed);

	if (op === "browse") {
		const params = new URLSearchParams();
		const kind = optString(args, "kind");
		if (kind) params.set("kind", kind.trim());
		for (const [arg, name] of [
			["cursor", "cursor"],
			["parentId", "parentId"],
			["search", "q"],
		] as const) {
			const value = optString(args, arg);
			if (value) params.set(name, value);
		}
		const limit = optNumber(args, "limit");
		if (limit !== undefined) params.set("limit", String(limit));
		const page = await answerOf(await http.handleProviderBrowse(new Request(`${LOCAL}/browse?${params}`), provider, ctx.userId, rd), provider, listed);
		const declared = listed.find((l) => l.id === provider)?.descriptor.browse.find((b) => b.kind === kind?.trim());
		return { provider, kind: kind?.trim(), ...page, importable: declared?.importable ?? false };
	}

	if (op === "models") {
		const body = await answerOf(await http.handleProviderModels(provider, ctx.userId, rd), provider, listed);
		const models = (Array.isArray(body.models) ? body.models : []) as ProviderModel[];
		const wanted = optString(args, "model")?.trim();
		if (!wanted) {
			return {
				provider,
				models: models.map(modelSummary),
				note: 'Pass "model" with one id for its fields: types, allowed values and limits.',
			};
		}
		const one = models.find((m) => m.id === wanted);
		if (!one) throw new McpToolError(`${listed.find((l) => l.id === provider)?.label ?? provider} has no model called that. Call op "models" with no model for the list.`);
		return { provider, models: [one] };
	}

	if (op === "import") {
		const kind = optString(args, "kind")?.trim();
		const id = optString(args, "id")?.trim();
		if (!kind || !id) throw new McpToolError('op "import" needs "kind" and "id": an entry from op "browse" of a list marked importable.');
		const folderId = optString(args, "folderId")?.trim();
		const request = new Request(`${LOCAL}/import`, {
			method: "POST",
			body: JSON.stringify({ kind, id, ...(folderId ? { folderId } : {}) }),
		});
		const body = await answerOf(await http.handleProviderImport(request, provider, ctx.userId, rd), provider, listed);
		return { provider, ...body, ...policyNote(listed, provider) };
	}

	// estimate: checked against the model's fields and priced by the vendor. Nothing is submitted.
	const model = optString(args, "model")?.trim();
	if (!model) throw new McpToolError('op "estimate" needs "model" and "input", as ai_account_generate takes them.');
	const request = new Request(`${LOCAL}/generate?estimate=1`, {
		method: "POST",
		body: JSON.stringify({ model, input: inputOf(args) }),
	});
	const body = await answerOf(await http.handleProviderGenerate(request, provider, ctx.userId, rd), provider, listed);
	const estimate = body.estimate ?? null;
	return {
		ok: true,
		provider,
		model,
		estimate,
		note: estimate
			? "The vendor's own price, paid from the person's balance there. Nothing was submitted."
			: "The input is valid. The vendor gives no price for this model before it runs. Nothing was submitted.",
	};
}

export async function runAiAccountGenerate(args: Body, ctx: McpToolContext, deps: AiAccountDeps = {}): Promise<unknown> {
	if (!ctx.userId) return signupReply("ai_account_generate", guestNeedsAccountMessage("ai_account_generate"));
	const provider = providerId(args);
	const model = optString(args, "model")?.trim();
	if (!model) throw new McpToolError('"model" is required: an id from ai_account op "models". There is no default and no auto.');
	const input = inputOf(args);
	const idempotencyKey = optString(args, "idempotencyKey")?.trim();
	const listed = await offered(deps);
	const http = await import("@/lib/generators/provider-http");
	const request = new Request(`${LOCAL}/generate`, {
		method: "POST",
		body: JSON.stringify({ model, input, ...(idempotencyKey ? { idempotencyKey } : {}) }),
	});
	const body = await answerOf(await http.handleProviderGenerate(request, provider, ctx.userId, routeDeps(ctx, deps, listed)), provider, listed);
	const jobId = String(body.jobId ?? "");
	const label = listed.find((l) => l.id === provider)?.label ?? provider;
	return {
		status: "running",
		jobId,
		provider,
		model,
		billedTo: `${label}: the person's own key and balance. No credits are charged here.`,
		...policyNote(listed, provider),
		nextStep: {
			workflow: "ai-account",
			step: 1,
			label: `Wait for ${label} to finish; the file is then in the library (result.files)`,
			tool: "mcp_job_status",
			args: { jobId, waitMs: 55_000 },
			workflowDoc: SKILL,
		},
	};
}

/**
 * A generation tool pointed at an AI account (`provider: "higgsfield"` on editor_generate_image,
 * editor_animate_image or editor_animate_scene): the same start as ai_account_generate, filed
 * under the tool that was called so its result reads as that tool's. The file lands in the
 * library; nothing is placed on a timeline, because no tab or box runs this.
 */
export async function runToolOnAccount(tool: string, provider: string, args: Body, ctx: McpToolContext, deps: AiAccountDeps = {}): Promise<unknown> {
	if (!ctx.userId) return signupReply(tool, guestNeedsAccountMessage(tool));
	const listed = await offered(deps);
	const label = listed.find((l) => l.id === provider)?.label ?? provider;
	const model = optString(args, "model")?.trim();
	if (!model) {
		throw new McpToolError(`With provider "${provider}", "model" is required: an id from ai_account op "models". There is no default and no auto.`);
	}
	const http = await import("@/lib/generators/provider-http");
	const rd = routeDeps(ctx, deps, listed);
	const known = await answerOf(await http.handleProviderModels(provider, ctx.userId, rd), provider, listed);
	const one = ((Array.isArray(known.models) ? known.models : []) as ProviderModel[]).find((m) => m.id === model);
	if (!one) throw new McpToolError(`${label} has no model called that. Call ai_account op "models" for the list.`);
	const laid = accountRequestInput(tool, args, one);
	if (!laid.ok) throw new McpToolError(laid.problem);
	const idempotencyKey = optString(args, "idempotencyKey")?.trim();
	const request = new Request(`${LOCAL}/generate`, {
		method: "POST",
		body: JSON.stringify({ model, input: laid.input, ...(idempotencyKey ? { idempotencyKey } : {}) }),
	});
	// The tool's own arguments, for the row's record. The relay's `__` fields are not part of them.
	const own = Object.fromEntries(Object.entries(args).filter(([k]) => !k.startsWith("__")));
	const body = await answerOf(await http.handleProviderGenerate(request, provider, ctx.userId, rd, { tool, args: own }), provider, listed);
	const jobId = String(body.jobId ?? "");
	const policy = policyNote(listed, provider);
	const placed = "The file lands in the library, not on a timeline: place it with editor_add_media.";
	return {
		status: "running",
		jobId,
		provider,
		model,
		billedTo: `${label}: the person's own key and balance. No credits are charged here.`,
		...policy,
		note: typeof policy.note === "string" ? `${placed} ${policy.note}` : placed,
		nextStep: {
			workflow: "ai-account",
			step: 1,
			label: `Wait for ${label} to finish; the file is then in the library (result.url, result.mediaId)`,
			tool: "mcp_job_status",
			args: { jobId, waitMs: 55_000 },
			workflowDoc: SKILL,
		},
	};
}

const MONEY: JsonSchemaNode = {
	type: ["object", "null"],
	properties: { amount: { type: "number" }, unit: { type: "string" } },
	additionalProperties: true,
};

export const aiAccountTools: ToolDef[] = [
	{
		name: "ai_account",
		description:
			`The person's own AI accounts (HeyGen, Higgsfield), connected with their own key in Settings. Not provider_browse, which lists HighLevel or My Files storage. op list: which accounts are connected and what each holds. op browse: one page of a list (kind from op list; nextCursor continues; parentId opens a folder entry; search where the list is searchable). op import: copy one entry of an importable list into the library. op models: what the account can make; pass model for one model's fields. op estimate: check model + input and price it without submitting. Nothing here spends their balance; ai_account_generate does. Read ${SKILL}`,
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: [...AI_ACCOUNT_OPS] },
				provider: {
					type: "string",
					description: "Account id from op list (heygen, higgsfield). Every op but list.",
				},
				kind: { type: "string", description: "browse, import: the list (avatars, voices, videos…)." },
				cursor: { type: "string", description: "browse: nextCursor of the page before." },
				parentId: { type: "string", description: "browse: id of an entry with isFolder." },
				search: { type: "string", description: "browse: typed text, on a searchable list." },
				limit: { type: "number", default: 24, description: "browse: entries per page, max 100." },
				id: { type: "string", description: "import: the entry's id." },
				folderId: { type: "string", description: "import: library folder to file it in." },
				model: { type: "string", description: "models: one model's fields. estimate: the model id." },
				input: {
					type: "object",
					additionalProperties: true,
					description: "estimate: field values by key, as ai_account_generate takes them.",
				},
			},
			required: ["op"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				provider: { type: "string" },
				accounts: { type: "array", items: { type: "object", additionalProperties: true } },
				hasConnected: { type: "boolean" },
				connectIn: { type: "string" },
				kind: { type: "string" },
				items: { type: "array", items: { type: "object", additionalProperties: true } },
				nextCursor: { type: "string" },
				importable: { type: "boolean" },
				models: { type: "array", items: { type: "object", additionalProperties: true } },
				file: { type: "object", additionalProperties: true },
				alreadyImported: { type: "boolean" },
				estimate: MONEY,
				trainingExcluded: { type: "boolean" },
				note: { type: "string" },
			},
			additionalProperties: true,
		},
		handler: (args, ctx) => runAiAccount(args, ctx),
	},
	{
		name: "ai_account_generate",
		description:
			`Make an image or video in the person's own HeyGen or Higgsfield account, paid from their balance there with their own key. No credits are charged here and no plan is needed. Only when the person asked for that account by name: nothing else ever sends work there. Take model and its fields from ai_account op models, and price it first with op estimate when they have not agreed to the cost. Media inputs are public https URLs. Returns { status: 'running', jobId }: poll mcp_job_status, whose result.files are the finished files in the library. Read ${SKILL}`,
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string", description: "Account id from ai_account op list (heygen, higgsfield)." },
				model: { type: "string", description: "Model id from ai_account op models." },
				input: {
					type: "object",
					additionalProperties: true,
					description: "The model's field values by key, exactly as op models names them.",
				},
				idempotencyKey: {
					type: "string",
					description: "Any string you choose; a repeat with the same key within 24h returns the job already started.",
				},
			},
			required: ["provider", "model", "input"],
		},
		outputSchema: {
			type: "object",
			properties: {
				status: { type: "string" },
				jobId: { type: "string" },
				provider: { type: "string" },
				model: { type: "string" },
				billedTo: { type: "string" },
				trainingExcluded: { type: "boolean" },
				note: { type: "string" },
			},
			additionalProperties: true,
		},
		handler: (args, ctx) => runAiAccountGenerate(args, ctx),
	},
];
