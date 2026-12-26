/**
 * Two things made Salad behavior "asserted, not verified": the worker path could
 * not be forced while a tab was open, and a job whose executor died kept its last
 * progress snapshot forever (the generate_svg job that sat at 40%).
 *
 * These tests pin down the forcing affordance (narrow and env-gated, so it can't
 * become the habitual path onto our GPUs) and the heartbeat-gap sweep that ends a
 * stalled job instead of leaving it running.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { shouldPreferContainer } from "../lib/mcp/fallback-policy";
import {
	isJobStalled,
	isPendingUnclaimed,
	COMFY_STALE_AFTER_MS,
	JOB_STALE_AFTER_MS,
	PENDING_UNCLAIMED_MS,
	jobStaleAfterMs,
	pendingUnclaimedMessage,
	redispatchFailedJob,
	resolvePendingUnclaimedJob,
	resolveStalledJob,
	stalledJobMessage,
	sweepStalledJobs,
	BROWSER_CLAIM_STALE_AFTER_MS,
	LOCAL_BROWSER_HANDOFF_MS,
	MACHINE_SILENCE_MS,
	TRANSCRIBE_STALE_AFTER_MS,
	LLM_STALE_AFTER_MS,
} from "../lib/mcp/job-staleness";
import { mayRunAgain } from "../lib/mcp/retry-chain";
import { isRetryableBrowserError } from "../lib/mcp/retryable";
import { editorTools } from "../lib/mcp/tools/editor";
import { generationTools } from "../lib/mcp/tools/generation";
import { jobTools } from "../lib/mcp/tools/jobs";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const editorBegin = editorTools.find((t) => t.name === "editor_begin");

/** Apply the Salad env a real deployment needs; returns the restore function. */
function setSaladEnv(env: Record<string, string | undefined>): () => void {
	const keys = [
		"SALAD_FALLBACK_ENABLED",
		"SALAD_WORKER_CONTROL_URL",
		"SALAD_CONTROL_TOKEN",
		"WORKER_TOKEN_SECRET",
		"SALAD_PREFER_CONTAINER_TOOLS",
	];
	const prev = new Map(keys.map((k) => [k, process.env[k]]));
	const configured: Record<string, string | undefined> = {
		SALAD_WORKER_CONTROL_URL: "https://worker.example",
		SALAD_CONTROL_TOKEN: "control-token",
		WORKER_TOKEN_SECRET: "worker-secret",
		...env,
	};
	for (const k of keys) {
		const v = configured[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return () => {
		for (const [k, v] of prev) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	};
}

function withSaladEnv<T>(
	env: Record<string, string | undefined>,
	fn: () => T,
): T {
	const restore = setSaladEnv(env);
	try {
		return fn();
	} finally {
		restore();
	}
}

/** Async form: the env must outlive the first await, not just the call. */
async function withSaladEnvAsync<T>(
	env: Record<string, string | undefined>,
	fn: () => Promise<T>,
): Promise<T> {
	const restore = setSaladEnv(env);
	try {
		return await fn();
	} finally {
		restore();
	}
}

/**
 * PostgREST double that records each statement. `update` and `insert` chains
 * resolve through `.select().maybeSingle()`; reads resolve by being awaited.
 */
function fakeJobsTable(opts: {
	rows?: unknown[];
	updateMatches?: boolean;
	insertedId?: string | null;
	/** The holder's worker_instances.last_seen_at; none when unset. */
	instanceLastSeen?: string;
}) {
	const statements: Array<{
		op: string;
		payload?: unknown;
		filters: Array<[string, unknown[]]>;
	}> = [];
	let current: (typeof statements)[number] | null = null;

	const builder: Record<string, unknown> = {};
	const filter =
		(name: string) =>
		(...args: unknown[]) => {
			current?.filters.push([name, args]);
			return builder;
		};
	for (const name of [
		"eq",
		"lt",
		"gte",
		"order",
		"limit",
		"select",
		"is",
		"in",
	]) {
		builder[name] = filter(name);
	}
	const start = (op: string, payload?: unknown) => {
		current = { op, payload, filters: [] };
		statements.push(current);
		return builder;
	};
	builder.update = (payload: unknown) => start("update", payload);
	builder.insert = (payload: unknown) => start("insert", payload);
	builder.maybeSingle = () => {
		const op = current?.op;
		if (op === "update") {
			return Promise.resolve({
				data: opts.updateMatches === false ? null : { id: "job-1" },
			});
		}
		if (op === "insert") {
			return Promise.resolve({
				data:
					opts.insertedId === null
						? null
						: { id: opts.insertedId ?? "job-retry" },
			});
		}
		if (op === "select:worker_instances" && opts.instanceLastSeen) {
			return Promise.resolve({ data: { last_seen_at: opts.instanceLastSeen } });
		}
		return Promise.resolve({ data: null });
	};
	// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
	builder.then = (onFulfilled: (v: unknown) => unknown) =>
		Promise.resolve({ data: opts.rows ?? [] }).then(onFulfilled);

	return {
		client: { from: (table: string) => start(`select:${table}`) } as never,
		statements,
		of: (op: string) => statements.filter((s) => s.op === op),
	};
}

const staleRow = (over: Record<string, unknown> = {}) => ({
	id: "job-1",
	user_id: "user-1",
	tool: "clip_generate_ideas",
	args: { experienceId: "exp-1" } as Record<string, unknown> | null,
	attempts: 0,
	progress: { phase: "render", message: "Generating SVG…", progress: 40 },
	status: "running",
	updated_at: new Date(Date.now() - LLM_STALE_AFTER_MS - 1_000).toISOString(),
	...over,
});

test("the worker path can be forced from the tool, not only by closing every tab", () => {
	assert.ok(editorBegin, "editor_begin exists");
	const props = editorBegin?.inputSchema.properties as Record<string, unknown>;
	assert.ok(
		props?.preferContainer,
		"preferContainer is declared, so strict clients (Cursor) actually send it",
	);
	// Routing already reads args.preferContainer; the schema was the missing half.
	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/shouldPreferContainer\(\{[\s\S]{0,160}\}\)\)\s*\{[\s\S]{0,1600}enqueueForWorker\(supabase, opts, "prefer-container"\)/.test(
			relay,
		),
		"a prefer-container job goes to the worker queue",
	);
	assert.ok(
		relay.indexOf("shouldPreferContainer") <
			relay.indexOf("waitForOnlineSession(supabase, opts.userId)"),
		"and it is decided before we look for an online tab, so an open tab can't win",
	);
});

test("a tab left open across a deploy fails over instead of failing the call", () => {
	// The tab holds the chunk manifest of the deploy it loaded, so after a new
	// deploy every lazily-imported handler in it throws "Failed to load chunk".
	// Nothing about the request is wrong, and the same call succeeds on the worker.
	for (const message of [
		"Failed to load chunk /_next/static/chunks/8a77d9d2.js?dpl=dpl_x from module 845427",
		"ChunkLoadError: Loading chunk 774 failed.",
		"Failed to fetch dynamically imported module: https://app.example/_next/static/chunks/x.js",
	]) {
		assert.equal(
			isRetryableBrowserError(message),
			true,
			`a stale-bundle failure retries on the worker: ${message}`,
		);
	}
	// Still not a licence to retry a bad request.
	assert.equal(
		isRetryableBrowserError(
			"editor_compose_image runs on the GPU worker, not in this tab.",
		),
		true,
	);
	assert.equal(isRetryableBrowserError("templateId is required"), false);
	assert.equal(isRetryableBrowserError("Template not found"), false);
	// 2026-08-26 live audit (Wave 3 Clore): generate_run on a worker Chrome
	// session that never mounted the pipeline Generate section. The generic
	// "can't run" copy is non-retryable; the Generate-section sentence must
	// stay force-retryable so failover is not blocked.
	assert.equal(
		isRetryableBrowserError(
			'This browser session can\'t run "generate_run". Open the Generate section for this pipeline and try again — or wait, since the job is being re-dispatched to the cloud render worker (poll mcp_job_status for the retry job id).',
		),
		true,
		"Clore-without-Generate generate_run must still fail over",
	);
});

test("a job whose worker Chrome went away retries; a content error does not", () => {
	// 2026-11-09 QA: generate_social_meta failed once when the box's browser
	// closed and nothing retried it (/api/worker/pending re-enqueues only errors
	// isRetryableBrowserError accepts). These are the messages Playwright writes.
	for (const message of [
		"page.evaluate: Target page, context or browser has been closed",
		"page.evaluate: Target closed",
		"page.evaluate: Target crashed",
		"Page crashed",
		"browserContext.newPage: Browser has been closed",
		"Browser has disconnected",
		"page.evaluate: Execution context was destroyed, most likely because of a navigation",
		"Protocol error (Runtime.callFunctionOn): Session closed. Most likely the page has been closed.",
		"page.evaluate: AbortError: Failed to execute 'mapAsync' on 'GPUBuffer': Buffer was unmapped before mapping was resolved.",
		// The wrapper can carry wording the non-retryable list rejects.
		"page.evaluate: Target page, context or browser has been closed (template not found in cache)",
	]) {
		assert.equal(isRetryableBrowserError(message), true, `retries on another worker: ${message}`);
	}
	for (const message of [
		"Queue item not found",
		"queueItemId is required",
		"text-llm step returned no prompt",
		"The page was closed by the user before saving", // not Playwright's wording
	]) {
		assert.equal(isRetryableBrowserError(message), false, `a content error stays failed: ${message}`);
	}
	// The pending sweep is the retry, bounded by attempts and __retried.
	const pending = read("app/api/worker/pending/route.ts");
	assert.ok(
		/\.lt\("attempts", CONTAINER_MAX_RETRIES\)[\s\S]{0,600}\.filter\(\(j\) => mayRunAgain\(/.test(pending),
		"errored jobs are re-enqueued once, only for retryable errors",
	);
	const social = { tool: "generate_social_meta", status: "error", error: "Target page, context or browser has been closed", args: {}, attempts: 0 };
	assert.equal(mayRunAgain(social), true);
	assert.equal(mayRunAgain({ ...social, attempts: 1 }), false);
	assert.equal(mayRunAgain({ ...social, error: "queueItemId is required" }), false);
});

test("and the stale tab takes itself out of the rotation", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		/function isRunnableHere[\s\S]{0,400}if \(staleBundle\) return false/.test(
			client,
		),
		"a stale tab claims nothing, so the job is free to go elsewhere",
	);
	assert.ok(
		/markBundleStale[\s\S]{0,900}action: "disconnect"/.test(client),
		"and drops its presence row, or dispatch keeps aiming at a browser that cannot answer",
	);
	assert.ok(
		/import\("\.\/mcp-relay-handlers"\)\.then\(\s*\([\s\S]{0,600}isStaleBundleError\(err\)/.test(
			client,
		),
		"the handler bundle is a chunk too; failing to load it is the same condition, not an empty handler map",
	);
	assert.ok(
		/RELOAD_ONCE_KEY|sessionStorage/.test(client),
		"the self-heal reload is one-shot, so a genuinely broken deploy cannot loop",
	);
	assert.ok(
		/__mcpEditorOwnsStore[\s\S]{0,800}if \(ownsEditorSession\) return;/.test(client),
		"and a tab holding an unsaved MCP editor session is warned rather than reloaded out from under it",
	);

	const presence = read(
		"app/(workspace)/workspace/media/components/use-page-presence.ts",
	);
	assert.ok(
		/isMcpRelayBundleStale\(\)\) return;/.test(presence),
		"the two-minute heartbeat must not reopen the presence row the relay just closed",
	);
});

test("a stale worker recycles itself instead of holding the slot", () => {
	// A headless context that has stopped claiming still answers pings, still
	// heartbeats, and still counts against the pool — so the drain loop skipped
	// the user as covered and their jobs sat pending until the ten-minute idle
	// sweep. Three places have to agree for that to end.
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		/reloadWhenIdle\(\)/.test(client),
		"a chunk error raised while a job was running deferred the reload; it now happens once that job ends",
	);
	assert.ok(
		/if \(isSaladWorker\(\)\) return false;/.test(client),
		"and the worker does not wait for a human to decide, because there is none and its session is already lost",
	);
	assert.ok(
		/__mcpRelayBundleStale/.test(client),
		"the page publishes the condition, since it is the only thing that knows",
	);

	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.ok(
		/_bundleStale\(e\)[\s\S]{0,800}this\.close\(uid\)/.test(pool),
		"the watchdog recycles a responsive-but-useless context",
	);
	assert.ok(
		/_bundleStale\(e\)\) &&\s*\n?\s*\(await this\._activeJobs\(e\)\) === 0/.test(
			pool,
		),
		"but not out from under a render that already has the code it needs",
	);
	assert.ok(
		/_bundleStale\(e\)[\s\S]{0,400}!e\.pinned/.test(pool),
		"and not a pinned live compositor, which must keep the iframe",
	);

	const route = read("app/api/worker/pending/route.ts");
	assert.ok(
		/STALLED_MS/.test(route),
		"a job pending long past the point a healthy surface would have claimed it stops counting as covered",
	);
	assert.ok(
		/workerConnectedAt/.test(route) &&
			/connected_at/.test(route) &&
			/now - connected >= STALLED_MS/.test(route),
		"a worker page is stalled only after it has been connected long enough to claim",
	);
	assert.doesNotMatch(
		route,
		/if \(onlineWorker\.has\(u\.userId\)\) u\.stalled = true/,
		"a presence row by itself must not recycle the page that just checked in",
	);

	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.ok(
		/if \(!u\.stalled\) continue;[\s\S]{0,800}pool\.close\(u\.userId\)/.test(
			controller,
		),
		"which the drain loop answers by replacing that context, not by adding a second one",
	);
	assert.match(
		controller,
		/await chromeOpenFailed\(pool, u\.userId, e\)/,
		"a failed open is recorded and Chrome mode is dropped when no page is up",
	);
});

