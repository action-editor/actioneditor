/**
 * The v2 page claim: a user's tab and a box's Chrome pages claim through
 * claim_mcp_jobs_v2 (lib/mcp/page-claim-v2.ts), hold a lease they renew once
 * a minute, and hear a cancel in the renew reply
 * (public/mcp/job-heartbeat-worker.js, packages/actioneditor-editor/services/
 * mcp-relay-lease.ts). isRunnableHere reads a row's lane columns when the
 * server lists them and the stamps otherwise. The SQL is claim_mcp_jobs_v2 in
 * supabase/schema.sql; these tests use fakes for the database and the
 * Worker's globals.
 */
import "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ClaimRpcRow } from "../lib/fleet/claim-v2";
import {
	type Lane,
	LANE_TOOLS,
	LANES,
	laneForTool,
	lanesForRunner,
	type RunnerKind,
	type RunnerMachine,
	runnerKindsFor,
} from "../lib/mcp/job-lanes";
import { type JobQueueItem, jobQueueItemFromRow } from "../lib/mcp/job-queue";
import {
	claimPageJob,
	clearPageMachineCache,
	isJobUuid,
	loadPageJobQueue,
	PAGE_RENEW_MS,
	type PageClaimer,
	type PageJobColumns,
	type PageRpc,
	pageClaimable,
	pageClaimParams,
	pageClaimV2Reply,
	pageIdentityFromSearch,
	pageLeaseFor,
	pageLeaseOwner,
	parseLeaseRef,
	parseRenewState,
	renewPageLease,
	resolvePageClaimer,
} from "../lib/mcp/page-claim-v2";
import {
	isRunnableHere,
	type PendingJob,
	registerMcpRelayHandlers,
} from "../packages/actioneditor-editor/services/mcp-relay-client";
import {
	columnsAllowJob,
	isHolderWrite,
	leaseRenewIntervalMs,
	parseJobLease,
	parsePageClaimV2,
	RELAY_RENEW_INTERVAL_MS,
	relayJobsUrl,
	renewVerdict,
	withLeaseFence,
} from "../packages/actioneditor-editor/services/mcp-relay-lease";
import { schemaFunction } from "./helpers/schema-sql";

// Lightning studios are off for users (lightningStudiosEnabled). These cases
// keep the routing they would get back under LIGHTNING_STUDIOS=1 tested.
process.env.LIGHTNING_STUDIOS = "1";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const JOB = "0b5f7a52-8d4e-4a8e-9c1b-2f3a4b5c6d7e";
const USER = "user-1";
const T0 = Date.parse("2026-11-08T12:00:00.000Z");

// Generate's handlers register while Generate is mounted; register them here so
// isRunnableHere does not lazy-load the real handler bundle (UI code) in Node.
const noop = async () => ({ ok: true });
registerMcpRelayHandlers({
	generate_run: noop,
	generate_videos_from_clips: noop,
	generate_videos_from_csv: noop,
	generate_social_meta: noop,
});

/** A box page: worker-boot sets these on the window. */
function asBoxPage<T>(instanceId: string, fn: () => T): T {
	const g = globalThis as { window?: unknown };
	const before = g.window;
	g.window = { __isSaladWorker: true, __workerInstanceId: instanceId, location: { origin: "http://localhost" } };
	try {
		return fn();
	} finally {
		g.window = before;
	}
}

/** The row as the v2 list sends it: the lanes trigger's columns for this tool and these stamps. */
function columnRow(tool: string, args: Record<string, unknown>, claim: { runnerKind: RunnerKind; lanes: Lane[] }): PendingJob {
	return {
		id: JOB,
		tool,
		args,
		lane: laneForTool(tool, args),
		runner_kinds: runnerKindsFor(tool, args),
		claim,
	};
}

// ─── The relay's pure pieces ────────────────────────────────────────────────

test("the claim reply's lease: owner and epoch or nothing; the lane's length and the server's cadence", () => {
	assert.deepEqual(parseJobLease({ owner: "dev-1", epoch: 3, ms: 180_000, until: "2026-11-08T12:03:00Z", renewMs: 60_000 }), {
		owner: "dev-1",
		epoch: 3,
		ms: 180_000,
		until: "2026-11-08T12:03:00Z",
		renewMs: 60_000,
	});
	assert.deepEqual(parseJobLease({ owner: " clore-1 ", epoch: 0 }), {
		owner: "clore-1",
		epoch: 0,
		ms: 120_000,
		until: null,
		renewMs: 60_000,
	});
	// A v1 claim carries no lease; a malformed one is no lease either.
	assert.equal(parseJobLease(undefined), null);
	assert.equal(parseJobLease({ epoch: 1 }), null);
	assert.equal(parseJobLease({ owner: "dev-1", epoch: 1.5 }), null);
	assert.equal(parseJobLease({ owner: "dev-1", epoch: -1 }), null);
	assert.equal(parseJobLease({ owner: "", epoch: 1 }), null);
});

test("renew cadence: once a minute, never later than half the lease, never more often than every 15 s", () => {
	assert.equal(RELAY_RENEW_INTERVAL_MS, 60_000);
	assert.equal(PAGE_RENEW_MS, RELAY_RENEW_INTERVAL_MS, "the server's cadence is the relay's");
	assert.equal(leaseRenewIntervalMs({ ms: 120_000, renewMs: 60_000 }), 60_000);
	assert.equal(leaseRenewIntervalMs({ ms: 180_000, renewMs: 60_000 }), 60_000, "a transcript's three minutes renew every minute too");
	assert.equal(leaseRenewIntervalMs({ ms: 40_000, renewMs: 60_000 }), 20_000, "a short lease renews at half its length");
	assert.equal(leaseRenewIntervalMs({ ms: 10_000, renewMs: 60_000 }), 15_000);
	assert.equal(leaseRenewIntervalMs({ ms: 120_000, renewMs: 30_000 }), 30_000, "the server may ask for more often");
	assert.equal(leaseRenewIntervalMs({ ms: 600_000, renewMs: 300_000 }), 60_000, "but never less than once a minute");
	assert.equal(leaseRenewIntervalMs({ ms: Number.NaN, renewMs: 0 }), 60_000);
	// A two-minute lease renewed every minute survives one lost renew.
	const cadence = leaseRenewIntervalMs({ ms: 120_000, renewMs: 60_000 });
	assert.ok(cadence * 2 <= 120_000);
});

test("cancel and loss come from the renew reply's state; a blip or a pause keeps the work going", () => {
	assert.equal(renewVerdict({ ok: true, state: "ok", leaseUntil: "2026-11-08T12:02:00Z", cancelled: false }), "keep");
	assert.equal(renewVerdict({ ok: true, state: "paused" }), "keep");
	assert.equal(renewVerdict(null), "keep", "no answer is not a reason to stop");
	assert.equal(renewVerdict({ error: "boom" }), "keep");
	assert.equal(renewVerdict({ ok: true, state: "cancelled", cancelled: true }), "cancelled");
	assert.equal(renewVerdict({ ok: true, written: false, cancelled: true }), "cancelled", "a write reply's cancelled reads the same");
	for (const state of ["lost", "done", "error", "missing"]) assert.equal(renewVerdict({ ok: true, state }), "lost", state);
});

test("every holder write carries the lease; a renew and an unheld job do not", () => {
	const lease = { owner: "dev-1", epoch: 4 };
	assert.deepEqual(withLeaseFence({ progress: { progress: 40 } }, lease), { progress: { progress: 40 }, lease });
	assert.deepEqual(withLeaseFence({ result: { ok: true }, status: "done" }, lease), {
		result: { ok: true },
		status: "done",
		lease,
	});
	assert.deepEqual(withLeaseFence({ error: "Cancelled by caller", status: "error" }, lease), {
		error: "Cancelled by caller",
		status: "error",
		lease,
	});
	assert.deepEqual(withLeaseFence({ renew: lease }, lease), { renew: lease });
	assert.deepEqual(withLeaseFence({ progress: {} }, null), { progress: {} }, "a v1 claim writes as it always has");
	assert.equal(isHolderWrite({ renew: lease, progress: {} }), false);
	assert.equal(isHolderWrite({}), false);
});

test("the job list says who is asking: a tab, or a box page with its instance", () => {
	assert.equal(relayJobsUrl({ worker: false }), "/api/mcp/jobs?worker=0");
	assert.equal(relayJobsUrl({ worker: false, instanceId: "clore-1" }), "/api/mcp/jobs?worker=0");
	assert.equal(relayJobsUrl({ worker: true, instanceId: " clore-1 " }), "/api/mcp/jobs?worker=1&instanceId=clore-1");
	assert.equal(relayJobsUrl({ worker: true, instanceId: null }), "/api/mcp/jobs?worker=1");
	assert.deepEqual(pageIdentityFromSearch(new URLSearchParams("worker=0")), { worker: false, instanceId: null });
	assert.deepEqual(pageIdentityFromSearch(new URLSearchParams("worker=1&instanceId=clore-1")), {
		worker: true,
		instanceId: "clore-1",
	});
	// An old bundle asks with no query: the v1 list.
	assert.deepEqual(pageIdentityFromSearch(new URLSearchParams("")), { worker: undefined, instanceId: null });
});

test("the list's claimV2 and the columns' answer: null without both, so the stamps decide", () => {
	const claim = parsePageClaimV2({ enabled: true, runnerKind: "tab", lanes: ["editor", "render"] });
	assert.deepEqual(claim, { runnerKind: "tab", lanes: ["editor", "render"] });
	assert.equal(parsePageClaimV2(undefined), null, "a v1 list has no claimV2");
	assert.equal(parsePageClaimV2({ enabled: false }), null);
	assert.equal(parsePageClaimV2({ enabled: true, lanes: [] }), null);

	assert.equal(columnsAllowJob({ lane: "editor", runner_kinds: ["box_chrome", "tab"] }, claim), true);
	assert.equal(columnsAllowJob({ lane: "editor", runner_kinds: ["box_chrome"] }, claim), false, "not this page's kind");
	assert.equal(columnsAllowJob({ lane: "transcribe", runner_kinds: ["tab"] }, claim), false, "not a lane this page asks for");
	assert.equal(columnsAllowJob({ lane: "editor", runner_kinds: [] }, claim), false, "nobody claims it");
	assert.equal(columnsAllowJob({ lane: null, runner_kinds: null }, claim), null, "a row the trigger never filled");
	assert.equal(columnsAllowJob({ lane: "editor" }, claim), null);
	assert.equal(columnsAllowJob({ lane: "editor", runner_kinds: ["tab"] }, null), null, "a page the server keeps on v1");
});

// ─── isRunnableHere with column-shaped rows ─────────────────────────────────

test("isRunnableHere reads the columns when the server lists them, the stamps otherwise (a tab)", () => {
	const tab = { runnerKind: "tab" as RunnerKind, lanes: lanesForRunner("tab") };
	// A stamp the columns contradict: the columns win on v2.
	const workerOnly = { id: JOB, tool: "editor_add_text", args: { __workerOnly: true } };
	assert.equal(isRunnableHere(workerOnly), false, "v1: a worker-only job is never a tab's");
	assert.equal(isRunnableHere({ ...workerOnly, lane: "editor", runner_kinds: ["box_chrome", "tab"], claim: tab }), true);
	const plain = { id: JOB, tool: "editor_add_text", args: {} };
	assert.equal(isRunnableHere(plain), true);
	assert.equal(isRunnableHere({ ...plain, lane: "editor", runner_kinds: ["box_chrome"], claim: tab }), false);
	assert.equal(isRunnableHere({ ...plain, lane: "editor", runner_kinds: ["tab"], claim: null }), true, "no claimV2: stamps");
	assert.equal(isRunnableHere({ ...workerOnly, lane: null, runner_kinds: null, claim: tab }), false, "no columns: stamps");

	// The trigger's own columns for real rows.
	assert.equal(isRunnableHere(columnRow("editor_add_text", {}, tab)), true);
	assert.equal(isRunnableHere(columnRow("editor_add_text", { __workerOnly: true }, tab)), false);
	assert.equal(isRunnableHere(columnRow("editor_compose_image", {}, tab)), false, "Comfy work");
	assert.equal(isRunnableHere(columnRow("editor_generate_image", { provider: "chrome" }, tab)), true);
	assert.equal(isRunnableHere(columnRow("editor_generate_image", { provider: "comfy" }, tab)), false);
	assert.equal(isRunnableHere(columnRow("source_index_vision", { __browserIndex: true }, tab)), true, "the relay's offer");
	assert.equal(isRunnableHere(columnRow("source_index_vision", { __sidecarJob: true }, tab)), false, "the box's copy");
	assert.equal(isRunnableHere(columnRow("template_render_video", { __instanceId: "clore-1" }, tab)), false, "pinned to a box");
});