test("forcing the container stays an opt-in test path, not the default target", () => {
	const props = editorBegin?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	const desc = String(props.preferContainer.description);
	assert.match(desc, /test/i, "the description says what it is for");
	assert.match(
		desc,
		/user's own tab is the intended surface/,
		"and that a normal call stays on the user's tab",
	);
	assert.match(
		desc,
		/do not open Chrome on Clore/,
		"and that this path does not open Chrome on Clore",
	);

	const args = { preferContainer: true };
	assert.equal(
		withSaladEnv({ SALAD_FALLBACK_ENABLED: "1" }, () =>
			shouldPreferContainer({ userId: "u", tool: "editor_begin", args }),
		),
		true,
	);
	// Without the global switch it is inert — nobody can route onto our GPUs by
	// passing an arg to a deployment that never opted in.
	assert.equal(
		withSaladEnv({ SALAD_FALLBACK_ENABLED: undefined }, () =>
			shouldPreferContainer({ userId: "u", tool: "editor_begin", args }),
		),
		false,
	);
	assert.equal(
		withSaladEnv({ SALAD_FALLBACK_ENABLED: "1" }, () =>
			shouldPreferContainer({ userId: "u", tool: "editor_begin", args: {} }),
		),
		false,
		"and it is off unless asked for",
	);
});