test("isRunnableHere on a box page: columns for its kind; its own editor-vision stamp and the controller's rows stay the page's to read", () => {
	const box = { runnerKind: "box_chrome" as RunnerKind, lanes: lanesForRunner("box_chrome") };
	asBoxPage("clore-1", () => {
		assert.equal(isRunnableHere(columnRow("template_render_video", {}, box)), true);
		assert.equal(isRunnableHere(columnRow("template_render_video", { __instanceId: "clore-1" }, box)), true);
		assert.equal(isRunnableHere(columnRow("template_render_video", { __instanceId: "clore-2" }, box)), false);
		// The 9B box's controller runs a stamped language job; its page does not,
		// though the column lists box_chrome for the controller.
		const stamped = columnRow("clip_generate_ideas", { __comfyJob: true }, box);
		assert.ok(stamped.runner_kinds?.includes("box_chrome"));
		assert.equal(isRunnableHere(stamped), false);
		// A vision job the server stamped for this box's Chrome, and for another one.
		const mine = { __sidecarJob: true, __editorVision: "clore-1" };
		const theirs = { __sidecarJob: true, __editorVision: "clore-2" };
		assert.equal(isRunnableHere(columnRow("media_understand", mine, box)), true);
		assert.equal(isRunnableHere(columnRow("media_understand", theirs, box)), false);
		assert.equal(isRunnableHere(columnRow("media_understand", {}, box)), false, "no stamp, no claim");
		// An unknown tool waits for the tab (job-lanes.ts): a box page leaves it.
		assert.equal(isRunnableHere(columnRow("some_new_tool", {}, box)), false);
		assert.equal(isRunnableHere({ id: JOB, tool: "some_new_tool", args: {} }), true, "v1 took it here");
	});
});

/** Every tool the lane model names, a few it does not, and the routing stamps. */
const MATRIX_TOOLS = [
	...new Set([
		...LANES.flatMap((lane) => [...LANE_TOOLS[lane]]),
		"editor_add_text",
		"editor_begin",
		"editor_open",
		"editor_export_video",
		"editor_animate_image",
		"editor_generate_portrait",
		"editor_captions_from_audio",
		"ai_load_model",
		"some_new_tool",
	]),
];
const MATRIX_STAMPS: Record<string, unknown>[] = [
	{},
	{ __browserIndex: true },
	{ __tabOnly: true, __browserIndex: true },
	{ __workerOnly: true },
	{ __workerOnly: true, __browserIndex: true },
	{ __comfyJob: true },
	{ __sidecarJob: true },
	{ __instanceId: "clore-1" },
	{ __instanceId: "clore-2" },
	{ provider: "chrome" },
	{ provider: "comfy" },
	{ __editorVision: "clore-1" },
	{ __editorVision: "clore-1", __sidecarJob: true },
	{ __editorVision: "clore-2", __sidecarJob: true },
	{ __background: true },
];

/** The rows the columns let this page take that the stamps did not. */
function looserThanStamps(kind: RunnerKind): string[] {
	const claim = { runnerKind: kind, lanes: lanesForRunner(kind) };
	const looser: string[] = [];
	for (const tool of MATRIX_TOOLS) {
		for (const args of MATRIX_STAMPS) {
			const v1 = isRunnableHere({ id: JOB, tool, args: { ...args } });
			const v2 = isRunnableHere(columnRow(tool, { ...args }, claim));
			if (v2 && !v1) looser.push(`${tool} ${JSON.stringify(args)}`);
		}
	}
	return looser;
}

test("the columns never let a page take a row the stamps kept from it (tab, full and light box)", () => {
	assert.deepEqual(looserThanStamps("tab"), []);
	assert.deepEqual(
		asBoxPage("clore-1", () => looserThanStamps("box_chrome")),
		[],
	);
	assert.deepEqual(
		asBoxPage("clore-1", () => looserThanStamps("box_chrome_light")),
		[],
	);
	// The one known difference, outside the matrix: a vision row stamped
	// `__tabOnly` without the relay's offer (lib/source/vision/enqueue.ts when
	// no browser route was found) went unclaimed on v1; the v2 mapping gives it
	// to the tab, and the RPC would hand it over too.
	const tab = { runnerKind: "tab" as RunnerKind, lanes: lanesForRunner("tab") };
	assert.equal(isRunnableHere({ id: JOB, tool: "source_index_vision", args: { __tabOnly: true } }), false);
	assert.equal(isRunnableHere(columnRow("source_index_vision", { __tabOnly: true }, tab)), true);
});

// ─── The server: who is on v2 ───────────────────────────────────────────────

function machine(partial: Partial<RunnerMachine> = {}): RunnerMachine {
	return {
		instanceId: "clore-1",
		provider: "clore",
		imageTag: "browser-editor-sha-abc",
		imageFamily: "browser-editor",
		llmTier: "qwen9b",
		...partial,
	};
}

const NO_DB = {} as SupabaseClient;

function loader(m: RunnerMachine | null) {
	const calls: string[] = [];
	const load = async (_s: SupabaseClient, id: string) => {
		calls.push(id);
		return m;
	};
	return { calls, load };
}

test("flag empty: nobody is on v2 and nothing is read", async () => {
	clearPageMachineCache();
	const l = loader(machine());
	const env = { JOB_CLAIM_V2_FAMILIES: "" };
	assert.equal(await resolvePageClaimer(NO_DB, { worker: false, deviceId: "dev-1" }, { env, loadMachine: l.load }), null);
	assert.equal(await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: l.load }), null);
	assert.deepEqual(l.calls, []);
	// Other families on v2, no page token: still no read.
	const other = { JOB_CLAIM_V2_FAMILIES: "transcribe, vision" };
	assert.equal(await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env: other, loadMachine: l.load }), null);
	assert.equal(await resolvePageClaimer(NO_DB, { worker: false, deviceId: "dev-1" }, { env: other, loadMachine: l.load }), null);
	assert.deepEqual(l.calls, []);
});

test("`tab` puts the user's tabs on v2: every tab lane, the device as the holder", async () => {
	clearPageMachineCache();
	const env = { JOB_CLAIM_V2_FAMILIES: "TAB" };
	const tab = await resolvePageClaimer(NO_DB, { worker: false, deviceId: " dev-1 " }, { env });
	assert.deepEqual(tab, { kind: "tab", instanceId: null, deviceId: "dev-1", lanes: lanesForRunner("tab") });
	assert.equal(pageLeaseOwner(tab as PageClaimer), "dev-1");
	assert.deepEqual(pageClaimV2Reply(tab as PageClaimer), { enabled: true, runnerKind: "tab", lanes: lanesForRunner("tab") });
	// Box pages are not tabs, and an old bundle says neither.
	const l = loader(machine());
	assert.equal(await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: l.load }), null);
	assert.equal(await resolvePageClaimer(NO_DB, { deviceId: "dev-1" }, { env }), null);
	assert.deepEqual(l.calls, []);
});

test("`box_chrome` or `browser-editor` puts a box's pages on v2 by the box's row; a studio or vision page stays on v1", async () => {
	clearPageMachineCache();
	const full = loader(machine());
	const env = { JOB_CLAIM_V2_FAMILIES: "box_chrome" };
	const box = await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1", deviceId: "dev-9" }, { env, loadMachine: full.load });
	assert.deepEqual(box, { kind: "box_chrome", instanceId: "clore-1", deviceId: "dev-9", lanes: lanesForRunner("box_chrome") });
	assert.equal(pageLeaseOwner(box as PageClaimer), "clore-1", "the box holds the lease, as its own loop would");
	assert.equal(await resolvePageClaimer(NO_DB, { worker: false, deviceId: "dev-1" }, { env }), null, "tabs need `tab`");

	clearPageMachineCache();
	const light = loader(machine({ llmTier: "gemma270m" }));
	const family = { JOB_CLAIM_V2_FAMILIES: "browser-editor" };
	const lightBox = await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env: family, loadMachine: light.load });
	assert.equal(lightBox?.kind, "box_chrome_light");
	assert.deepEqual(lightBox?.lanes, ["render", "editor"], "its loop takes Blender, not its page");
	clearPageMachineCache();
	assert.equal(
		await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: light.load }),
		null,
		"`box_chrome` alone leaves the Gemma tier on v1",
	);

	for (const other of [
		machine({ provider: "own_gpu", imageTag: "own-gpu", imageFamily: null, llmTier: null }),
		machine({ provider: "salad", imageTag: "vision-sha-1", imageFamily: "vision", llmTier: null }),
		machine({ imageTag: "ai-image-video-sha-1", imageFamily: "ai-image-video", llmTier: null }),
		null,
	]) {
		clearPageMachineCache();
		const l = loader(other);
		assert.equal(
			await resolvePageClaimer(NO_DB, { worker: true, instanceId: "x-1" }, { env: { JOB_CLAIM_V2_FAMILIES: "box_chrome browser-editor" }, loadMachine: l.load }),
			null,
			JSON.stringify(other),
		);
	}
	assert.equal(await resolvePageClaimer(NO_DB, { worker: true }, { env, loadMachine: full.load }), null, "a worker page names its box");
});

test("a box's row is read once a minute; a failed read is not remembered", async () => {
	clearPageMachineCache();
	const env = { JOB_CLAIM_V2_FAMILIES: "box_chrome" };
	const l = loader(machine());
	await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: l.load, now: T0 });
	await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: l.load, now: T0 + 59_000 });
	assert.deepEqual(l.calls, ["clore-1"]);
	await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: l.load, now: T0 + 61_000 });
	assert.deepEqual(l.calls, ["clore-1", "clore-1"]);

	clearPageMachineCache();
	let calls = 0;
	const failing = async () => {
		calls += 1;
		throw new Error("db down");
	};
	assert.equal(await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: failing, now: T0 }), null);
	await resolvePageClaimer(NO_DB, { worker: true, instanceId: "clore-1" }, { env, loadMachine: failing, now: T0 + 1 });
	assert.equal(calls, 2);
});

// ─── The server: the claim ──────────────────────────────────────────────────

const TAB_CLAIMER: PageClaimer = { kind: "tab", instanceId: null, deviceId: "dev-1", lanes: lanesForRunner("tab") };
const BOX_CLAIMER: PageClaimer = { kind: "box_chrome", instanceId: "clore-1", deviceId: "dev-9", lanes: lanesForRunner("box_chrome") };

test("the RPC's parameters: this row only, as a page, for this user, no grace and no adoption", () => {
	assert.deepEqual(pageClaimParams(TAB_CLAIMER, USER, JOB), {
		p_runner_kind: "tab",
		p_instance_id: null,
		p_lanes: lanesForRunner("tab"),
		p_limit: 1,
		p_user_id: USER,
		p_grace: null,
		p_adopt: false,
		p_page: true,
		p_skip_user_ids: null,
		p_exclude_ids: null,
		p_job_ids: [JOB],
		p_peek: false,
		p_claimed_by: "dev-1",
	});
	const box = pageClaimParams(BOX_CLAIMER, USER, JOB);
	assert.equal(box.p_runner_kind, "box_chrome");
	assert.equal(box.p_instance_id, "clore-1", "the box's pin and holder");
	assert.equal(box.p_claimed_by, "dev-9", "claimed_by stays the page's device, as v1 wrote it");
	assert.equal(box.p_user_id, USER);
	assert.equal(box.p_page, true);
	// Every parameter the RPC takes, by name, and no other (claim_mcp_jobs_v2 in supabase/schema.sql).
	const signature = schemaFunction("claim_mcp_jobs_v2").split("\n")[0];
	const parameters = [...signature.slice(0, signature.indexOf(") RETURNS TABLE(")).matchAll(/"(p_\w+)" /g)].map((m) => m[1]);
	assert.deepEqual(parameters, Object.keys(box));
});