test("the tools an agent has to force declare the argument that forces them", () => {
	// Routing reads args.preferContainer for any browser tool, but a strict client
	// validates against the declared schema and drops what isn't there — so an
	// undeclared argument means the tool cannot be forced at all. These two were
	// the ones that mattered: both need weights a user's tab may fail to download.
	for (const name of ["ai_preview_voice", "ai_create_cloned_voice"]) {
		const tool = generationTools.find((t) => t.name === name);
		assert.ok(tool, `${name} exists`);
		const props = tool?.inputSchema.properties as Record<
			string,
			Record<string, unknown>
		>;
		assert.ok(props?.preferContainer, `${name} declares preferContainer`);
		const desc = String(props.preferContainer.description);
		assert.match(
			desc,
			/user's own tab is the intended surface/,
			"and says a normal call stays on the user's tab",
		);
		assert.match(
			desc,
			/do not open Chrome on Clore/,
			"and that this path does not open Chrome on Clore",
		);
	}

	// One source for the shared wording, so a third tool cannot describe the same
	// argument differently.
	const editorSource = readSource("lib/mcp/tools/editor.ts");
	const generationSource = read("lib/mcp/tools/generation.ts");
	for (const [file, source] of [
		["editor.ts", editorSource],
		["generation.ts", generationSource],
	] as const) {
		assert.ok(
			/preferContainerProp\(/.test(source),
			`${file} uses the shared declaration`,
		);
	}
});

test("a session forced onto the worker keeps running there", () => {
	// editor_begin / editor_open are unpinned, so prefer-container can place
	// them on the worker; every later call pins to whichever device claimed it.
	const session = read("lib/mcp/editor-session.ts");
	assert.ok(
		/tool === "editor_begin"/.test(session),
		"editor_begin starts a session rather than continuing one",
	);
	const sessionStarters = new Set(["editor_begin", "editor_open"]);
	for (const name of sessionStarters) {
		const tool = editorTools.find((t) => t.name === name);
		const props = Object.keys((tool?.inputSchema.properties ?? {}) as object);
		assert.ok(
			props.includes("preferContainer"),
			`${name} can force the first claim onto the worker`,
		);
	}
	const laterProps = editorTools
		.filter((t) => !sessionStarters.has(t.name))
		.flatMap((t) => Object.keys((t.inputSchema.properties ?? {}) as object));
	assert.ok(
		!laterProps.includes("preferContainer"),
		"so the flag is not repeated on tools where it would be ignored",
	);
});

test("a heartbeat gap is what marks a job dead, and only for claimed jobs", () => {
	const now = Date.now();
	assert.equal(
		isJobStalled({
			status: "running",
			updated_at: new Date(now - 5_000).toISOString(),
		}),
		false,
	);
	assert.equal(
		isJobStalled({
			status: "running",
			updated_at: new Date(now - JOB_STALE_AFTER_MS - 1_000).toISOString(),
		}),
		true,
	);
	// A pending job isn't stalled, it's queued — the worker drain owns that case.
	assert.equal(
		isJobStalled({
			status: "pending",
			updated_at: new Date(now - 600_000).toISOString(),
		}),
		false,
	);
	for (const status of ["done", "error"]) {
		assert.equal(
			isJobStalled({
				status,
				updated_at: new Date(now - 600_000).toISOString(),
			}),
			false,
			`${status} is already terminal`,
		);
	}
	// The threshold matches the relay's own idle watchdog so the two never disagree.
	assert.match(read("lib/mcp/relay.ts"), /IDLE_TIMEOUT_MS = 120_000/);
	assert.equal(JOB_STALE_AFTER_MS, 120_000);
	assert.equal(PENDING_UNCLAIMED_MS, 60 * 60_000);
	assert.equal(
		isPendingUnclaimed({
			status: "pending",
			created_at: new Date(now - PENDING_UNCLAIMED_MS - 1_000).toISOString(),
			updated_at: new Date(now - PENDING_UNCLAIMED_MS - 1_000).toISOString(),
		}),
		true,
	);
	assert.equal(
		isPendingUnclaimed({
			status: "pending",
			created_at: new Date(now - 27 * 60_000).toISOString(),
			updated_at: new Date(now - 27 * 60_000).toISOString(),
		}),
		false,
		"the leftover generate_run was ~27m — too soon to expire",
	);
	assert.equal(
		isPendingUnclaimed({
			status: "running",
			created_at: new Date(now - PENDING_UNCLAIMED_MS - 1_000).toISOString(),
			updated_at: new Date(now).toISOString(),
		}),
		false,
		"a claimed job is the running-stall path, not this one",
	);
	assert.equal(
		isPendingUnclaimed({
			status: "pending",
			tool: "project_transcribe",
			created_at: new Date(now - 70 * 60_000).toISOString(),
			updated_at: new Date(now - 70 * 60_000).toISOString(),
		}),
		false,
		"a transcription waiting on Salad is not cancelled at 70 minutes",
	);
	assert.match(pendingUnclaimedMessage(61 * 60_000), /61m/);
});

test("whisper and long language jobs may sit quiet longer than two minutes", () => {
	const now = Date.now();
	assert.equal(
		jobStaleAfterMs("project_transcribe"),
		TRANSCRIBE_STALE_AFTER_MS,
	);
	assert.equal(jobStaleAfterMs("source_transcribe"), TRANSCRIBE_STALE_AFTER_MS);
	assert.equal(
		jobStaleAfterMs("source_transcribe", {}, { message: "Local Browser · Chunk 1 of 20" }),
		LOCAL_BROWSER_HANDOFF_MS,
	);
	assert.equal(
		jobStaleAfterMs("source_transcribe", {}, { message: "Cloud · Chunk 1 of 20" }),
		TRANSCRIBE_STALE_AFTER_MS,
	);
	// A browser page's claim heartbeats from a worker; quiet before its first
	// "Local Browser" line still means the page died (2026-11-07 box crash loop).
	assert.equal(
		jobStaleAfterMs("source_transcribe", {}, { message: "Loading Whisper…" }, "dev_045c33a0"),
		BROWSER_CLAIM_STALE_AFTER_MS,
	);
	// A transcription machine checks in every 10 s while Whisper runs: two missed
	// check-ins end it (lib/mcp/job-staleness.ts MACHINE_SILENCE_MS).
	assert.equal(
		jobStaleAfterMs("source_transcribe", {}, { message: "Cloud · Chunk 1 of 20" }, "salad-transcribe-ae3d4941"),
		MACHINE_SILENCE_MS,
	);
	assert.equal(
		isJobStalled(
			{
				status: "running",
				tool: "source_transcribe",
				progress: { message: "Loading Whisper…" },
				claimed_by: "dev_045c33a0",
				updated_at: new Date(now - 11 * 60_000).toISOString(),
			},
			now,
		),
		true,
	);
	assert.equal(
		jobStaleAfterMs("editor_captions_from_audio"),
		TRANSCRIBE_STALE_AFTER_MS,
	);
	assert.equal(jobStaleAfterMs("clip_generate_ideas"), LLM_STALE_AFTER_MS);
	assert.equal(jobStaleAfterMs("clip_generate_ideas"), LLM_STALE_AFTER_MS);
	assert.equal(LLM_STALE_AFTER_MS, 10 * 60_000);
	assert.equal(jobStaleAfterMs("editor_generate_mesh"), COMFY_STALE_AFTER_MS);
	assert.equal(jobStaleAfterMs("editor_generate_product_mesh"), COMFY_STALE_AFTER_MS);
	assert.equal(jobStaleAfterMs("editor_animate_scene"), COMFY_STALE_AFTER_MS);
	assert.equal(jobStaleAfterMs("editor_upscale_video"), COMFY_STALE_AFTER_MS);
	assert.equal(COMFY_STALE_AFTER_MS, 30 * 60_000);
	assert.equal(
		isJobStalled({
			status: "running",
			tool: "editor_generate_mesh",
			updated_at: new Date(now - 5 * 60_000).toISOString(),
		}),
		false,
		"a quiet mesh job at 5m is still alive",
	);
	assert.equal(TRANSCRIBE_STALE_AFTER_MS, 6 * 60 * 60_000);

	assert.equal(
		isJobStalled(
			{
				status: "running",
				tool: "project_transcribe",
				updated_at: new Date(now - 5 * 60_000).toISOString(),
			},
			now,
		),
		false,
		"five quiet minutes is still a live Whisper generate",
	);
	assert.equal(
		isJobStalled(
			{
				status: "running",
				tool: "project_transcribe",
				updated_at: new Date(
					now - TRANSCRIBE_STALE_AFTER_MS - 1_000,
				).toISOString(),
			},
			now,
		),
		true,
		"past six quiet hours the executor really is gone",
	);
	assert.equal(
		isJobStalled(
			{
				status: "running",
				tool: "clip_generate_ideas",
				updated_at: new Date(now - 5 * 60_000).toISOString(),
			},
			now,
		),
		false,
		"five quiet minutes is still a live long language generate",
	);
	assert.equal(
		isJobStalled(
			{
				status: "running",
				tool: "clip_generate_ideas",
				updated_at: new Date(now - LLM_STALE_AFTER_MS - 1_000).toISOString(),
			},
			now,
		),
		true,
		"past ten minutes the SVG executor really is gone",
	);

	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(
		client,
		/startOffThreadHeartbeat/,
		"the relay keeps PATCHing while Whisper or long language blocks the main thread",
	);
	assert.match(client, /job-heartbeat-worker\.js/);
	assert.match(
		client,
		/needsOffThreadHeartbeat/,
		"Whisper and long language share the off-thread tick",
	);
	assert.match(client, /isLlmLongJobTool\(tool\)/);
	assert.match(
		read("lib/mcp/relay.ts"),
		/isLlmLongJobTool\(opts\.tool\)/,
		"dispatch uses the same longer idle window as the sweep",
	);
	const worker = read("public/mcp/job-heartbeat-worker.js");
	assert.match(worker, /\/api\/mcp\/jobs/);
	assert.match(worker, /s elapsed/);
	assert.match(
		read("lib/mcp/tools/jobs.ts"),
		/jobStaleAfterMs\(data\.tool/,
		"polling uses the same per-tool window as the sweep",
	);
});

test("the failure says where it died, not just that it timed out", () => {
	const msg = stalledJobMessage(
		{ phase: "render", message: "Generating SVG…", progress: 40 },
		5 * 60_000,
	);
	assert.match(msg, /40%/, "the percentage it stuck at is the whole complaint");
	assert.match(msg, /Generating SVG/);
	assert.match(msg, /5m/);
	// No progress ever reported is still a usable message.
	assert.match(stalledJobMessage(null, 121_000), /stopped responding/);
});

test("a stalled job is failed and handed to the worker for one more try", async () => {
	const t = fakeJobsTable({ insertedId: "job-2" });
	const res = await withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: "1" }, () =>
		resolveStalledJob(t.client, staleRow()),
	);
	assert.equal(res.failed, true);
	assert.equal(res.retryJobId, "job-2");

	const [update] = t.of("update");
	const payload = update.payload as Record<string, unknown>;
	assert.equal(payload.status, "error");
	assert.match(String(payload.error), /stopped responding/);
	assert.deepEqual(
		(payload.args as Record<string, unknown>).__retried,
		true,
		"the old row is marked so the worker drain doesn't re-enqueue it too",
	);
	// The write re-checks liveness, so a job that heartbeats mid-sweep survives.
	assert.deepEqual(
		update.filters.find((f) => f[0] === "eq" && f[1][0] === "status")?.[1],
		["status", "running"],
	);
	const guard = update.filters.find((f) => f[0] === "lt");
	assert.equal(guard?.[1][0], "updated_at");
	const cutoff = Date.parse(String(guard?.[1][1]));
	assert.ok(
		Math.abs(cutoff - (Date.now() - LLM_STALE_AFTER_MS)) < 5_000,
		"guarded on the same staleness cutoff it was selected by",
	);

	const [insert] = t.of("insert");
	const retry = insert.payload as Record<string, unknown>;
	assert.equal(retry.status, "pending");
	assert.equal(retry.attempts, 1);
	const retryArgs = retry.args as Record<string, unknown>;
	assert.equal(
		retryArgs.__workerOnly,
		true,
		"the retry runs where models are baked in",
	);
	assert.equal(retryArgs.__retried, undefined, "and is itself a fresh attempt");
	assert.equal(retryArgs.experienceId, "exp-1", "carrying the original args");
});