function rpcRow(partial: Partial<ClaimRpcRow> = {}): ClaimRpcRow {
	return {
		job_id: JOB,
		user_id: USER,
		tool: "template_render_video",
		args: { templateId: "t1" },
		lane: "render",
		priority: 30,
		prev_status: "pending",
		created_at: "2026-11-08T11:59:00.000Z",
		updated_at: "2026-11-08T12:00:00.000Z",
		queue_position: null,
		adopted: false,
		adopted_from: null,
		lease_epoch: 1,
		lease_until: "2026-11-08T12:02:00.000Z",
		progress: { phase: "claimed", message: "Starting", progress: 5 },
		result: null,
		...partial,
	};
}

function fakeRpc(reply: { data: unknown; error: { message: string } | null }) {
	const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
	const rpc: PageRpc = async (fn, params) => {
		calls.push({ fn, params });
		return reply;
	};
	return { calls, rpc };
}

test("a claim returns the row and a lease of the lane's length; nothing, another user's row or an error claims nothing", async () => {
	const ok = fakeRpc({ data: [rpcRow()], error: null });
	const out = await claimPageJob(ok.rpc, TAB_CLAIMER, USER, JOB);
	assert.equal(out.error, null);
	assert.equal(out.row?.job_id, JOB);
	assert.equal(ok.calls[0]?.fn, "claim_mcp_jobs_v2");
	assert.deepEqual(ok.calls[0]?.params, pageClaimParams(TAB_CLAIMER, USER, JOB));
	assert.deepEqual(pageLeaseFor(rpcRow(), "dev-1"), {
		owner: "dev-1",
		epoch: 1,
		ms: 120_000,
		until: "2026-11-08T12:02:00.000Z",
		renewMs: 60_000,
	});
	assert.equal(pageLeaseFor(rpcRow({ lane: "transcribe" }), "dev-1").ms, 180_000);
	assert.equal(pageLeaseFor(rpcRow({ lane: null }), "dev-1").ms, 120_000);

	assert.deepEqual(await claimPageJob(fakeRpc({ data: [], error: null }).rpc, TAB_CLAIMER, USER, JOB), { row: null, error: null });
	// The RPC's user rule gives way to a pin on the box's own instance: a row of
	// another user is put back at once (the route never asks for one).
	const stray = fakeRpc({ data: [rpcRow({ user_id: "someone-else", lease_epoch: 4 })], error: null });
	assert.deepEqual(await claimPageJob(stray.rpc, BOX_CLAIMER, USER, JOB), { row: null, error: null });
	assert.deepEqual(stray.calls[1], { fn: "release_mcp_job", params: { p_job_id: JOB, p_owner: "clore-1", p_epoch: 4 } });
	assert.deepEqual(await claimPageJob(fakeRpc({ data: null, error: { message: "no function" } }).rpc, TAB_CLAIMER, USER, JOB), {
		row: null,
		error: "no function",
	});
});

// ─── The server: the list ───────────────────────────────────────────────────

function item(id: string, tool: string, status: string, args: Record<string, unknown> = {}, created = "2026-11-08T11:00:00.000Z"): JobQueueItem {
	return jobQueueItemFromRow({ id, tool, status, args, queue_position: null, created_at: created });
}

test("the v2 list: no one-render-per-user rule; prerequisites, not_before and wait_on_job_id hold rows back", () => {
	const render = (id: string, status: string, created: string) => item(id, "template_render_video", status, { templateId: id }, created);
	const items = [
		render("r1", "running", "2026-11-08T11:00:00.000Z"),
		render("r2", "pending", "2026-11-08T11:01:00.000Z"),
		item("t1", "source_transcribe", "running", { fileId: "f1" }),
		item("c1", "clip_generate_ideas", "pending", { fileId: "f1" }, "2026-11-08T11:02:00.000Z"),
		item("c2", "clip_generate_ideas", "pending", { fileId: "f2" }, "2026-11-08T11:02:30.000Z"),
		item("n1", "editor_add_text", "pending", {}, "2026-11-08T11:03:00.000Z"),
		item("n2", "editor_add_text", "pending", {}, "2026-11-08T11:04:00.000Z"),
		item("w1", "editor_add_text", "pending", {}, "2026-11-08T11:05:00.000Z"),
		item("w2", "editor_add_text", "pending", {}, "2026-11-08T11:06:00.000Z"),
	];
	const columns = new Map<string, PageJobColumns>([
		["n1", { lane: "editor", runnerKinds: ["tab"], notBefore: new Date(T0 + 30_000).toISOString(), waitOnJobId: null }],
		["n2", { lane: "editor", runnerKinds: ["tab"], notBefore: new Date(T0 - 1).toISOString(), waitOnJobId: null }],
		["w1", { lane: "editor", runnerKinds: ["tab"], notBefore: null, waitOnJobId: "r1" }],
		["w2", { lane: "editor", runnerKinds: ["tab"], notBefore: null, waitOnJobId: "gone" }],
	]);
	const ids = pageClaimable(items, columns, T0).map((j) => j.id);
	assert.ok(ids.includes("r2"), "a second render is listed: v2 has no one-render rule");
	assert.ok(!ids.includes("c1"), "clip ideas wait for their file's transcript");
	assert.ok(ids.includes("c2"), "another file's clip ideas do not");
	assert.ok(!ids.includes("n1"), "not_before in the future");
	assert.ok(ids.includes("n2"));
	assert.ok(!ids.includes("w1"), "waits on a live job");
	assert.ok(ids.includes("w2"), "the job it waited on is not live");
	assert.ok(!ids.includes("r1") && !ids.includes("t1"), "only pending rows");
});