test("a job that heartbeats between the read and the write keeps running", async () => {
	const t = fakeJobsTable({ updateMatches: false });
	const res = await withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: "1" }, () =>
		resolveStalledJob(t.client, staleRow()),
	);
	assert.equal(res.failed, false);
	assert.equal(res.retryJobId, null);
	assert.equal(
		t.of("insert").length,
		0,
		"and no duplicate attempt is enqueued",
	);
});

test("jobs that cannot be retried elsewhere are failed, not re-dispatched", async () => {
	const cases: Array<
		[string, Record<string, unknown>, Record<string, string | undefined>]
	> = [
		[
			"a pinned editor session's project died with its tab",
			{ args: { __deviceId: "device-a" } },
			{ SALAD_FALLBACK_ENABLED: "1" },
		],
		[
			"it already used its retry",
			{ attempts: 1 },
			{ SALAD_FALLBACK_ENABLED: "1" },
		],
		[
			"it IS the retry",
			{ args: { __retried: true } },
			{ SALAD_FALLBACK_ENABLED: "1" },
		],
		[
			"there is no worker to retry on",
			{},
			{ SALAD_FALLBACK_ENABLED: undefined },
		],
	];
	for (const [why, over, env] of cases) {
		const t = fakeJobsTable({});
		const res = await withSaladEnvAsync(env, () =>
			resolveStalledJob(t.client, staleRow(over)),
		);
		assert.equal(res.failed, true, `${why}: still reaches a terminal state`);
		assert.equal(res.retryJobId, null, why);
		assert.equal(t.of("insert").length, 0, why);
		const payload = t.of("update")[0].payload as Record<string, unknown>;
		assert.equal(
			payload.args,
			undefined,
			`${why}: no pointless __retried marker`,
		);
	}
});

test("an index pass whose machine went away is retried past the single retry; a live machine's stall is not", async () => {
	const { LOST_MACHINE_MAX_RETRIES, LOST_MACHINE_QUIET_MS, machineWasLost, stallRetryCap } = await import(
		"../lib/mcp/job-staleness"
	);
	const now = Date.now();
	assert.equal(machineWasLost(new Date(now - LOST_MACHINE_QUIET_MS - 1_000).toISOString(), now), true);
	assert.equal(machineWasLost(new Date(now - 20_000).toISOString(), now), false, "heartbeating again: the box came back");
	assert.equal(machineWasLost(null, now), false, "unknown is not lost");
	assert.equal(stallRetryCap("source_index_segments", true), LOST_MACHINE_MAX_RETRIES);
	assert.equal(stallRetryCap("source_index_segments", false), 1);
	assert.equal(stallRetryCap("clip_generate_ideas", true), 1, "only the passes that resume from saved rows");

	// 2026-11-11: af812932 was last seen 12:39:01, its segment job called stalled at 12:50:28.
	const segmentRow = (attempts: number) =>
		staleRow({
			tool: "source_index_segments",
			attempts,
			instance_id: "salad-vision-af812932",
			args: { files: [{ provider: "SharedStorage", fileId: "a.mp4" }] },
			updated_at: new Date(now - 11 * 60_000).toISOString(),
		});
	const gone = new Date(now - 11 * 60_000).toISOString();
	const alive = new Date(now - 5_000).toISOString();
	const resolve = (attempts: number, instanceLastSeen: string | undefined) => {
		const t = fakeJobsTable({ insertedId: "job-next", instanceLastSeen });
		return withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: "1" }, () => resolveStalledJob(t.client, segmentRow(attempts))).then(
			(res) => ({ res, t }),
		);
	};

	const second = await resolve(1, gone);
	assert.equal(second.res.retryJobId, "job-next", "the second lost machine no longer ends the batch");
	assert.equal((second.t.of("insert")[0].payload as { attempts: number }).attempts, 2);

	const last = await resolve(LOST_MACHINE_MAX_RETRIES, gone);
	assert.deepEqual([last.res.failed, last.res.retryJobId], [true, null], "bounded");

	const hung = await resolve(1, alive);
	assert.deepEqual([hung.res.failed, hung.res.retryJobId], [true, null], "a box that is up and quiet used the job's one retry");

	const unknown = await resolve(1, undefined);
	assert.equal(unknown.res.retryJobId, null, "no fleet row: the single retry stands");
});