/** A PostgREST builder that answers every chain with `reply` and records the calls. */
function fakeSupabase(reply: { data: unknown; error: { message: string } | null }) {
	const calls: Array<[string, ...unknown[]]> = [];
	const chain: Record<string, unknown> = {};
	for (const op of ["select", "eq", "in", "is", "limit", "update"]) {
		chain[op] = (...args: unknown[]) => {
			calls.push([op, ...args]);
			return chain;
		};
	}
	chain.maybeSingle = () => {
		calls.push(["maybeSingle"]);
		return Promise.resolve(reply);
	};
	chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(reply).then(res, rej);
	const client = {
		from: (table: string) => {
			calls.push(["from", table]);
			return chain;
		},
	};
	return { calls, client: client as unknown as SupabaseClient };
}

test("the v2 list reads the user's live rows with their lane columns", async () => {
	const db = fakeSupabase({
		data: [
			{ id: "a", tool: "editor_add_text", status: "pending", args: {}, queue_position: null, created_at: "2026-11-08T11:00:00Z", lane: "editor", runner_kinds: ["box_chrome", "tab"], not_before: null, wait_on_job_id: null },
			{ id: "b", tool: "editor_add_text", status: "pending", args: null, queue_position: null, created_at: "2026-11-08T11:01:00Z" },
		],
		error: null,
	});
	const { items, columns } = await loadPageJobQueue(db.client, USER, "");
	assert.deepEqual(items.map((i) => i.id), ["a", "b"]);
	assert.deepEqual(columns.get("a"), { lane: "editor", runnerKinds: ["box_chrome", "tab"], notBefore: null, waitOnJobId: null });
	assert.deepEqual(columns.get("b"), { lane: null, runnerKinds: null, notBefore: null, waitOnJobId: null }, "a row the trigger never filled");
	assert.deepEqual(db.calls[0], ["from", "mcp_jobs"]);
	assert.match(String(db.calls[1]?.[1]), /lane, runner_kinds, not_before, wait_on_job_id/);
	assert.deepEqual(db.calls[2], ["eq", "user_id", USER]);
	assert.deepEqual(db.calls[3], ["in", "status", ["pending", "running", "paused"]]);
	await assert.rejects(loadPageJobQueue(fakeSupabase({ data: null, error: { message: "boom" } }).client, USER, ""), /boom/);
});

// ─── The server: renew ──────────────────────────────────────────────────────

test("renew: the state comes back, a cancel says cancelled, and the row is read under the user first", async () => {
	const db = fakeSupabase({ data: { id: JOB, lease_owner: "dev-1" }, error: null });
	const ok = fakeRpc({ data: [{ state: "ok", lease_until: "2026-11-08T12:03:00Z" }], error: null });
	const out = await renewPageLease(db.client, ok.rpc, { jobId: JOB, userId: USER, lease: { owner: "dev-1", epoch: 2 } });
	assert.deepEqual(out, { status: 200, body: { ok: true, state: "ok", leaseUntil: "2026-11-08T12:03:00Z", cancelled: false } });
	assert.deepEqual(ok.calls, [{ fn: "renew_mcp_job_lease", params: { p_job_id: JOB, p_owner: "dev-1", p_epoch: 2 } }]);
	assert.ok(db.calls.some((c) => c[0] === "eq" && c[1] === "user_id" && c[2] === USER), "scoped to the user");

	const cancelled = await renewPageLease(db.client, fakeRpc({ data: [{ state: "cancelled", lease_until: null }], error: null }).rpc, {
		jobId: JOB,
		userId: USER,
		lease: { owner: "dev-1", epoch: 2 },
	});
	assert.deepEqual(cancelled.body, { ok: true, state: "cancelled", leaseUntil: null, cancelled: true });
	const lost = await renewPageLease(db.client, fakeRpc({ data: [{ state: "lost", lease_until: null }], error: null }).rpc, {
		jobId: JOB,
		userId: USER,
		lease: { owner: "dev-1", epoch: 1 },
	});
	assert.equal((lost.body as { state: string }).state, "lost");
	assert.equal(renewVerdict(lost.body), "lost");
	assert.equal(renewVerdict(cancelled.body), "cancelled");
});

test("renew without an owner takes the row's holder; a row nobody holds, another user's or a gone row is not renewed", async () => {
	const held = fakeSupabase({ data: { id: JOB, lease_owner: "clore-1" }, error: null });
	const rpc = fakeRpc({ data: [{ state: "ok", lease_until: "2026-11-08T12:02:00Z" }], error: null });
	await renewPageLease(held.client, rpc.rpc, { jobId: JOB, userId: USER, lease: { owner: null, epoch: 5 } });
	assert.equal(rpc.calls[0]?.params.p_owner, "clore-1");

	const unheld = fakeRpc({ data: [], error: null });
	const none = await renewPageLease(fakeSupabase({ data: { id: JOB, lease_owner: null }, error: null }).client, unheld.rpc, {
		jobId: JOB,
		userId: USER,
		lease: { owner: null, epoch: 0 },
	});
	assert.equal((none.body as { state: string }).state, "lost");
	assert.equal(unheld.calls.length, 0, "a v1-claimed row is never renewed");

	const missing = fakeRpc({ data: [], error: null });
	const gone = await renewPageLease(fakeSupabase({ data: null, error: null }).client, missing.rpc, {
		jobId: JOB,
		userId: USER,
		lease: { owner: "dev-1", epoch: 1 },
	});
	assert.deepEqual(gone.body, { ok: true, state: "missing", leaseUntil: null, cancelled: false });
	assert.equal(missing.calls.length, 0);

	const readFail = await renewPageLease(fakeSupabase({ data: null, error: { message: "read failed" } }).client, missing.rpc, {
		jobId: JOB,
		userId: USER,
		lease: { owner: "dev-1", epoch: 1 },
	});
	assert.equal(readFail.status, 500);
	const rpcFail = await renewPageLease(held.client, fakeRpc({ data: null, error: { message: "no function" } }).rpc, {
		jobId: JOB,
		userId: USER,
		lease: { owner: "dev-1", epoch: 1 },
	});
	assert.deepEqual(rpcFail, { status: 500, body: { error: "no function" } });
});