test("the sweep only looks at claimed jobs that have gone quiet", async () => {
	const t = fakeJobsTable({
		rows: [staleRow(), staleRow({ id: "job-3" })],
		insertedId: "job-r",
	});
	const out = await withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: "1" }, () =>
		sweepStalledJobs(t.client),
	);
	assert.deepEqual(out, {
		scanned: 2,
		failed: 2,
		redispatched: 2,
		pendingExpired: 0,
		pendingRedispatched: 0,
	});

	const scan = t.statements[0];
	assert.equal(scan.op, "select:mcp_jobs");
	assert.deepEqual(
		scan.filters.find((f) => f[0] === "eq")?.[1],
		["status", "running"],
		"pending jobs are queued, not stalled",
	);
	assert.equal(scan.filters.find((f) => f[0] === "lt")?.[1][0], "updated_at");
	assert.ok(
		scan.filters.some((f) => f[0] === "limit"),
		"one tick stays bounded",
	);
});

test("an hour-old pending job is cancelled and re-queued once", async () => {
	const created = new Date(Date.now() - PENDING_UNCLAIMED_MS - 5_000).toISOString();
	const t = fakeJobsTable({ insertedId: "job-retry" });
	const res = await resolvePendingUnclaimedJob(t.client, {
		id: "job-1",
		user_id: "user-1",
		tool: "generate_run",
		args: { pipelineId: "p1", __workerOnly: true },
		attempts: 0,
		progress: null,
		status: "pending",
		created_at: created,
		updated_at: created,
	});
	assert.equal(res.failed, true);
	assert.equal(res.retryJobId, "job-retry");
	assert.match(res.error, /Queued for \d+m without a machine/);

	const [update] = t.of("update");
	const payload = update.payload as Record<string, unknown>;
	assert.equal(payload.status, "error");
	assert.deepEqual(
		update.filters.find((f) => f[0] === "eq" && f[1][0] === "status")?.[1],
		["status", "pending"],
	);
	assert.equal(update.filters.find((f) => f[0] === "lt")?.[1][0], "created_at");

	const retry = t.of("insert")[0].payload as Record<string, unknown>;
	assert.equal(retry.status, "pending");
	assert.equal(retry.attempts, 1);
	assert.equal((retry.args as Record<string, unknown>).__workerOnly, true);
	assert.equal((retry.args as Record<string, unknown>).__retried, undefined);
});

test("a second pending hour does not resubmit forever", async () => {
	const created = new Date(Date.now() - PENDING_UNCLAIMED_MS - 5_000).toISOString();
	const t = fakeJobsTable({ insertedId: "job-nope" });
	const res = await resolvePendingUnclaimedJob(t.client, {
		id: "job-1",
		user_id: "user-1",
		tool: "generate_run",
		args: { pipelineId: "p1", __workerOnly: true },
		attempts: 1,
		progress: null,
		status: "pending",
		created_at: created,
		updated_at: created,
	});
	assert.equal(res.failed, true);
	assert.equal(res.retryJobId, null);
	assert.equal(t.of("insert").length, 0);
	const payload = t.of("update")[0].payload as Record<string, unknown>;
	assert.equal(payload.args, undefined, "no __retried stamp when we will not retry");
});