test("lease references and renew states parse strictly", () => {
	assert.deepEqual(parseLeaseRef({ epoch: 3 }), { owner: null, epoch: 3 });
	assert.deepEqual(parseLeaseRef({ epoch: 3, owner: " dev-1 " }), { owner: "dev-1", epoch: 3 });
	assert.equal(parseLeaseRef({ epoch: "3" }), null);
	assert.equal(parseLeaseRef({ epoch: 1.5 }), null);
	assert.equal(parseLeaseRef(null), null);
	assert.equal(parseLeaseRef([1]), null);
	assert.equal(parseRenewState("cancelled"), "cancelled");
	assert.equal(parseRenewState("bogus"), null);
	assert.equal(isJobUuid(JOB), true);
	assert.equal(isJobUuid("job-1"), false);
});

// ─── The heartbeat worker ───────────────────────────────────────────────────

type WorkerHarness = {
	send: (data: unknown) => void;
	posted: unknown[];
	fetches: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;
	timers: Map<number, { fn: () => void; ms: number }>;
	reply: (fn: (url: string, body: Record<string, unknown> | null) => unknown) => void;
	fire: (ms: number) => void;
};

/** The worker script in a sandbox with fake fetch, timers and postMessage. */
function loadWorker(): WorkerHarness {
	const posted: unknown[] = [];
	const fetches: WorkerHarness["fetches"] = [];
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let next = 1;
	let listener: ((event: { data: unknown }) => void) | null = null;
	let answer: (url: string, body: Record<string, unknown> | null) => unknown = () => ({ ok: true });
	const sandbox = {
		// The sandbox has its own Object.prototype: compare plain copies.
		postMessage: (m: unknown) => posted.push(JSON.parse(JSON.stringify(m))),
		addEventListener: (type: string, fn: (event: { data: unknown }) => void) => {
			if (type === "message") listener = fn;
		},
		setInterval: (fn: () => void, ms: number) => {
			const id = next++;
			timers.set(id, { fn, ms });
			return id;
		},
		clearInterval: (id: number) => {
			timers.delete(id);
		},
		fetch: (url: string, init?: { method?: string; body?: string }) => {
			const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
			fetches.push({ url, method: init?.method ?? "GET", body });
			const value = answer(url, body);
			return Promise.resolve({ ok: true, json: () => Promise.resolve(value) });
		},
	};
	vm.createContext(sandbox);
	vm.runInContext(read("public/mcp/job-heartbeat-worker.js"), sandbox);
	return {
		send: (data) => listener?.({ data }),
		posted,
		fetches,
		timers,
		reply: (fn) => {
			answer = fn;
		},
		fire: (ms) => {
			for (const t of [...timers.values()]) if (t.ms === ms) t.fn();
		},
	};
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const intervals = (w: WorkerHarness) => [...w.timers.values()].map((t) => t.ms).sort((a, b) => a - b);

test("worker, a page from before leases: the same beat and the same 5 s row GET, no renew", async () => {
	const w = loadWorker();
	w.send({ event: "start", jobId: JOB, interval: 12_000, watchInterval: 5_000, progress: { phase: "transcribing", message: "Transcribing…", progress: 20 } });
	assert.deepEqual(intervals(w), [5_000, 12_000]);
	assert.equal(w.fetches.length, 1, "the first beat goes at once");
	assert.deepEqual(Object.keys(w.fetches[0]?.body ?? {}).sort(), ["jobId", "progress"], "no lease on an old page's beat");
	assert.deepEqual(w.posted, [], "an old page hears nothing new");
	w.reply((url) => (url.endsWith(JOB) ? { status: "error", error: "Cancelled by caller" } : { ok: true }));
	w.fire(5_000);
	assert.equal(w.fetches[1]?.url, `/api/mcp/jobs/${JOB}`);
	assert.equal(w.fetches[1]?.method, "GET");
	await settle();
	assert.deepEqual(w.posted, [{ event: "cancelled", jobId: JOB }]);
	assert.equal(w.timers.size, 0, "a cancel stops every timer");
});

test("worker with a lease: says it renews, renews once a minute instead of the row GET, carries the lease on the beat", async () => {
	const w = loadWorker();
	w.send({
		event: "start",
		jobId: JOB,
		interval: 12_000,
		watchInterval: 5_000,
		progress: { phase: "transcribing", message: "Transcribing…", progress: 20 },
		renew: { owner: "dev-1", epoch: 3, interval: 60_000 },
	});
	assert.deepEqual(w.posted, [{ event: "renewing", jobId: JOB }]);
	assert.deepEqual(intervals(w), [12_000, 60_000], "no 5 s GET");
	assert.deepEqual(w.fetches[0]?.body?.lease, { owner: "dev-1", epoch: 3 }, "the beat lands only while the page holds the row");
	w.reply(() => ({ ok: true, state: "ok", leaseUntil: "2026-11-08T12:02:00Z", cancelled: false }));
	w.fire(60_000);
	assert.deepEqual(w.fetches[1], { url: "/api/mcp/jobs", method: "PATCH", body: { jobId: JOB, renew: { owner: "dev-1", epoch: 3 } } });
	await settle();
	assert.equal(w.posted.length, 1, "an ok renew changes nothing");
	assert.equal(w.fetches.filter((f) => f.method === "GET").length, 0);
});

test("worker with a lease: a cancelled renew aborts the job, a lost one says lost, a paused one keeps going", async () => {
	const cancelled = loadWorker();
	cancelled.send({ event: "start", jobId: JOB, interval: 0, watchInterval: 5_000, progress: {}, renew: { owner: "dev-1", epoch: 1, interval: 60_000 } });
	assert.deepEqual(intervals(cancelled), [60_000], "a cancel-only watch: the renew alone");
	assert.equal(cancelled.fetches.length, 0, "no beat without an interval");
	cancelled.reply(() => ({ ok: true, state: "cancelled", leaseUntil: null, cancelled: true }));
	cancelled.fire(60_000);
	await settle();
	assert.deepEqual(cancelled.posted.at(-1), { event: "cancelled", jobId: JOB });
	assert.equal(cancelled.timers.size, 0);

	for (const state of ["lost", "done", "error", "missing"]) {
		const lost = loadWorker();
		lost.send({ event: "start", jobId: JOB, interval: 0, watchInterval: 5_000, progress: {}, renew: { owner: "clore-1", epoch: 2, interval: 60_000 } });
		lost.reply(() => ({ ok: true, state, leaseUntil: null, cancelled: false }));
		lost.fire(60_000);
		await settle();
		assert.deepEqual(lost.posted.at(-1), { event: "lost", jobId: JOB, state }, state);
		assert.equal(lost.timers.size, 0, state);
	}

	const paused = loadWorker();
	paused.send({ event: "start", jobId: JOB, interval: 0, watchInterval: 5_000, progress: {}, renew: { owner: "dev-1", epoch: 1, interval: 60_000 } });
	paused.reply(() => ({ ok: true, state: "paused", leaseUntil: null, cancelled: false }));
	paused.fire(60_000);
	await settle();
	assert.deepEqual(paused.posted, [{ event: "renewing", jobId: JOB }]);
	assert.equal(paused.timers.size, 1);
});

test("worker: a malformed lease is no lease (the old watch), a short interval is held to 15 s, stop clears the renew", () => {
	const bad = loadWorker();
	bad.send({ event: "start", jobId: JOB, interval: 0, watchInterval: 5_000, progress: {}, renew: { epoch: 1 } });
	assert.deepEqual(intervals(bad), [5_000]);
	assert.deepEqual(bad.posted, []);

	const quick = loadWorker();
	quick.send({ event: "start", jobId: JOB, interval: 0, watchInterval: 5_000, progress: {}, renew: { owner: "dev-1", epoch: 1, interval: 1_000 } });
	assert.deepEqual(intervals(quick), [15_000]);
	quick.send({ event: "stop" });
	assert.equal(quick.timers.size, 0);
});

// ─── The wiring ─────────────────────────────────────────────────────────────

test("the route: v1 untouched without the flag, the RPC claim with the realm checks first, renew, and the write fence", () => {
	const route = read("app/api/mcp/jobs/route.ts");
	// GET: the page says who it is; anyone not on v2 gets today's list.
	assert.match(route, /const page = await resolvePageClaimer\(supabase, pageIdentityFromSearch\(request\.nextUrl\.searchParams\)\);/);
	assert.match(route, /const items = forThisPage\(\(await loadLiveJobQueue\(supabase, userId, onMachine\)\)\.items\);\s*claimable = pendingClaimable\(items, items\);/);
	assert.match(route, /claimable = pageClaimable\(forThisPage\(queue\.items\), queue\.columns, Date\.now\(\)\);/);
	assert.match(route, /return Response\.json\(\{ jobs, claimV2: pageClaimV2Reply\(page\) \}\);/);
	// POST: only a relay that sends claimV2, and only after every realm check.
	assert.match(route, /body\.claimV2 === true && isJobUuid\(body\.jobId\)/);
	const post = route.slice(route.indexOf("export async function POST"), route.indexOf("export async function PATCH"));
	const checks = ['reason: "pinned"', 'reason: "session"', 'reason: "worker-only"', 'reason: "instance"'];
	const rpcAt = post.indexOf("claimPageJob(pageRpcFor(supabase), pageClaimer, userId, body.jobId)");
	assert.ok(rpcAt > 0);
	for (const check of checks) assert.ok(post.indexOf(check) > 0 && post.indexOf(check) < rpcAt, check);
	assert.match(post, /typeof laneOf === "string" && laneOf/, "a row the trigger never filled is claimed as v1");
	assert.match(post, /claiming as v1/, "an RPC error falls back to the v1 claim");
	assert.match(post, /\.eq\("status", "pending"\)\s*\.select\("id, tool, args"\)/);
	assert.match(post, /lease \? \{ claimed: true, job: data, lease \} : \{ claimed: true, job: data \}/);
	// Presence and the session holder go to the host's waitUntil: on Workers a bare `void` was cut off with the reply.
	assert.match(post, /waitUntil\(touchClaimPresence\(supabase, userId, body\.deviceId\.trim\(\)\)\);/);
	assert.match(post, /waitUntil\(touchEditorSession\(\{/);
	// PATCH: renew on its own, and the fence on a holder's write.
	assert.match(route, /if \(body\.renew !== undefined\) \{/);
	assert.match(route, /renewPageLease\(supabase, pageRpcFor\(supabase\), \{ jobId: body\.jobId, userId, lease: ref \}\)/);
	assert.match(route, /if \(fence\?\.owner\) write = write\.eq\("lease_owner", fence\.owner\)\.eq\("lease_epoch", fence\.epoch\);/);
	assert.match(route, /if \(fence\?\.owner\) update\.lease_until = null;/);
});

test("the relay: claims with claimV2, keeps the lease, renews in the Worker, stops quietly when the lease is lost", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /claimV2: true,\s*\}\),/);
	assert.match(client, /lease = claimed \? parseJobLease\(data\.lease\) : null;/);
	assert.match(client, /heldLeases\.set\(job\.id, \{/);
	assert.match(client, /heartbeat\.stop\(\);\s*heldLeases\.delete\(job\.id\);/);
	assert.match(client, /flushProgress\(\);\s*if \(leaseLost\) return;\s*if \(jobSignal\.aborted/);
	assert.match(client, /\.\.\.\(held \? \{ renew: \{ \.\.\.leaseRef\(held\.lease\), interval: leaseRenewIntervalMs\(held\.lease\) \} \} : \{\}\),/);
	assert.match(client, /else if \(event\.data\?\.event === "lost"\) held\?\.onLost\(\);/);
	assert.match(
		client,
		/worker === null && !held && \(heartbeat \|\| watch\)\s*\? setInterval/,
		"the 5 s GET only without a lease, and only for a job with a heartbeat or a cancel watch",
	);
	assert.match(client, /body: JSON\.stringify\(\{ jobId, \.\.\.withLeaseFence\(body, heldLeases\.get\(jobId\)\?\.lease\) \}\),/);
	assert.match(client, /const jobs = await fetchPendingJobs\(\);/);
	assert.match(client, /relayJobsUrl\(\{ worker: isSaladWorker\(\), instanceId: workerInstanceId\(\) \}\)/);
	// The lease module stays free of imports: it runs in the bundle as is.
	assert.doesNotMatch(read("packages/actioneditor-editor/services/mcp-relay-lease.ts"), /^import /m);
});