test("the sweep expires unclaimed pending rows on the same cron tick", async () => {
	const created = new Date(Date.now() - PENDING_UNCLAIMED_MS - 5_000).toISOString();
	const t = fakeJobsTable({
		rows: [
			{
				id: "job-pend",
				user_id: "user-1",
				tool: "generate_run",
				args: { pipelineId: "p1" },
				attempts: 0,
				progress: null,
				status: "pending",
				created_at: created,
				updated_at: created,
			},
		],
		insertedId: "job-retry",
	});
	const out = await sweepStalledJobs(t.client);
	assert.equal(out.pendingExpired, 1);
	assert.equal(out.pendingRedispatched, 1);
	assert.equal(out.failed, 0);
	const pendingScan = t.statements.find(
		(s) =>
			s.op === "select:mcp_jobs" &&
			s.filters.some((f) => f[0] === "eq" && f[1][0] === "status" && f[1][1] === "pending"),
	);
	assert.ok(pendingScan, "second select is pending-only");
});

test("the sweep does not fail a long language job that has only been quiet for minutes", async () => {
	const t = fakeJobsTable({
		rows: [
			staleRow({
				id: "job-svg",
				tool: "clip_generate_ideas",
				updated_at: new Date(Date.now() - 5 * 60_000).toISOString(),
			}),
		],
		insertedId: "job-r",
	});
	const out = await withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: "1" }, () =>
		sweepStalledJobs(t.client),
	);
	assert.deepEqual(out, {
		scanned: 1,
		failed: 0,
		redispatched: 0,
		pendingExpired: 0,
		pendingRedispatched: 0,
	});
	assert.equal(t.of("update").length, 0, "the row is left running");
	assert.equal(t.of("insert").length, 0);
});

test("the sweep does not fail a Whisper job that has only been quiet for minutes", async () => {
	const t = fakeJobsTable({
		rows: [
			staleRow({
				id: "job-stt",
				tool: "project_transcribe",
				updated_at: new Date(Date.now() - 5 * 60_000).toISOString(),
			}),
		],
		insertedId: "job-r",
	});
	const out = await withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: "1" }, () =>
		sweepStalledJobs(t.client),
	);
	assert.deepEqual(out, {
		scanned: 1,
		failed: 0,
		redispatched: 0,
		pendingExpired: 0,
		pendingRedispatched: 0,
	});
	assert.equal(t.of("update").length, 0, "the row is left running");
	assert.equal(t.of("insert").length, 0);
});

test("a closed local browser transcription is handed to the cloud", async () => {
	const quiet = new Date(Date.now() - LOCAL_BROWSER_HANDOFF_MS - 1_000).toISOString();
	assert.equal(
		isJobStalled({
			status: "running",
			tool: "source_transcribe",
			updated_at: quiet,
			progress: { message: "Local Browser · Chunk 2 of 20" },
		}),
		true,
	);
	assert.equal(
		isJobStalled({
			status: "running",
			tool: "source_transcribe",
			updated_at: quiet,
			progress: { message: "Cloud · Chunk 2 of 20" },
		}),
		false,
	);
	const t = fakeJobsTable({ insertedId: "job-cloud" });
	const res = await withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: undefined }, () =>
		resolveStalledJob(
			t.client,
			staleRow({
				tool: "source_transcribe",
				updated_at: quiet,
				progress: { message: "Local Browser · Chunk 2 of 20", chunksDone: 2, chunksTotal: 20 },
			}),
		),
	);
	assert.equal(res.retryJobId, "job-cloud");
	const retry = t.of("insert")[0].payload as { args: Record<string, unknown> };
	assert.equal(retry.args.__workerOnly, true);
});

test("failing a Whisper job still waits the long cutoff on the write", async () => {
	const t = fakeJobsTable({ insertedId: "job-2" });
	await withSaladEnvAsync({ SALAD_FALLBACK_ENABLED: "1" }, () =>
		resolveStalledJob(
			t.client,
			staleRow({
				tool: "project_transcribe",
				updated_at: new Date(
					Date.now() - TRANSCRIBE_STALE_AFTER_MS - 1_000,
				).toISOString(),
			}),
		),
	);
	const guard = t.of("update")[0].filters.find((f) => f[0] === "lt");
	const cutoff = Date.parse(String(guard?.[1][1]));
	assert.ok(
		Math.abs(cutoff - (Date.now() - TRANSCRIBE_STALE_AFTER_MS)) < 5_000,
		"a mid-inference PATCH must not lose the race against a 2-minute cutoff",
	);
});

test("the sweep runs on traffic, with no schedule, whether or not Salad is configured", () => {
	const crons = JSON.parse(read("lib/cron/schedule.json")).crons as Array<{ path: string }>;
	assert.ok(!crons.some((c) => c.path === "/api/cron/worker-monitor"), "no watchdog cron");
	const upkeep = read("lib/fleet/upkeep.ts");
	assert.match(upkeep, /sweepStalledJobs\(supabase\)/, "upkeep performs the sweep");
	assert.doesNotMatch(upkeep, /isSaladFallbackConfigured/, "a dead tab strands a job just as thoroughly");
	for (const route of ["app/api/worker/pending/route.ts", "app/api/worker/claim/route.ts", "app/api/mcp/jobs/route.ts"]) {
		assert.match(read(route), /runUpkeepSoon\(\)/, `${route} runs upkeep`);
	}
});

/** An errored row of the shape `generate_run` left behind on the wrong tab. */
const failedRow = (over: Record<string, unknown> = {}) => ({
	...staleRow(),
	tool: "generate_run",
	status: "error",
	args: { experienceId: "exp-1", pipelineId: "pipe-1" } as Record<
		string,
		unknown
	> | null,
	error:
		'This browser session can\'t run "generate_run". Open the Generate section for this pipeline and try again — or wait, since the job is being re-dispatched to the cloud render worker (poll mcp_job_status for the retry job id).',
	...over,
});

test("a job that failed after handing back a poll handle still reaches the worker", async () => {
	// dispatchBrowserJob only retries a failure it is still holding the connection
	// for, and a long-running tool returns a handle the moment a browser claims the
	// job. So `generate_run`, claimed by a tab with no Generate section mounted, was
	// terminal — with a worker online that could have run it.
	const t = fakeJobsTable({ insertedId: "job-9" });
	const row = failedRow();
	const retryJobId = await withSaladEnvAsync(
		{ SALAD_FALLBACK_ENABLED: "1" },
		() => redispatchFailedJob(t.client, row),
	);
	assert.equal(retryJobId, "job-9");

	const [update] = t.of("update");
	const filters = update.filters.filter((f) => f[0] === "eq").map((f) => f[1]);
	assert.deepEqual(
		filters.find((f) => f[0] === "status"),
		["status", "error"],
	);
	assert.deepEqual(
		filters.find((f) => f[0] === "updated_at"),
		["updated_at", row.updated_at],
		"updated_at is the claim, so a second poll cannot enqueue a second render",
	);

	const retry = t.of("insert")[0].payload as Record<string, unknown>;
	const retryArgs = retry.args as Record<string, unknown>;
	assert.equal(retryArgs.__workerOnly, true);
	assert.equal(
		retryArgs.pipelineId,
		"pipe-1",
		"the worker needs the pipeline to mount its planner",
	);
	assert.equal(retry.attempts, 1);
});

test("a failure that is about the request is left alone", async () => {
	const cases: Array<
		[string, Record<string, unknown>, Record<string, string | undefined>]
	> = [
		[
			"bad arguments would fail identically on the worker",
			{ error: "pipelineId is required" },
			{ SALAD_FALLBACK_ENABLED: "1" },
		],
		[
			"a job still running is not a failure",
			{ status: "running" },
			{ SALAD_FALLBACK_ENABLED: "1" },
		],
		[
			"the retry itself must not spawn another",
			{ args: { __retried: true } },
			{ SALAD_FALLBACK_ENABLED: "1" },
		],
		[
			"a pinned editor session has nothing to edit anywhere else",
			{ args: { __deviceId: "device-a" } },
			{ SALAD_FALLBACK_ENABLED: "1" },
		],
		[
			"there is no worker to retry on",
			{},
			{ SALAD_FALLBACK_ENABLED: undefined },
		],
	];
	for (const [why, over, env] of cases) {
		const t = fakeJobsTable({ insertedId: "job-9" });
		const retryJobId = await withSaladEnvAsync(env, () =>
			redispatchFailedJob(t.client, failedRow(over)),
		);
		assert.equal(retryJobId, null, why);
		assert.equal(t.of("insert").length, 0, why);
		assert.equal(t.of("update").length, 0, `${why}: and nothing is claimed`);
	}
});

test("an online worker no longer means a failed job is nobody's problem", () => {
	// The background drain skipped every errored job for a user who already had a
	// worker session up. An errored row is not queued work, so "a worker is online"
	// meant it was never re-enqueued at all — which is exactly the state a
	// preferContainer editor session leaves the user in.
	const route = read("app/api/worker/pending/route.ts");
	const errorStart = route.indexOf("for (const j of errored)");
	const errorEnd = route.indexOf("const backgroundJobs");
	const errorLoop = route.slice(
		errorStart,
		errorEnd > errorStart ? errorEnd : undefined,
	);
	assert.doesNotMatch(
		errorLoop,
		/if \(onlineWorker\.has\(userId\)\) continue;/,
		"a retryable failure must be re-enqueued whether or not a worker is up",
	);
	assert.match(
		route,
		/mintAuthorizeUrl/,
		"re-enqueued users get a pre-minted authorizeUrl so the container can rebind pipeline",
	);
});

test("polling a stalled job ends it instead of reporting 40% forever", () => {
	const jobs = read("lib/mcp/tools/jobs.ts");
	assert.ok(
		/const stale = isJobStalled\(data\);[\s\S]{0,400}resolveStalledJob\(ctx\.supabase, data\)/.test(
			jobs,
		),
		"the poll resolves the stall rather than only flagging it",
	);
	assert.ok(
		/isPendingUnclaimed\(data\)[\s\S]{0,800}resolvePendingUnclaimedJob/.test(jobs),
		"an hour-old pending job is cancelled (and retried) from the same poll",
	);
	assert.ok(
		/status: "error"[\s\S]{0,120}retryJobId = res\.retryJobId/.test(jobs),
		"the caller sees a terminal status",
	);
	assert.ok(
		/out\.nextStep = nextStepPollJob\(retryJobId, data\.tool\)/.test(jobs),
		"and is pointed at the retry rather than the dead job",
	);
	assert.ok(
		/else if \(data\.status === "error"\)[\s\S]{0,400}redispatchFailedJob\(ctx\.supabase, data\)/.test(
			jobs,
		),
		"a job that failed rather than stalled gets the same second chance",
	);

	const status = jobTools.find((t) => t.name === "mcp_job_status");
	const props = status?.outputSchema?.properties as Record<string, unknown>;
	assert.ok(
		props?.retryJobId,
		"the replacement job is part of the advertised output",
	);
	assert.match(
		String(status?.description),
		/retryJobId/,
		"and the description tells the caller to follow it",
	);
	assert.ok(props?.ok, "ok is advertised so a poll is not silently success");
	assert.ok(
		/ok: data\.status !== "error"/.test(jobs),
		"an errored job is ok:false, not a 200-with-error-body lie",
	);
	assert.ok(
		/readRetryJobId\(data\.args\)/.test(jobs),
		"later polls still surface the persisted retryJobId",
	);
	assert.ok(
		/persistRetryJobId/.test(read("lib/mcp/job-staleness.ts")),
		"the original row keeps __retryJobId after redispatch",
	);
});
