/**
 * Idle machines that send nothing for a while (lib/fleet/quiet.ts, lib/fleet/quiet-wake.ts):
 *
 *   - when a machine that asks for work is told to be quiet, and for how long;
 *   - that it counts as up meanwhile, and as gone when it dies with a job;
 *   - which machines a job calls: the ones that may take it, once, and nobody else's;
 *   - that a machine from before this, and a database from before it, notice nothing.
 *
 *   pnpm exec tsx --test test/quiet-machines.test.ts
 *
 * The routes, the claim, the offers and the upkeep pass run as they are, over tables in memory. The
 * machines and Hugging Face are played.
 */
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { seal } from "../lib/credentials/seal";
import { callForNewJobs, insertJob, kindsToOffer, LOOK, machinesToOffer, offerJobNow, offerTo } from "../lib/fleet/job-offer";
import { sweepOwnCloudHolds } from "../lib/fleet/own-cloud";
import { holdArgs, OWN_CLOUD_REDIRECT, ownCloudMachineUp } from "../lib/fleet/own-cloud-hosts";
import { CHROME_FEATURES, COMFY_FEATURES, LLM_FEATURES, SIDECAR_FEATURES } from "../lib/fleet/features";
import { OWN_GPU_IMAGE_TAG } from "../lib/fleet/own-gpu";
import { OWN_MACHINE_TOOLS } from "../lib/fleet/own-machine-index";
import { OWN_MACHINE_STUDIO_GEN_TOOLS } from "../lib/fleet/own-machine-studio";
import { lastHeardAt, QUIET_LEAST_MS, QUIET_MS, QUIET_UNREACHED_MS, quietMsFor, reachedSinceStart, waitsFor } from "../lib/fleet/quiet";
import { wakeQuietMachines } from "../lib/fleet/quiet-wake";
import {
	BROWSER_EDITOR_LLM_TOOLS,
	BROWSER_EDITOR_NAMED_EDIT_TOOLS,
	BROWSER_EDITOR_SESSION_TOOLS,
	COMFY_PENDING_TOOLS,
	editorScanKeepsRow,
	VISION_PENDING_TOOLS,
} from "../lib/fleet/pending-scan";
import { asMachine, loadMachines } from "../lib/fleet/registry";
import { SALAD_TRANSCRIBE_TOOLS } from "../lib/fleet/transcribe-replica";
import type { MachineView } from "../lib/fleet/types";
import { runUpkeep, runUpkeepSoon } from "../lib/fleet/upkeep";
import { workflowMachineArgs, workflowMachineId, workflowPoolId } from "../lib/fleet/workflow-stamp";
import { WORKER_USER_AGENT } from "../lib/mcp/editor-session";
import { sweepStalledJobs } from "../lib/mcp/job-staleness";
import { forgetOwnKeyGate } from "../lib/llm/own-keys/job-gate";
import { clearEntitlementsCache } from "../lib/plan/entitlements-read";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { getServiceSupabase } from "../lib/supabase/service";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { callRoute, TEST_SUPABASE_URL } from "./helpers/route-call";
import { sealedConnection } from "./helpers/workflow-db";

Object.assign(process.env, {
	PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL,
	SUPABASE_SERVICE_ROLE_KEY: "service-role",
	GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests",
	GHL_SHARED_SECRET: "session-secret-for-tests",
	WORKER_TOKEN_SECRET: "worker-secret-for-tests",
	WORKER_APP_BASE_URL: "https://app.test",
	// Which plan covers a job is not asked here (lib/fleet/entitlement-gate.ts: logged, never refused).
	ENTITLEMENTS_ENFORCE: "0",
	JOB_CLAIM_V2_FAMILIES: "",
});
for (const name of ["SALAD_CONTROL_TOKEN", "SALAD_WORKER_CONTROL_URL"]) delete process.env[name];

const ANA = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";

/** Ana's own Space, and the one an agency's HighLevel workflows run on. */
const SPACE = `hfspace-${ANA}`;
const FLOW_SPACE = workflowMachineId("company", "co1");
const SPACES: Record<string, string> = { "ana-worker.hf.space": SPACE, "agency-worker.hf.space": FLOW_SPACE };

type Row = Record<string, unknown>;
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const ahead = (seconds: number) => ago(-seconds);

// ─── The site and the machines ───────────────────────────────────────────────

let db: FakeTables = fakeTables({});
/** What was asked of the database, as "PATCH worker_instances". */
let asked: string[] = [];
/** The machines called: which one, with what. */
let called: Array<{ url: string; machine: string; headers: Headers; redirect: string; body: Row }> = [];
/** What is at an address instead of a machine that answers. */
let there: Record<string, (request: Request) => Response | Promise<Response>> = {};
/** A database from before the two columns: it refuses to read or write them. */
let before = false;
/** Requests to the database that fail: how, which table, what is written and what is asked for. */
let broken: ((method: string, table: string, body: Row | null, query: string) => boolean) | null = null;
/** The waiting jobs that the machines' own looks brought. */
let brought = new Set<string>();
/** What was asked of Hugging Face. */
let hubAsked: string[] = [];
let busy = 0;
let lastRequest = 0;

const NEW_COLUMNS = /quiet_until|reached_at/;

async function database(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const table = url.pathname.replace("/rest/v1/", "");
	const text = request.method === "GET" ? "" : await request.clone().text();
	const query = decodeURIComponent(url.search);
	asked.push(`${request.method} ${table}`);
	// The claim's look at the jobs this machine may take at this moment (lib/fleet/claim-v2.ts).
	if (table === "rpc/claim_mcp_jobs_v2") return Response.json([]);
	if (broken?.(request.method, table, text ? JSON.parse(text) : null, query)) return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });
	if (before && table === "worker_instances" && NEW_COLUMNS.test(query + text)) {
		return Response.json({ code: "42703", message: "column worker_instances.quiet_until does not exist" }, { status: 400 });
	}
	// The settings are read without the rows that hold font files, by a filter fake-rest.ts does not know.
	if (table === "site_settings" && request.method === "GET") url.searchParams.delete("key");
	if (table !== "mcp_jobs" || request.method !== "GET" || url.searchParams.get("status") !== "eq.pending") return fakeRest(db, new Request(url, request));
	// The one filter fake-rest.ts does not know: the tools an editor leaves to ComfyUI.
	const left = url.searchParams.getAll("tool").find((filter) => filter.startsWith("not.in.("));
	if (left) url.searchParams.delete("tool", left);
	const others = left?.slice("not.in.(".length, -1).split(",") ?? [];
	const rows = ((await (await fakeRest(db, new Request(url, request))).json()) as Row[]).filter((row) => !others.includes(String(row.tool)));
	for (const row of rows) brought.add(String(row.id));
	return Response.json(rows);
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	busy++;
	lastRequest = Date.now();
	try {
		if (url.origin === TEST_SUPABASE_URL) return await database(request);
		if (url.host === "huggingface.co") return await (there[url.host] ?? hub)(request);
		const id = SPACES[url.host] ?? url.host.replace(/\.test$/, "");
		called.push({ url: url.href, machine: id, headers: request.headers, redirect: request.redirect, body: JSON.parse((await request.text()) || "null") });
		return await (there[url.host] ?? (() => Response.json({ received: true, instanceId: id })))(request);
	} finally {
		busy--;
		lastRequest = Date.now();
	}
}) as typeof fetch;

// An address a person gave is looked up first, past the fetch above (lib/util/url-bytes.ts publicFetch).
Object.assign(dns, {
	lookup: async (name: string) => {
		throw new Error(`${name} is not looked up in this test`);
	},
});
syncBuiltinESMExports();

/** Until nothing is under way any more: what goes on after a reply too. */
async function settled(): Promise<void> {
	do {
		// What follows a reply begins with this import, and imports are answered in turn, late on a busy computer.
		await import("@/src/web/http");
		await new Promise((done) => setTimeout(done, 10));
	} while (busy > 0 || Date.now() - lastRequest < 40);
}

/** Hugging Face: the private Spaces of whoever's sign-in it is, all asleep. */
function hub(request: Request): Response {
	const url = new URL(request.url);
	const token = request.headers.get("authorization")?.replace("Bearer hf_", "");
	hubAsked.push(`${request.method} ${url.pathname}`);
	if (url.pathname === "/api/whoami-v2") return Response.json({ name: token });
	if (url.pathname === "/api/spaces") return Response.json([{ id: `${token}/worker` }]);
	if (url.pathname.endsWith("/jwt")) return Response.json({ token: `pass-for-${token}` });
	return Response.json({ stage: "SLEEPING" });
}

setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
// One test looks a second later, as the site does.
const lookAfterMs = LOOK.afterMs;
LOOK.afterMs = 0;
// The upkeep pass that a machine's ask starts is run by the tests that need one, not beside them: a pass that never
// ends holds the next one back for a minute.
{
	const answering = globalThis.fetch;
	globalThis.fetch = () => new Promise(() => {});
	runUpkeepSoon();
	await settled();
	globalThis.fetch = answering;
}

/** A machine that writes transcripts, up and idle for an hour. */
const machine = (id: string, over: Row = {}): Row => ({
	instance_id: id,
	provider: "clore",
	status: "ready",
	enabled: true,
	control_url: `https://${id}.test`,
	control_token: `key-${id}`,
	max_contexts: 1,
	contexts: 0,
	bg_confirmed: false,
	gpu_mode: "idle",
	livestream_mode: "off",
	image_tag: "transcribe-sha-1",
	image_family: "transcribe",
	llm_tier: null,
	dedicated_user_id: null,
	notes: null,
	price_usd_per_hour: 0.2,
	last_seen_at: ago(5),
	quiet_until: null,
	reached_at: ago(1800),
	...over,
});
/** It was told to be quiet two minutes ago. */
const quiet = (id: string, over: Row = {}) => machine(id, { last_seen_at: ago(120), quiet_until: ahead(180), ...over });
const EDITOR = { image_tag: "browser-editor-sha-1", image_family: "browser-editor", llm_tier: "qwen9b" };
const VISION = { image_tag: "vision-sha-1", image_family: "vision" };

/** Bob's own machines: a pod with a graphics card, and a free Space. */
const OWN_POD = { ...EDITOR, provider: "runpod", dedicated_user_id: BOB };
const OWN_SPACE = { ...EDITOR, provider: "hf_space", dedicated_user_id: BOB, llm_tier: "gemma270m" };

/** An agency's own machines for its HighLevel workflows, and the arguments of a job for them. */
const POOL = workflowPoolId("clore", "editor", "company", "co1");
const STAMPED = workflowMachineArgs(POOL, BOB) as Row;

/** Ana's own Hugging Face Space: its address is on her connection, not on its row. */
const space = (over: Row = {}) => quiet(SPACE, { provider: "hf_space", dedicated_user_id: ANA, control_url: null, image_tag: "browser-editor-light", image_family: "browser-editor", llm_tier: "gemma270m", ...over });
const spaceOf = (userId: string): Record<string, Row[]> => ({
	own_cloud_connections: [{ user_id: userId, host: "hf_space", instance_id: SPACE, wake_url: "https://ana-worker.hf.space", enabled: true, last_wake_at: null }],
	compute_connections: [
		{ user_id: userId, provider: "huggingface", method: "key", status: "ok", fields: {}, expires_at: null, ciphertext: seal("compute-connections", `${userId}:huggingface`, JSON.stringify({ token: "hf_ana" })) },
	],
});

/** Ana lent it to Bob, and he chose it. */
const LENT = { user_key_shares: [{ owner_id: ANA, user_id: BOB, provider: "huggingface", in_use: true, share_space: true }] };

/** Support asked clore-1 to download something. */
const download: Record<string, Row[]> = { machine_capabilities: [{ instance_id: "clore-1", feature: "prefetch_wanted", status: "unknown", detail: { bundles: ["trellis"] } }] };

/** What a machine found out about itself. */
const can = (id: string, ...features: string[]): Record<string, Row[]> => ({ machine_capabilities: features.map((feature) => ({ instance_id: id, feature, status: "pass", detail: {} })) });

let made = 0;
/** A transcription of Bob's that has waited a minute: no tab's turn any more. */
const job = (over: Row = {}): Row => ({
	id: `job-${++made}`,
	user_id: BOB,
	tool: "source_transcribe",
	args: {},
	status: "pending",
	created_at: ago(60),
	updated_at: ago(60),
	queue_position: null,
	attempts: 0,
	instance_id: null,
	error: null,
	result: null,
	progress: null,
	started_at: null,
	claimed_by: null,
	...over,
});

function site(machines: Row[], more: Record<string, Row[]> = {}): void {
	db = fakeTables({ worker_instances: machines, mcp_jobs: [], scheduled_tool_calls: [], machine_capabilities: [], ...more });
	if (before) for (const m of db.tables.worker_instances) for (const column of ["quiet_until", "reached_at"]) delete m[column];
	asked = [];
	called = [];
	hubAsked = [];
	brought = new Set();
	there = {};
	broken = null;
}

const rowOf = (id: string) => db.tables.worker_instances.find((m) => m.instance_id === id) as Row;
/** To the nearest five: a busy computer takes its time. */
const toFive = (seconds: number) => Math.round(seconds / 5) * 5 + 0;
/** How many seconds from now. */
const seconds = (iso: unknown) => toFive((Date.parse(String(iso)) - Date.now()) / 1000);
const callsTo = () => called.map((c) => c.machine);

type Answer = { text: string; body: Row & { quietMs?: number } };

/** What a machine is answered when it asks for work, idle for an hour unless told otherwise. */
async function ask(id: string, query: Record<string, string> = { quiet: "1", up: "3600" }, token = `key-${id}`): Promise<Answer> {
	const { GET } = await import("../app/api/worker/pending/route");
	const params = new URLSearchParams({ instanceId: id, contexts: "0", maxContexts: "1", gpuMode: "idle", textLlm: "1", ...query });
	const res = await GET(new AppRequest(`https://app.test/api/worker/pending?${params}`, { headers: { authorization: `Bearer ${token}` } }));
	const text = await res.text();
	assert.equal(res.status, 200, text);
	return { text, body: JSON.parse(text) };
}

/** What a machine on the claim is answered: idle for an hour, and holding the request open for 20 s, unless told otherwise. */
async function claim(id: string, body: Row = { quiet: true, up: 3600 }): Promise<Row & { quietMs?: number }> {
	process.env.JOB_CLAIM_V2_FAMILIES = "transcribe";
	try {
		const { POST } = await import("../app/api/worker/claim/route");
		const res = await POST(
			new AppRequest(`https://app.test/api/worker/claim?instanceId=${id}`, {
				method: "POST",
				headers: { authorization: `Bearer key-${id}`, "content-type": "application/json" },
				body: JSON.stringify({ waitMs: 20_000, ...body }),
			}),
		);
		assert.equal(res.status, 200);
		return (await res.json()) as Row;
	} finally {
		process.env.JOB_CLAIM_V2_FAMILIES = "";
	}
}

// The first ask and the first claim load what the routes import, which takes seconds on a busy computer.
site([machine("clore-1")]);
await ask("clore-1");
await claim("clore-1", { waitMs: 0 });
await settled();

// ─── The rules ───────────────────────────────────────────────────────────────

test("a quiet machine was last heard of now, until its time is over; any other by its last report", () => {
	const now = Date.now();
	const at = (seen: string | null, until: string | null) => {
		const heard = lastHeardAt({ last_seen_at: seen, quiet_until: until }, now);
		return heard === 0 ? null : Math.round((heard - now) / 1000);
	};
	assert.equal(at(ago(200), ahead(100)), 0, "quiet since 200 s, for 100 s more");
	assert.equal(at(ago(400), ago(100)), -100, "its time ended 100 s ago");
	assert.equal(at(ago(10), ago(100)), -10, "it has reported since");
	assert.equal(at(ago(10), null), -10);
	assert.equal(at(null, null), null);
	assert.equal(lastHeardAt({ last_seen_at: ago(10) }, now) < now, true, "a database without the column");
});

test("five minutes for a machine the site reached since it started, one for any other, and never past what is due by the clock", () => {
	const now = Date.now();
	const reached = (at: number | null, up: number, provider = "clore") => reachedSinceStart({ provider, reachedAt: at } as MachineView, up, now);
	assert.deepEqual([reached(now - 60_000, 3_600_000), reached(now - 60_000, 30_000), reached(null, 3_600_000)], [true, false, false]);
	// Any machine of a SaladCloud group answers at the group's address.
	assert.equal(reached(now - 60_000, 3_600_000, "salad"), false);

	const ms = (over: { reached?: boolean; dueIn?: number }) => quietMsFor({ reached: over.reached ?? true, nextDueAt: over.dueIn === undefined ? null : now + over.dueIn, now });
	assert.deepEqual([ms({}), ms({ reached: false })], [QUIET_MS, QUIET_UNREACHED_MS]);
	assert.deepEqual([QUIET_MS, QUIET_UNREACHED_MS, QUIET_LEAST_MS], [300_000, 60_000, 15_000]);
	assert.deepEqual([ms({ dueIn: 3_600_000 }), ms({ dueIn: 40_000 }), ms({ dueIn: 2_000 }), ms({ dueIn: -5_000 })], [300_000, 40_000, 15_000, 15_000]);
	assert.equal(ms({ reached: false, dueIn: 90_000 }), 60_000);
});

test("the jobs a machine waits for: its own scans, its own people, and no pin to another machine", () => {
	const now = Date.now();
	const m = (row: Row) => asMachine(row, {}, now);
	const waits = (on: MachineView, over: Row) => waitsFor(on, job(over), now);
	const ours = m(machine("clore-1"));
	const editor = m(machine("clore-2", EDITOR));
	assert.equal(waits(ours, {}), true);
	assert.equal(waits(ours, { created_at: ago(1) }), true, "also while a tab may still take it");
	assert.equal(waits(ours, { tool: "media_understand" }), false, "work of other machines");
	assert.deepEqual(["editor_state", "media_understand", "editor_interview"].map((tool) => waits(editor, { tool })), [true, true, false], "an editor leaves an interview to ComfyUI");
	assert.deepEqual([{}, { __sessionId: "s1" }].map((args) => waits(editor, { tool: "template_component_save", args })), [false, true], "its open edit's");
	assert.equal(waits(ours, { args: { __tabOnly: true } }), false, "a tab's or nobody's");
	assert.equal(waits(m(machine("clore-3", { image_tag: null, image_family: null })), { tool: "look_plan_ideas" }), false, "planned anew, never by a machine");

	// Whose machine it is.
	const anas = m(space());
	assert.deepEqual([waits(anas, { tool: "editor_state", user_id: ANA }), waits(anas, { tool: "editor_state" })], [true, false]);
	const lent = { ...anas, sharedWith: [BOB] };
	assert.deepEqual([waits(lent, { tool: "editor_state" }), waits(lent, { tool: "editor_state", args: { __instanceId: SPACE } })], [false, true], "a borrower's only when it is held for this Space");

	// A HighLevel workflow's job and its machines.
	const pooled = m(machine(`${POOL}-ab12cd34`, EDITOR));
	assert.deepEqual([waits(pooled, { args: STAMPED }), waits(pooled, {}), waits(ours, { args: STAMPED })], [true, false, false]);

	// Pinned elsewhere: that machine's, until the pin lapses.
	assert.deepEqual([waits(ours, { args: { __instanceId: "clore-9" } }), waits(ours, { args: { __instanceId: "clore-1" } })], [false, true]);
	const sees = m(machine("clore-4", VISION));
	const look = (args: Row, waited: number) => waits(sees, { tool: "media_understand", args: { __instanceId: "clore-9", ...args }, created_at: ago(waited) });
	assert.deepEqual([look({}, 60), look({}, 3600), look({ __pinHard: true }, 3600)], [false, true, false]);
});

// ─── An ask for work ─────────────────────────────────────────────────────────

test("an idle machine is told to be quiet: a minute until the site has reached it, then five", async () => {
	site([machine("clore-1", { reached_at: null })]);
	const first = await ask("clore-1");
	assert.equal(first.body.quietMs, 60_000);
	assert.deepEqual([seconds(rowOf("clore-1").quiet_until), seconds(rowOf("clore-1").last_seen_at)], [60, 0]);
	await settled();
	// Called once, after the reply, to see whether it can be.
	assert.deepEqual(called.map((c) => [c.url, c.headers.get("authorization")]), [["https://clore-1.test/control/wake", "Bearer key-clore-1"]]);
	assert.equal(seconds(rowOf("clore-1").reached_at), 0);

	const next = await ask("clore-1");
	await settled();
	assert.equal(next.body.quietMs, 300_000);
	assert.equal(seconds(rowOf("clore-1").quiet_until), 300);
	assert.equal(called.length, 1, "not called again");
	// It started again since: its address may be another computer's by now.
	assert.equal((await ask("clore-1", { quiet: "1", up: "0" })).body.quietMs, 60_000);
});

test("nothing that a machine is told to do, waits for, or was just queued goes with quiet", async () => {
	const dead = { status: "running", instance_id: "clore-gone", started_at: ago(600), created_at: ago(700), updated_at: ago(300) };
	const cases: Array<[why: string, machine: Row, more: Record<string, Row[]>, query?: Record<string, string>]> = [
		["it did not ask to be", {}, {}, {}],
		["it does not say since when it runs", {}, {}, { quiet: "1" }],
		["nor in seconds", {}, {}, { quiet: "1", up: "soon" }],
		["it is being ended", { status: "draining" }, {}],
		["a job is given to it", {}, { mcp_jobs: [job()] }],
		["a job is in a tab's first seconds", {}, { mcp_jobs: [job({ created_at: ago(3) })] }],
		["it is turned off, and a job waits that it would take", { enabled: false }, { mcp_jobs: [job()] }],
		["the kind of work is held back from it", { held_lanes: [{ lane: "transcribe", reason: "got stuck", at: ago(60) }] }, { mcp_jobs: [job()] }],
		["a transcription of a machine that is gone", { enabled: false }, { mcp_jobs: [job(dead)] }],
		["the same, seen by an editor, which another machine is to go on with", EDITOR, { mcp_jobs: [job(dead)] }],
		[
			"a person's seat on it is over",
			{},
			{
				worker_user_assignments: [{ user_id: BOB, instance_id: "clore-1", occupying: true, assigned_at: ago(60), last_served_at: ago(60), jobs_served_this_turn: 1, job_class: "chrome_interactive" }],
				mcp_jobs: [job({ status: "running", instance_id: "clore-9", updated_at: ago(5) })],
			},
		],
		["a download was asked for", {}, download],
		["a download, while another machine works", {}, { ...download, mcp_jobs: [job({ status: "running", instance_id: "clore-9", updated_at: ago(5) })] }],
		["its ask queued a failed job once more", {}, { mcp_jobs: [job({ status: "error", error: "Failed to fetch", tool: "media_understand", updated_at: ago(20) })] }],
	];
	for (const [why, over, more, query] of cases) {
		site([machine("clore-1", over)], more);
		const { body } = await ask("clore-1", query);
		assert.equal("quietMs" in body, false, why);
		assert.equal(rowOf("clore-1").quiet_until, null, why);
	}
	// What Bob has held for Ana's Space keeps it asking only when she lent it to him.
	for (const lent of [LENT, {}]) {
		site([space()], { ...spaceOf(ANA), ...lent, mcp_jobs: [job({ tool: "editor_state", args: { __instanceId: SPACE }, created_at: ago(3) })] });
		assert.equal("quietMs" in (await ask(SPACE)).body, lent !== LENT);
	}
	// A machine of the fleet the site has no row of.
	process.env.SALAD_CONTROL_TOKEN = "group-key";
	site([]);
	assert.equal("quietMs" in (await ask("salad-new", undefined, "group-key")).body, false);
	delete process.env.SALAD_CONTROL_TOKEN;
	// Written or read in vain: it goes on asking.
	for (const fails of [(method: string, _: string, body: Row | null) => method === "PATCH" && body !== null && "quiet_until" in body, (_: string, table: string) => table === "scheduled_tool_calls"]) {
		site([machine("clore-1")]);
		broken = fails;
		assert.equal("quietMs" in (await ask("clore-1")).body, false);
	}
	await settled();
});

test("the owner's switch: off, no machine is told to be quiet, on either way of asking, and an earlier rest is over", async () => {
	const asks: Array<[how: string, answer: () => Promise<Row>]> = [
		["its ask", async () => (await ask("clore-1")).body],
		["its claim", () => claim("clore-1", { quiet: true, up: 3600, waitMs: 0 })],
	];
	for (const on of [false, true]) {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, quietMachines: on });
		for (const [how, answer] of asks) {
			site([quiet("clore-1")]);
			assert.equal((await answer()).quietMs, on ? 300_000 : undefined, how);
			assert.equal(rowOf("clore-1").quiet_until === null, !on, how);
			assert.equal(seconds(rowOf("clore-1").last_seen_at), 0, how);
		}
	}
	assert.equal(SITE_SETTING_DEFAULTS.quietMachines, true);
	setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
	await settled();
});

test("the owner's switch is read and saved with the setup token, which is what opens the page it is on", async () => {
	const { Route } = await import("../src/routes/api/setup/machines");
	const { GET, POST } = (Route.options.server as unknown as { handlers: Record<"GET" | "POST", (given: { request: Request }) => Promise<Response>> }).handlers;
	process.env.SETUP_TOKEN = "setup-token-for-tests-of-32-characters";
	const send = async (quietMachines?: boolean, token = process.env.SETUP_TOKEN as string) => {
		const request = new Request("https://app.test/api/setup/machines", {
			method: quietMachines === undefined ? "GET" : "POST",
			headers: { "x-setup-token": token, "content-type": "application/json" },
			body: quietMachines === undefined ? undefined : JSON.stringify({ quiet: quietMachines }),
		});
		const res = await (quietMachines === undefined ? GET : POST)({ request });
		return [res.status, ((await res.json()) as { quiet?: boolean }).quiet];
	};
	site([], { site_settings: [], mcp_jobs: [] });
	assert.deepEqual([await send(), await send(false), await send()], [[200, true], [200, false], [200, false]]);
	assert.deepEqual([await send(true, "another"), await send()], [[401, undefined], [200, false]]);
	assert.deepEqual([await send(true), await send()], [[200, true], [200, true]]);
	// Saved through another server of this site a moment ago.
	db.tables.site_settings[0].value = false;
	assert.deepEqual(await send(), [200, false]);
	broken = (method, table) => method === "POST" && table === "site_settings";
	assert.deepEqual(await send(false), [500, undefined]);
	broken = null;
	delete process.env.SETUP_TOKEN;
	setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
	await settled();
});

test("work that is not for it keeps no machine asking", async () => {
	const cases: Array<[why: string, over: Row, machine?: Row]> = [
		["another kind of machine's", { tool: "editor_state" }],
		["a tab's or nobody's", { args: { __tabOnly: true } }],
		["pinned to another machine", { args: { __instanceId: "clore-9" } }],
		["a workflow's own machines'", { args: STAMPED }],
		["running where it should", { status: "running", instance_id: "clore-9", updated_at: ago(5) }],
		["another person's, for a machine with an owner", {}, { provider: "own_gpu", dedicated_user_id: ANA }],
	];
	for (const [why, over, on] of cases) {
		site([machine("clore-1", on), machine("clore-9")], { mcp_jobs: [job(over)] });
		assert.equal((await ask("clore-1")).body.quietMs, 300_000, why);
	}
	// Turned off: it is called for nothing, and an edit it holds waits for its own next ask.
	site([machine("clore-1", { enabled: false })]);
	assert.equal((await ask("clore-1")).body.quietMs, 60_000);
	// The download was handed over by the ask before.
	site([machine("clore-1")], download);
	assert.deepEqual([(await ask("clore-1")).body.prefetchRequests, (await ask("clore-1")).body.quietMs], [["trellis"], 300_000]);
});

/** The page a machine opened for Bob. It is quiet with the machine, and not online then (app/(embeds)/worker/worker-boot.tsx). */
const pageOf = (id: string, over: Row = {}): Record<string, Row[]> => ({
	device_sessions: [{ id: "page-1", user_id: BOB, device_id: `box-${id}`, user_agent: WORKER_USER_AGENT, topic: "workspace", connected_at: ago(600), last_seen_at: ago(30), disconnected_at: null, capabilities: { headless: true, instanceId: id }, ...over }],
});

test("a person's page that is quiet with its machine learns of a job from the machine's next ask", async () => {
	const waiting = [job({ tool: "template_render_image", args: { templateId: "t1" } })];
	const named = ({ body }: Answer) => (body.users as Row[]).map((user) => user.userId);
	// It is not online, so the machine is told whose work there is.
	site([quiet("clore-1", EDITOR)], { mcp_jobs: waiting, ...can("clore-1", "webgpu_adapter", "llm_qwen9b"), ...pageOf("clore-1", { disconnected_at: ago(120) }) });
	const told = await ask("clore-1");
	assert.deepEqual([named(told), "quietMs" in told.body], [[BOB], false]);
	// It could not say so: the job is left to it, and nothing says quiet, so the machine has it look for itself.
	site([quiet("clore-1", EDITOR)], { mcp_jobs: waiting, ...can("clore-1", "webgpu_adapter", "llm_qwen9b"), ...pageOf("clore-1") });
	const left = await ask("clore-1");
	assert.deepEqual([named(left), "quietMs" in left.body], [[], false]);
	await settled();
});

/** What a light editor is not given, though its look brings it: a full one has the models. Its owner's own come held for it, or with a key that answers them. */
const FULL_EDITORS = ["ai_create_cloned_voice", "ai_preview_voice", "clip_generate_ideas", "generate_social_meta"];

test("the rule for one job agrees with what a machine's own look brings, tool by tool", async () => {
	const tools = [...new Set([...COMFY_PENDING_TOOLS, ...VISION_PENDING_TOOLS, ...BROWSER_EDITOR_LLM_TOOLS, ...BROWSER_EDITOR_NAMED_EDIT_TOOLS, ...BROWSER_EDITOR_SESSION_TOOLS, ...SALAD_TRANSCRIBE_TOOLS, "editor_state", "editor_set_text", "pipeline_get", "ai_preview_voice"])];
	for (const [kind, besides] of [
		[{}, []],
		[VISION, []],
		[EDITOR, ["editor_generate_image"]],
		[{ ...EDITOR, llm_tier: "gemma270m" }, ["editor_generate_image", ...FULL_EDITORS]],
		[{ image_tag: "sha-1", image_family: "ai-image-video" }, []],
		[{ image_tag: null, image_family: null }, []],
		[{ provider: "own_gpu", dedicated_user_id: BOB, image_tag: OWN_GPU_IMAGE_TAG, image_family: null }, []],
		[OWN_POD, OWN_MACHINE_STUDIO_GEN_TOOLS],
		[OWN_SPACE, [...OWN_MACHINE_STUDIO_GEN_TOOLS, ...OWN_MACHINE_TOOLS, ...FULL_EDITORS]],
	] as Array<[Row, string[]]>) {
		for (const args of [{}, { __sessionId: "s1" }]) {
			site([machine("clore-1", { enabled: false, ...kind })], { mcp_jobs: tools.map((tool) => job({ id: tool, tool, args })) });
			await ask("clore-1");
			const asker = asMachine(rowOf("clore-1"), {});
			const rule = tools.filter((tool) => waitsFor(asker, job({ tool, args }), Date.now()));
			// The look brings a save without its edit too, and drops it (editorScanKeepsRow).
			const kept = [...brought].filter((tool) => editorScanKeepsRow({ tool, args }) || kind.image_family === null);
			// Less what the look brings and the machine is never given: the next test asks for that. A job of an
			// open edit is for the page that holds the edit, whatever machine that is on.
			const never = "__sessionId" in args ? [] : besides;
			assert.deepEqual(rule.sort(), kept.filter((tool) => !never.includes(tool)).sort(), JSON.stringify({ ...kind, ...args }));
			assert.deepEqual(besides.filter((tool) => !kept.includes(tool)), [], "brought");
		}
	}
});

test("work that its look brings but that it is never given keeps no machine asking; the same work meant for it does", async () => {
	const chrome = { provider: "chrome" };
	const sent = { __ownMachineStudio: true, __runOn: "hf", __workerOnly: true, __instanceId: "clore-1" };
	const cases: Array<[on: Row, tools: readonly string[], args: Row, meant: Row | null]> = [
		// A picture for a ComfyUI machine, and one that a full editor draws in its own browser.
		[EDITOR, ["editor_generate_image"], {}, chrome],
		[{ ...EDITOR, llm_tier: "gemma270m" }, ["editor_generate_image"], {}, null],
		[{ ...EDITOR, llm_tier: "gemma270m" }, ["editor_generate_image"], chrome, null],
		[{ image_tag: "sha-1", image_family: "ai-image-video" }, ["editor_generate_image"], chrome, null],
		// Bob's own machines: a clip that waits for ComfyUI, and one its page sends to his Hugging Face studio.
		[OWN_POD, OWN_MACHINE_STUDIO_GEN_TOOLS, {}, sent],
		[OWN_SPACE, OWN_MACHINE_STUDIO_GEN_TOOLS, {}, sent],
		// A look at his pictures that a vision machine does, and one he sent to his Space.
		[OWN_SPACE, OWN_MACHINE_TOOLS, {}, { __ownMachineIndex: true, __workerOnly: true, __instanceId: "clore-1" }],
		// A voice for his tab, and one his Space makes for him. It has no model for clip ideas or social copy.
		[OWN_SPACE, ["ai_preview_voice"], {}, holdArgs({}, "clore-1", Date.now())],
		[OWN_SPACE, ["clip_generate_ideas", "generate_social_meta"], {}, null],
		[OWN_SPACE, ["ai_preview_voice"], { voice: "clone:1" }, null],
	];
	for (const [on, tools, args, meant] of cases) {
		for (const tool of tools) {
			// Everything a machine can report works, no other machine is there, and the job has waited an hour.
			const alone = (jobArgs: Row) => site([machine("clore-1", on)], { mcp_jobs: [job({ tool, args: jobArgs, created_at: ago(3600) })], ...can("clore-1", ...CHROME_FEATURES, ...COMFY_FEATURES, ...LLM_FEATURES, ...SIDECAR_FEATURES) });
			const what = `${tool} on ${JSON.stringify(on)}`;
			alone(args);
			const left = await ask("clore-1");
			assert.equal(brought.size, 1, `brought: ${what}`);
			assert.deepEqual([left.body.quietMs, left.body.users], [300_000, []], what);
			if (!meant) continue;
			alone(meant);
			assert.equal(waitsFor(asMachine(rowOf("clore-1"), {}), db.tables.mcp_jobs[0], Date.now()), true, `meant for it: ${what}`);
			assert.equal("quietMs" in (await ask("clore-1")).body, false, `meant for it: ${what}`);
		}
	}
	// Nor does the pass call a quiet machine for it.
	site([space()], { ...spaceOf(ANA), mcp_jobs: [job({ user_id: ANA, tool: "editor_compose_image", created_at: ago(3600) })] });
	assert.deepEqual(await pass(), []);
	// Clip ideas that her own AI key answers run in her Space's page: hers, with a key that works for that use.
	const keyed = (status = "ok", whose = ANA) => ({
		user_llm_key_uses: [{ user_id: whose, uses: { clipping: { provider: "anthropic", model: "claude-opus-5-6" } } }],
		user_llm_keys: [{ user_id: whose, provider: "anthropic", status }],
	});
	const ideas = [job({ user_id: ANA, tool: "clip_generate_ideas", args: { fileId: "f1" } })];
	for (const [more, tool, takes] of [
		[keyed(), "clip_generate_ideas", true],
		[keyed(), "generate_social_meta", false],
		[keyed("refused"), "clip_generate_ideas", false],
		[keyed("ok", BOB), "clip_generate_ideas", false],
		[{}, "clip_generate_ideas", false],
	] as Array<[Record<string, Row[]>, string, boolean]>) {
		forgetOwnKeyGate();
		site([space(), quiet("clore-light", { ...EDITOR, llm_tier: "gemma270m" })], { ...spaceOf(ANA), ...can(SPACE, "llm_gemma270m"), ...more, mcp_jobs: ideas.map((j) => ({ ...j, tool })) });
		assert.deepEqual(await pass(), takes ? [SPACE] : [], JSON.stringify([tool, more]));
		const { body } = await ask(SPACE);
		assert.deepEqual([(body.comfyJobs as Row[]).length, "quietMs" in body], [Number(takes), !takes], JSON.stringify([tool, more]));
		// A tab of hers has the first seconds. The Space is given nothing yet, and goes on asking only for what it may get.
		db.tables.mcp_jobs = ideas.map((j) => ({ ...j, tool, created_at: ago(2) }));
		const first = (await ask(SPACE)).body;
		assert.deepEqual([(first.comfyJobs as Row[]).length, "quietMs" in first], [0, !takes], JSON.stringify([tool, more]));
	}
	db.tables.mcp_jobs = [job({ user_id: ANA, tool: "studio_set_room", args: { ...sent, __instanceId: SPACE } })];
	assert.deepEqual(await pass(), [SPACE]);
});

test("a machine that does not ask to be quiet is answered as ever, and its ask costs nothing more", async () => {
	const fields = ["users", "backgroundUsers", "comfyJobs", "transcribeJobs", "yield", "prefetchRequests", "runtimeRev", "llmOnly"];
	site([machine("clore-1")]);
	const older = await ask("clore-1", {});
	assert.deepEqual(Object.keys(older.body), fields);
	const reads = asked;
	assert.ok(reads.every((r) => r.startsWith("GET ")), "it reported 5 s ago: nothing is written");
	assert.ok(!reads.includes("GET scheduled_tool_calls"));
	// Its answer is the other's without the last field.
	site([machine("clore-1")]);
	const newer = await ask("clore-1");
	assert.equal(newer.text, older.text.replace(/\}$/, ',"quietMs":300000}'));
	assert.deepEqual(asked, [...reads, "GET scheduled_tool_calls", "PATCH worker_instances"]);

	site([machine("clore-1")], { mcp_jobs: [job({ id: "given" })] });
	const work = await ask("clore-1", {});
	assert.deepEqual(Object.keys(work.body), [...fields.slice(0, 4), "editorSessions", ...fields.slice(4)]);
	site([machine("clore-1")], { mcp_jobs: [job({ id: "given" })] });
	assert.equal((await ask("clore-1")).text.replace(/"(createdAt|uploadUrl)":[^,}]*/g, ""), work.text.replace(/"(createdAt|uploadUrl)":[^,}]*/g, ""));
	await settled();
});

test("a machine that got a job, or works, counts by its reports again: one that dies is seen to be gone", async () => {
	for (const [why, more, query] of [
		["a job is given to it", { mcp_jobs: [job()] }, undefined],
		["it asks as a machine that has work does", {}, {}],
	] as Array<[string, Record<string, Row[]>, Record<string, string> | undefined]>) {
		site([quiet("clore-1")], more);
		assert.equal(asMachine(rowOf("clore-1"), {}).lastSeenAt >= Date.now() - 1000, true, "up while it is quiet");
		await ask("clore-1", query);
		const { quiet_until, last_seen_at } = rowOf("clore-1");
		assert.deepEqual([quiet_until, seconds(last_seen_at)], [null, 0], why);
		// 100 s later, with no word from it.
		assert.equal(ownCloudMachineUp(asMachine(rowOf("clore-1"), {}, Date.now() + 100_000), Date.now() + 100_000), false, why);
	}
	// Its job is stalled by then, and goes to another machine: the sweep asks nobody whether it was told to be quiet.
	site([machine("clore-1", { last_seen_at: ago(400), quiet_until: ago(100) })], { mcp_jobs: [job({ id: "held", status: "running", instance_id: "clore-1", claimed_by: "clore-1", started_at: ago(600), updated_at: ago(400) })] });
	there["clore-1.test"] = () => Promise.reject(new Error("connect ECONNREFUSED"));
	await sweepStalledJobs(getServiceSupabase());
	await settled();
	assert.equal(db.tables.mcp_jobs.filter((j) => j.status === "pending").length, 1, JSON.stringify(db.tables.mcp_jobs));
	assert.equal(rowOf("clore-1").status, "unhealthy");
});

test("the first call: once after the reply, to a machine with an address, and not again for ten minutes when it does not answer", async () => {
	const firstCall = async (id: string, over: Row, up = 3600, more: Record<string, Row[]> = {}, answer?: (r: Request) => Response | Promise<Response>) => {
		site([machine(id, { reached_at: null, ...over })], more);
		if (answer) there[`${id}.test`] = answer;
		const { body } = await ask(id, { quiet: "1", up: String(up) });
		await settled();
		assert.equal(body.quietMs, 60_000, id);
		return { calls: called.length, reached: rowOf(id).reached_at !== null, status: rowOf(id).status };
	};
	assert.deepEqual(await firstCall("salad-1", { provider: "salad" }), { calls: 0, reached: false, status: "ready" }, "any machine of the group would answer");
	assert.deepEqual(await firstCall("clore-no-address", { control_url: null }), { calls: 0, reached: false, status: "ready" });

	const silent = () => Promise.reject(new Error("connect ECONNREFUSED"));
	assert.deepEqual(await firstCall("clore-silent", {}, 3600, {}, silent), { calls: 1, reached: false, status: "ready" }, "it asks: it is no sick machine for that");
	assert.deepEqual(await firstCall("clore-silent", {}, 3660, {}, silent), { calls: 0, reached: false, status: "ready" });
	assert.deepEqual(await firstCall("clore-silent", {}, 0, {}, silent), { calls: 1, reached: false, status: "ready" }, "it started again");
	// Somebody else's computer, a page, and a machine from before that does not say who it is.
	for (const [id, answer] of [
		["clore-other", () => Response.json({ received: true, instanceId: "clore-7" })],
		["clore-page", () => new Response("<html>It sleeps</html>", { headers: { "content-type": "text/html" } })],
		["clore-older", () => Response.json({ received: true })],
	] as const) {
		assert.deepEqual(await firstCall(id, {}, 3600, {}, answer), { calls: 1, reached: false, status: "ready" }, id);
	}
	// One that was reached since it started, by another server process perhaps.
	site([machine("clore-known")]);
	assert.equal((await ask("clore-known")).body.quietMs, 300_000);
	await settled();
	assert.deepEqual(callsTo(), []);
});

test("the clock: a machine is not quiet past the next Run later call", async () => {
	const later = (at: string, over: Row = {}) => ({ id: `later-${++made}`, user_id: BOB, tool: "generate_run", args: {}, status: "scheduled", scheduled_for: at, ...over });
	const granted = async (...calls: Row[]) => {
		site([machine("clore-1")], { scheduled_tool_calls: calls });
		return toFive(Number((await ask("clore-1")).body.quietMs) / 1000);
	};
	assert.equal(await granted(later(ahead(7200)), later(ahead(100))), 100);
	assert.equal(await granted(later(ahead(3))), 15);
	assert.equal(await granted(later(ago(30), { status: "done" }), later(ahead(40), { status: "cancelled" })), 300);
	assert.equal(seconds(rowOf("clore-1").quiet_until), 300);
	await granted(later(ahead(100)));
	assert.equal(seconds(rowOf("clore-1").quiet_until), 100, "its row says so too");
});

test("a job written while a machine is being told to be quiet reaches it all the same", async () => {
	for (const offered of [true, false]) {
		site([machine("clore-1")]);
		// Between the look at the waiting jobs and the answer.
		broken = (_, table) => {
			if (table === "scheduled_tool_calls") {
				db.tables.mcp_jobs.push(job({ id: "late" }));
				if (offered) void offerJobNow({ id: "late", tool: "source_transcribe", userId: BOB, args: {} });
			}
			return false;
		};
		assert.equal((await ask("clore-1")).body.quietMs, 300_000);
		await settled();
		// The machine drops a quiet that was granted while it was called (workers/, the wake loop).
		assert.deepEqual(callsTo(), offered ? ["clore-1"] : []);
		if (!offered) assert.deepEqual(await pass(), ["clore-1"]);
		broken = null;
		const { body } = await ask("clore-1");
		assert.deepEqual([(body.transcribeJobs as Row[]).map((j) => j.jobId), rowOf("clore-1").quiet_until], [["late"], null]);
	}
});

test("a quiet machine counts as up wherever the site looks, and no longer than it was told to be", async () => {
	const supabase = getServiceSupabase();
	const { loadLaneLiveness, toolHasLiveRunner } = await import("../lib/fleet/lane-liveness");
	const { loadAdminMachines } = await import("../lib/fleet/admin-machines");
	const { POST: probe } = await import("../app/api/fleet/probe/route");
	for (const [row, up] of [
		[quiet("clore-1", { last_seen_at: ago(200) }), true],
		[quiet("clore-1", { last_seen_at: ago(400), quiet_until: ago(190) }), false],
	] as Array<[Row, boolean]>) {
		site([row]);
		const [seen] = await loadMachines(supabase);
		const lanes = await loadLaneLiveness(supabase);
		const { machines } = await loadAdminMachines(supabase);
		assert.deepEqual(
			{
				machine: ownCloudMachineUp(seen, Date.now()),
				offered: machinesToOffer([seen], ["salad_transcribe"]).length === 1,
				lane: toolHasLiveRunner("source_transcribe", {}, lanes as never),
				page: seconds(machines[0].lastSeenAt),
			},
			{ machine: up, offered: up, lane: up, page: up ? 0 : -190 },
		);
		// An index that had its second try goes on only when the machine that held it is gone.
		db.tables.mcp_jobs.push(job({ tool: "source_index_segments", status: "running", instance_id: "clore-1", claimed_by: "clore-1", attempts: 1, updated_at: ago(7200) }));
		await sweepStalledJobs(supabase);
		assert.deepEqual(db.tables.mcp_jobs.map((j) => j.status), up ? ["error"] : ["error", "pending"]);
		// How long its tests took counts from its last word before them.
		rowOf("clore-1").status = "unhealthy";
		await probe(
			new AppRequest("https://app.test/api/fleet/probe?instanceId=clore-1", {
				method: "POST",
				headers: { authorization: "Bearer key-clore-1", "content-type": "application/json" },
				body: JSON.stringify({ instanceId: "clore-1", feature: "comfy_txt2img", status: "pass", done: true }),
			}),
		);
		assert.deepEqual([rowOf("clore-1").status, toFive(Number(rowOf("clore-1").commission_seconds))], ["ready", up ? 0 : 190]);
		await settled();
	}
});

// ─── The upkeep pass ─────────────────────────────────────────────────────────

/** One pass over the site as it is, and the machines it called. */
async function pass(): Promise<string[]> {
	called = [];
	asked = [];
	await wakeQuietMachines(getServiceSupabase());
	await settled();
	return callsTo().sort();
}

/** What a pass reads when there is no quiet machine that it can call: that, and the failed steps of HighLevel workflows. */
const NO_QUIET_ONE = ["GET worker_instances", "GET mcp_jobs"];

test("a pass that finds no quiet machine it can call reads that, the failed workflow steps and nothing else", async () => {
	const failed = job({ status: "error", error: "Failed to fetch", tool: "media_understand", updated_at: ago(20) });
	site(
		[
			machine("clore-asks"),
			quiet("clore-unreached", { reached_at: null }),
			quiet("clore-over", { quiet_until: ago(1) }),
			quiet("clore-ending", { status: "draining" }),
			down("clore-gone", { last_seen_at: ago(310) }),
			down("clore-no-address", { control_url: null }),
			down("salad-1", { provider: "salad" }),
		],
		{ mcp_jobs: [job(), failed] },
	);
	assert.deepEqual([await pass(), asked, db.tables.mcp_jobs.length], [[], NO_QUIET_ONE, 2]);
});

/** A call did not find it. It may be up and silent all the same: it was heard of a minute ago. */
const down = (id: string, over: Row = {}) => machine(id, { status: "unhealthy", reached_at: null, last_seen_at: ago(60), ...over });

test("a machine that a call did not find is called again while a job waits for it, after the others", async () => {
	const waits = { mcp_jobs: [job({ id: "waits" })] };
	site([down("clore-lost")], waits);
	assert.deepEqual(await pass(), ["clore-lost"]);
	const { body } = await ask("clore-lost");
	assert.deepEqual([(body.transcribeJobs as Row[]).map((j) => j.jobId), rowOf("clore-lost").status], [["waits"], "ready"]);

	site([down("clore-lost"), quiet("clore-a")], waits);
	assert.deepEqual(await pass(), ["clore-a", "clore-lost"]);
	site([down("clore-lost"), quiet("clore-a"), quiet("clore-b"), quiet("clore-c")], waits);
	assert.deepEqual(await pass(), ["clore-a", "clore-b", "clore-c"]);
	site([down("clore-lost"), down("clore-off", { enabled: false }), down("clore-sees", VISION)], waits);
	assert.deepEqual(await pass(), ["clore-lost"]);
	site([down("clore-lost")]);
	assert.deepEqual(await pass(), []);
});

test("the site's upkeep makes this pass, after the parts that put jobs back in line", async () => {
	// Held for Bob's Space, which has not come for ten minutes: given back, for any machine of the site's.
	site([quiet("clore-1", EDITOR)], { mcp_jobs: [job({ tool: "editor_state", args: holdArgs({}, `hfspace-${BOB}`, Date.now() - 700_000), created_at: ago(700), updated_at: ago(700) })] });
	await runUpkeep();
	await settled();
	assert.equal((db.tables.mcp_jobs[0].args as Row).__instanceId, undefined);
	assert.deepEqual(callsTo(), ["clore-1"]);
});

test("a workflow step's job has its machine started at once, not at the next pass", async () => {
	const { keyMark } = await import("../integrations/highlevel-workflows/pool");
	const pool = workflowPoolId("clore", "editor", "company", "co7");
	const clore = async (company = "co7", more = { keep: "0" }) => ({ ghl_workflow_backends: [await sealedConnection("clore", { max: "2", keyMark: keyMark("clore-key"), ...more }, { company })] });
	const offer = async (target: string) => {
		called = [];
		const args = workflowMachineArgs(target, BOB);
		db.tables.mcp_jobs.push(job({ tool: "template_render_video", args, created_at: ago(0) }));
		await offerJobNow({ id: `job-${made}`, tool: "template_render_video", userId: BOB, args });
		return called.map((c) => `${c.machine}${new URL(c.url).pathname}`);
	};
	const image = process.env.CLORE_IMAGE;
	process.env.CLORE_IMAGE = "ghcr.io/acme/box:latest";
	try {
		// Its pool has no machine: Clore's market is looked at for one, with its key alone. A second job right after changes nothing.
		const others = (await sealedConnection("clore", { keep: "1", max: "2", keyMark: keyMark("other-key") }, { company: "co9", key: "other-key" })) as Row;
		const own = (await clore()).ghl_workflow_backends;
		site([quiet("clore-1", EDITOR)], { ghl_workflow_backends: [others, ...own] });
		there["api.clore.ai"] = () => Response.json({ code: 0, orders: [], servers: [], wallets: [] });
		assert.ok((await offer(pool)).some((asked) => /^api\.clore\.ai\/.*marketplace/.test(asked)));
		assert.deepEqual([...new Set(called.map((c) => c.headers.get("auth")))], ["clore-key"]);
		asked = [];
		assert.deepEqual([await offer(pool), asked.includes("GET ghl_workflow_backends")], [[], false]);
		// One is up and quiet: it is called, and nothing is asked about the pool.
		const taken = workflowPoolId("clore", "editor", "company", "co8");
		site([quiet(`${taken}-a`, EDITOR)], await clore("co8"));
		assert.deepEqual([await offer(taken), asked.includes("GET ghl_workflow_backends")], [[`${taken}-a/control/wake`], false]);
	} finally {
		if (image === undefined) delete process.env.CLORE_IMAGE;
		else process.env.CLORE_IMAGE = image;
	}

	// A Space asleep is woken with its connection's sign-in, once.
	const asleep = quiet(FLOW_SPACE, { provider: "hf_space", control_url: null, ...EDITOR, last_seen_at: ago(7200), quiet_until: null });
	site([asleep], { ghl_workflow_backends: [await sealedConnection("huggingface", { machine: FLOW_SPACE, spaceUrl: "https://agency-worker.hf.space", space: "agency/worker" }, { key: "hf_agency" })] });
	assert.deepEqual(await offer(FLOW_SPACE), [`${FLOW_SPACE}/`]);
	assert.equal(called[0].headers.get("authorization"), "Bearer hf_agency");
	assert.deepEqual(await offer(FLOW_SPACE), []);
	// A person's own job starts nothing.
	site([], await clore());
	called = [];
	await offerJobNow({ id: "own", tool: "template_render_video", userId: BOB, args: {} });
	assert.deepEqual(called, []);
});

test("a waiting job calls the quiet machines that may take it, once, and nobody else's", async () => {
	const pooled = `${POOL}-ab12cd34`;
	const house = () => [
		quiet("clore-writes"),
		quiet("clore-sees", VISION),
		quiet("clore-edits", EDITOR),
		quiet("clore-anas", { ...EDITOR, dedicated_user_id: ANA }),
		quiet("clore-off", { ...EDITOR, enabled: false }),
		quiet("clore-unreached", { ...EDITOR, reached_at: null }),
		quiet(pooled, EDITOR),
		machine("clore-asks", EDITOR),
		space(),
	];
	const edit = (over: Row = {}) => job({ tool: "editor_state", ...over });
	const cases: Array<[why: string, jobs: Row[], machines: string[], more?: Record<string, Row[]>]> = [
		["a transcription", [job()], ["clore-edits", "clore-writes"]],
		["a look at a picture", [job({ tool: "media_understand" })], ["clore-edits", "clore-sees"]],
		["an edit of Bob's", [edit()], ["clore-edits"]],
		["an edit of Ana's: her own machines too", [edit({ user_id: ANA })], ["clore-anas", "clore-edits", SPACE]],
		["held for Ana's Space", [edit({ user_id: ANA, args: holdArgs({}, SPACE, Date.now()) })], [SPACE]],
		["pinned to a machine", [edit({ args: { __instanceId: "clore-anas" } })], ["clore-anas"]],
		["pinned to one that is gone", [edit({ args: { __instanceId: "clore-gone" } })], []],
		["pinned to somebody else's Space", [edit({ args: { __instanceId: SPACE } })], []],
		["to one that person lent him", [edit({ args: { __instanceId: SPACE } })], [SPACE], LENT],
		["a borrower's job that is not held for it", [edit()], ["clore-edits"], LENT],
		["a workflow's", [edit({ args: STAMPED })], [pooled]],
		["a tab's or nobody's", [edit({ args: { __tabOnly: true } })], []],
		["in a tab's first seconds", [edit({ created_at: ago(3) })], []],
		["of a kind no machine takes", [job({ tool: "look_plan_ideas" })], []],
		["five of one kind: one call for each machine", Array.from({ length: 5 }, () => job()), ["clore-edits", "clore-writes"]],
		["behind a hundred of a tab's own", [...Array.from({ length: 100 }, () => job({ args: { __tabOnly: true }, updated_at: ago(20) })), job()], ["clore-edits", "clore-writes"]],
		["written after more than are read at once", [...Array.from({ length: 500 }, () => job({ args: { __tabOnly: true }, updated_at: ago(600) })), job()], ["clore-edits", "clore-writes"]],
		["nothing", [], []],
	];
	for (const [why, jobs, machines, more] of cases) {
		site(house(), { ...spaceOf(ANA), ...more, mcp_jobs: jobs });
		assert.deepEqual(await pass(), machines, why);
		// What it is called for, and nothing about whose it is.
		for (const c of called) assert.deepEqual(Object.keys(c.body), ["jobId", "tool"], why);
	}
});

test("a called machine asks, gets the job and is not called for it again", async () => {
	site([quiet("clore-1")], { mcp_jobs: [job({ id: "waits" })] });
	assert.deepEqual(await pass(), ["clore-1"]);
	assert.equal(seconds(rowOf("clore-1").reached_at), 0);
	assert.notEqual(rowOf("clore-1").quiet_until, null, "the call leaves that to its ask");
	const { body } = await ask("clore-1");
	assert.deepEqual([(body.transcribeJobs as Row[]).map((j) => j.jobId), "quietMs" in body], [["waits"], false]);
	assert.deepEqual(await pass(), []);
});

test("at most three machines for a job, the kinds that take it first, and ten calls side by side", async () => {
	const writers = Array.from({ length: 5 }, (_, i) => quiet(`clore-t${i}`));
	site([quiet("clore-edits", EDITOR), ...writers], { mcp_jobs: [job()] });
	assert.deepEqual(await pass(), ["clore-t0", "clore-t1", "clore-t2"], "not the editor, which takes a transcription after them");
	// Another job's machines are others.
	site([quiet("clore-edits", EDITOR), ...writers], { mcp_jobs: [job(), job()] });
	assert.equal((await pass()).length, 6);

	const many = Array.from({ length: 25 }, (_, i) => quiet(`clore-m${i}`));
	site(many, { mcp_jobs: Array.from({ length: 9 }, () => job()) });
	let open = 0;
	let most = 0;
	for (const m of many) {
		there[`${m.instance_id}.test`] = async () => {
			most = Math.max(most, ++open);
			await new Promise((done) => setTimeout(done, 20));
			open--;
			return Response.json({ received: true, instanceId: m.instance_id });
		};
	}
	assert.deepEqual([(await pass()).length, most], [25, 10]);
});

test("what a called machine answers is kept on its row, and a call that fails is made once more", async () => {
	const answered = async (...answers: Array<() => Response | Promise<Response>>) => {
		site([quiet("clore-1")], { mcp_jobs: [job()] });
		let n = 0;
		there["clore-1.test"] = () => answers[Math.min(n++, answers.length - 1)]();
		const calls = (await pass()).length;
		const { status, quiet_until, reached_at } = rowOf("clore-1");
		return { calls, status, quiet: quiet_until !== null, reached: reached_at && seconds(reached_at), heard: toFive((lastHeardAt(rowOf("clore-1"), Date.now()) - Date.now()) / 1000) };
	};
	const itself = () => Response.json({ received: true, instanceId: "clore-1" });
	const nobody = () => Promise.reject(new Error("connect ECONNREFUSED"));
	const fails: Record<string, () => Response | Promise<Response>> = {
		"no answer": nobody,
		"its host's gateway": () => new Response("Gateway Timeout", { status: 504 }),
		"a page": () => new Response("<html>Building</html>", { headers: { "content-type": "text/html" } }),
		"no key of ours": () => Response.json({ error: "unauthorized" }, { status: 401 }),
		"an address that moved": () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }),
	};
	assert.deepEqual(await answered(itself), { calls: 1, status: "ready", quiet: true, reached: 0, heard: 0 });
	for (const [why, fail] of Object.entries(fails)) {
		// It was last heard of when it last asked.
		assert.deepEqual(await answered(fail), { calls: 2, status: "unhealthy", quiet: false, reached: null, heard: -120 }, why);
		assert.deepEqual(await answered(fail, itself), { calls: 2, status: "ready", quiet: true, reached: 0, heard: 0 }, why);
		// It asked while the call was under way: what it was told then stands.
		const asks = () => {
			Object.assign(rowOf("clore-1"), { quiet_until: ahead(300), last_seen_at: ago(0) });
			return fail();
		};
		assert.deepEqual(await answered(asks), { calls: 2, status: "ready", quiet: true, reached: -1800, heard: 0 }, why);
	}
	// One that was not told to be silent is called once, and an error leaves it up: it asks by itself.
	for (const [why, status] of [["its host's gateway", "ready"], ["no answer", "unhealthy"]] as const) {
		site([machine("clore-1")]);
		there["clore-1.test"] = fails[why];
		await offerJobNow({ id: "new", tool: "source_transcribe", userId: BOB, args: {} });
		assert.deepEqual([callsTo(), rowOf("clore-1").status], [["clore-1"], status], why);
	}
	// The site cannot call it, and it is no sick machine for that.
	assert.deepEqual(await answered(() => Response.json({ received: true, instanceId: "clore-9" })), { calls: 1, status: "ready", quiet: false, reached: null, heard: -120 });
});

test("a call that names the person's own Space reaches it at once, though a job of that kind is not meant for such a machine", async () => {
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const args = { url: "https://files.test/a.mp4", fileId: "f1", provider: "Link", instanceId: SPACE };
	site([space(), quiet("clore-sees", VISION)], { ...spaceOf(ANA), ...can(SPACE, "llm_gemma270m") });
	await dispatchBrowserJob({ userId: ANA, tool: "source_transcribe", args, claimTimeoutMs: 0, fileChecked: true });
	await settled();
	assert.deepEqual([db.tables.mcp_jobs.length, callsTo()], [1, [SPACE]]);
	const { body } = await ask(SPACE);
	assert.deepEqual([(body.users as Row[]).length, "quietMs" in body], [1, false]);
});

test("jobs that no tool call writes call the silent machines too, with one look for all that come within a second", async () => {
	LOOK.afterMs = lookAfterMs;
	const written = async (...rows: Array<{ tool: string; status?: string; args?: Row }>) => {
		site([quiet("clore-writes"), quiet("clore-sees", VISION)]);
		for (const { tool, status = "pending", args = { __workerOnly: true } } of rows) await insertJob(getServiceSupabase(), { user_id: BOB, tool, args, status, attempts: 0 });
		assert.deepEqual(callsTo(), [], "not at once");
		await new Promise((done) => setTimeout(done, LOOK.afterMs + 50));
		await settled();
		return [callsTo().sort(), asked.filter((line) => line === "GET worker_instances").length];
	};
	// One look reads the quiet machines, and then all of them: the person's own may be up and take the job.
	assert.deepEqual(await written({ tool: "source_transcribe" }, { tool: "media_understand" }, { tool: "source_transcribe" }), [["clore-sees", "clore-writes"], 2]);
	LOOK.afterMs = 100;
	assert.deepEqual(await written({ tool: "media_understand" }), [["clore-sees"], 2], "and again for the next ones");
	// One that a tab may take first as well, for nobody may look again: the machine goes on asking until the tab's time is over.
	assert.deepEqual(await written({ tool: "source_transcribe", args: {} }), [["clore-writes"], 2]);
	Object.assign(db.tables.mcp_jobs[0], { created_at: ago(1) });
	assert.equal("quietMs" in (await ask("clore-writes")).body, false);
	// One that is written as ended waits for nobody (lib/mcp/own-machine-writing.ts).
	assert.deepEqual(await written({ tool: "source_transcribe", status: "error" }), [[], 0]);

	// The parts a machine makes of its job.
	const { PATCH } = await import("../app/api/worker/jobs/route");
	const whole = job({ id: "33333333-3333-4333-8333-333333333333", tool: "source_index_vision", status: "running", instance_id: "clore-works", claimed_by: "clore-works", started_at: ago(5), updated_at: ago(5) });
	site([machine("clore-works", VISION), quiet("clore-sees", VISION), quiet("clore-writes")], { mcp_jobs: [whole] });
	const parts = { jobId: whole.id, status: "running", claimed_by: "clore-works", instance_id: "clore-works", spawn: [{ part: 1 }, { part: 2 }] };
	const { json } = await callRoute(PATCH, "/api/worker/jobs?instanceId=clore-works", { method: "PATCH", headers: { authorization: "Bearer key-clore-works" }, body: parts });
	assert.equal((json.spawned as string[]).length, 2);
	await new Promise((done) => setTimeout(done, LOOK.afterMs + 50));
	await settled();
	assert.deepEqual(callsTo(), ["clore-sees"]);
	LOOK.afterMs = 0;
});

test("a request that the host ends takes nobody else's call for a machine with it", async (t) => {
	const timer = globalThis.setTimeout;
	t.after(() => {
		globalThis.setTimeout = timer;
	});
	site([quiet("clore-writes")], { mcp_jobs: [job()] });
	// The second it waits never ends.
	globalThis.setTimeout = (() => 0) as never;
	void callForNewJobs();
	globalThis.setTimeout = timer;
	await callForNewJobs();
	await settled();
	assert.deepEqual(callsTo(), ["clore-writes"], "for the job of the next request");
});

test("an offer that finds no machine to call starts the step's own before it looks", async () => {
	// Loaded before, as in a server that runs: the look waits a moment, and loading takes longer here.
	await import("@/integrations/highlevel-workflows");
	LOOK.afterMs = 100;
	site([quiet("clore-writes")]);
	await offerJobNow({ id: "step", tool: "template_render_video", userId: BOB, args: STAMPED });
	await settled();
	LOOK.afterMs = 0;
	const [pool, look] = [asked.indexOf("GET ghl_workflow_backends"), asked.lastIndexOf("GET worker_instances")];
	assert.ok(pool >= 0 && look > pool, asked.join("\n"));
});

test("work left running by a machine that is gone calls one that can go on with it", async () => {
	const left = (over: Row = {}) => job({ status: "running", instance_id: "clore-gone", started_at: ago(600), created_at: ago(700), updated_at: ago(300), ...over });
	const house = () => [quiet("clore-writes"), quiet("clore-sees", VISION)];
	for (const [why, row, machines] of [
		["a transcription", left(), ["clore-writes"]],
		["an index", left({ tool: "source_index_vision" }), ["clore-sees"]],
		["one that is worked on", left({ updated_at: ago(10) }), []],
		["work that starts anew when it is stalled", left({ tool: "editor_state" }), []],
	] as Array<[string, Row, string[]]>) {
		site(house(), { mcp_jobs: [row] });
		assert.deepEqual(await pass(), machines, why);
		assert.deepEqual(called.map((c) => c.body.jobId), machines.map(() => row.id), why);
	}
});

test("a failed job gets its second try with every machine quiet, and only one", async () => {
	const failed = (over: Row = {}) => job({ status: "error", error: "Failed to fetch", instance_id: "clore-1", started_at: ago(60), updated_at: ago(20), ...over });
	const again = () => db.tables.mcp_jobs.filter((j) => j.status === "pending").map((j) => [j.user_id, j.attempts]);
	site([quiet("clore-1")], { mcp_jobs: [failed({ id: "first" })] });
	assert.deepEqual(await pass(), ["clore-1"], "called for it in the same pass");
	assert.deepEqual(again(), [[BOB, 1]]);
	assert.deepEqual(await pass(), ["clore-1"]);
	assert.equal(again().length, 1);
	// Only a machine that a call did not find is there: the second try would be lost on it.
	site([down("clore-1")], { mcp_jobs: [failed()] });
	assert.deepEqual([await pass(), again()], [[], []]);
	// A HighLevel workflow's step gets it whatever is up: its pool starts a machine for a step that waits. Not one that its pool ended, since no machine came.
	for (const machines of [[], [down("clore-1")], [machine("clore-1")]]) {
		const lost = failed({ args: STAMPED, instance_id: `${POOL}-a`, claimed_by: "dev_page", error: "The browser or worker running this job stopped responding (no progress for 2m)." });
		site(machines, { mcp_jobs: [lost, failed({ id: "another's" }), failed({ id: "ended", args: STAMPED, instance_id: null, started_at: null, error: "Clore did not answer: 502." })] });
		await pass();
		await pass();
		assert.deepEqual([again(), db.tables.mcp_jobs.filter((j) => j.status === "pending").map((j) => (j.args as Row).__workflowMachine)], [[[BOB, 1]], [STAMPED.__workflowMachine]], `${machines.length} machines`);
	}

	// Several server processes, and a machine that asks at that moment.
	site([quiet("clore-1"), quiet("clore-2")], { mcp_jobs: [failed()] });
	await Promise.all([wakeQuietMachines(getServiceSupabase()), wakeQuietMachines(getServiceSupabase()), ask("clore-2")]);
	await settled();
	assert.deepEqual(again(), [[BOB, 1]]);

	// A person's own machine asks for that person's: nobody else's is queued for it.
	site([space()], { ...spaceOf(ANA), mcp_jobs: [failed({ tool: "editor_state" }), failed({ tool: "editor_state", user_id: ANA })] });
	await pass();
	assert.deepEqual(again(), [[ANA, 1]]);
});

test("an editor's Chrome still takes over a look at a picture that no vision machine took in 45 s", async () => {
	const sees = can("clore-1", "webgpu_adapter", "llm_qwen9b");
	const stamp = () => (db.tables.mcp_jobs[0].args as Row).__editorVision;
	// As it was queued, and as a vision machine that was handed it left it behind.
	for (const handed of [{}, { __comfyJob: true }]) {
		const look = (waited: number) => job({ id: "look", tool: "media_understand", args: { __sidecarJob: true, question: "What is in it?", ...handed }, created_at: ago(waited), updated_at: ago(waited) });
		// Called at once, it is told nothing yet and goes on asking.
		site([quiet("clore-1", EDITOR)], { mcp_jobs: [look(2)], ...sees });
		assert.deepEqual(await pass(), ["clore-1"]);
		assert.deepEqual(["quietMs" in (await ask("clore-1")).body, stamp()], [false, undefined]);
		site([machine("clore-1", EDITOR)], { mcp_jobs: [look(50)], ...sees });
		assert.equal("quietMs" in (await ask("clore-1")).body, false);
		assert.equal(stamp(), "clore-1");
	}
});

// ─── A Space ─────────────────────────────────────────────────────────────────

test("a private Space is called at its own address with a pass from its owner's sign-in, and no redirect is followed", async () => {
	/** The one call, or that and the one that made sure of the machine first (machinesStillThere). */
	const call = (times = 1) => {
		assert.equal(called.length, times);
		const calls = called.map((c) => [c.url, c.headers.get("authorization"), c.headers.get("cookie"), c.redirect]);
		for (const c of calls) assert.deepEqual(c, calls[0]);
		return calls[0];
	};
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const anas = ["https://ana-worker.hf.space/control/wake", `Bearer key-${SPACE}`, "spaces-jwt=pass-for-ana", OWN_CLOUD_REDIRECT];
	assert.equal(OWN_CLOUD_REDIRECT, "manual");
	// It is up, only quiet: a new job is held for it and offered to it, and so is the second try of one that stalled.
	site([space()], { ...spaceOf(ANA), ...can(SPACE, "llm_gemma270m") });
	await dispatchBrowserJob({ userId: ANA, tool: "editor_state", args: {}, claimTimeoutMs: 0 });
	await settled();
	assert.deepEqual([(db.tables.mcp_jobs[0].args as Row).__instanceId, call(2)], [SPACE, anas]);
	assert.equal(seconds(rowOf(SPACE).reached_at), 0);
	site([space()], { ...spaceOf(ANA), ...can(SPACE, "llm_gemma270m"), mcp_jobs: [job({ user_id: ANA, status: "running", instance_id: SPACE, claimed_by: SPACE, updated_at: ago(7200) })] });
	await sweepStalledJobs(getServiceSupabase());
	await settled();
	assert.deepEqual([(db.tables.mcp_jobs[1].args as Row).__instanceId, call()], [SPACE, anas]);

	// A HighLevel workflow's Space: its connection's sign-in, for the jobs stamped for it.
	const flow = quiet(FLOW_SPACE, { provider: "hf_space", control_url: null, ...EDITOR });
	const backends = [await sealedConnection("huggingface", { machine: FLOW_SPACE, spaceUrl: "https://agency-worker.hf.space", space: "agency/worker" }, { key: "hf_agency" })];
	site([flow], { ghl_workflow_backends: backends, mcp_jobs: [job({ tool: "editor_state", args: workflowMachineArgs(FLOW_SPACE, BOB) })] });
	assert.deepEqual(await pass(), [FLOW_SPACE]);
	assert.deepEqual(call(), ["https://agency-worker.hf.space/control/wake", `Bearer key-${FLOW_SPACE}`, "spaces-jwt=pass-for-agency", OWN_CLOUD_REDIRECT]);
	// The connection is gone: nothing is called, and nothing is known about the machine.
	site([flow], { mcp_jobs: [job({ tool: "editor_state", args: workflowMachineArgs(FLOW_SPACE, BOB) })] });
	assert.deepEqual([await pass(), rowOf(FLOW_SPACE).status], [[], "ready"]);
});

test("a Space whose address or pass cannot be had is not called, and keeps no other call waiting", async () => {
	const flow = quiet(FLOW_SPACE, { provider: "hf_space", control_url: null, ...EDITOR });
	site([flow, quiet("clore-1")], { mcp_jobs: [job({ tool: "editor_state", args: workflowMachineArgs(FLOW_SPACE, BOB) }), job()] });
	broken = (_method, table) => table === "ghl_workflow_backends";
	assert.deepEqual(await pass(), ["clore-1"]);
	assert.deepEqual([seconds(rowOf(FLOW_SPACE).quiet_until), rowOf(FLOW_SPACE).status], [180, "ready"], "nothing is known about it");

	// Hers is switched off, and she uses the one Bob lent her: a call to hers does not go to his.
	const bobs = `hfspace-${BOB}`;
	const [hers] = spaceOf(ANA).own_cloud_connections;
	site([space(), space({ instance_id: bobs, dedicated_user_id: BOB, control_token: `key-${bobs}` })], {
		...spaceOf(BOB),
		own_cloud_connections: [{ ...hers, enabled: false }, { ...hers, user_id: BOB, instance_id: bobs, wake_url: "https://bob-worker.hf.space" }],
		user_key_shares: [{ owner_id: BOB, user_id: ANA, provider: "huggingface", in_use: true, share_space: true }],
	});
	assert.deepEqual([await offerTo(asMachine(rowOf(SPACE), {}), null), callsTo()], [{ instanceId: SPACE, outcome: "refused" }, []]);

	const { own_cloud_connections, ...signIn } = spaceOf(ANA);
	site([space()], { ...signIn, own_cloud_connections: [{ ...own_cloud_connections[0], wake_url: "https://ana-other.hf.space" }] });
	there["huggingface.co"] = async (request) => {
		await new Promise((done) => setTimeout(done, 100));
		return hub(request);
	};
	assert.deepEqual(await offerTo(asMachine(rowOf(SPACE), {}), null, fetch, 30), { instanceId: SPACE, outcome: "refused" });
	await settled();
	assert.deepEqual([callsTo(), hubAsked.length > 0], [[], true]);
});

test("a job held for a quiet Space wakes it, so the hold does not run out unseen", async () => {
	const held = (since: number) => job({ id: "held", user_id: ANA, tool: "editor_state", args: holdArgs({}, SPACE, Date.now() - since * 1000), created_at: ago(since), updated_at: ago(since) });
	site([space()], { ...spaceOf(ANA), ...can(SPACE, "llm_gemma270m"), mcp_jobs: [held(30)] });
	assert.deepEqual(await pass(), [SPACE]);
	const { body } = await ask(SPACE);
	assert.deepEqual([(body.users as Row[]).map((u) => u.userId), "quietMs" in body], [[ANA], false]);
	// What happens to one that its machine leaves alone (lib/fleet/own-cloud.ts OWN_CLOUD_UNCLAIMED_MS).
	site([space()], { ...spaceOf(ANA), mcp_jobs: [held(601)] });
	assert.equal((await sweepOwnCloudHolds(getServiceSupabase())).released, 1);
});

test("a picture search stays in line for the person's own machine, which may ask a minute later", async () => {
	const { dropUnclaimedJob } = await import("../lib/media/search/visual-runner");
	const search = { user_id: ANA, tool: "source_search_vision" };
	site([], { mcp_jobs: [job({ ...search, id: "held", args: holdArgs({}, `runpod-${ANA}`, Date.now()) }), job({ ...search, id: "anybody" })] });
	assert.equal(await dropUnclaimedJob(getServiceSupabase(), "held", "nobody took it"), false);
	assert.equal(await dropUnclaimedJob(getServiceSupabase(), "anybody", "nobody took it"), true);
	assert.deepEqual(db.tables.mcp_jobs.map((j) => [j.id, j.status, j.error ?? null]), [["held", "pending", null], ["anybody", "error", "nobody took it"]]);
});

test("a Space found asleep is down again, and the next pass has its host start it", async () => {
	const sweep = async () => (await sweepOwnCloudHolds(getServiceSupabase())).woken;
	const up = async () => ownCloudMachineUp((await loadMachines(getServiceSupabase()))[0], Date.now());
	site([space()], { ...spaceOf(ANA), mcp_jobs: [job({ user_id: ANA, tool: "editor_state", args: holdArgs({}, SPACE, Date.now() - 60_000) })] });
	there["ana-worker.hf.space"] = () => new Response("<html>This Space is sleeping</html>", { headers: { "content-type": "text/html" } });
	assert.deepEqual([await up(), await sweep()], [true, 0]);
	assert.deepEqual(await pass(), [SPACE, SPACE], "called twice");
	assert.deepEqual([await up(), await sweep()], [false, 1]);
	assert.ok(hubAsked.includes("POST /api/spaces/ana/worker/restart"), hubAsked.join(", "));
	// One that only gave no answer would hear of the job from this. Once it must have asked by itself, it is left alone.
	assert.deepEqual(await pass(), [SPACE]);
	rowOf(SPACE).last_seen_at = ago(310);
	assert.deepEqual(await pass(), []);
});

test("a free Space can fall asleep: it is called once in the minutes after its start, then only for a job", async () => {
	const idle = async (up: number) => {
		site([space({ last_seen_at: ago(20), quiet_until: null, reached_at: null })], spaceOf(ANA));
		assert.equal((await ask(SPACE, { quiet: "1", up: String(up) })).body.quietMs, 60_000);
		await settled();
		return callsTo();
	};
	assert.deepEqual([await idle(3600), await idle(30), await idle(90)], [[], [SPACE], []]);
	site([space()], spaceOf(ANA));
	assert.deepEqual([await pass(), hubAsked], [[], []]);
});

// ─── The claim (v2) ──────────────────────────────────────────────────────────

test("the claim tells an idle machine to be quiet by the same rules, at once", async () => {
	site([quiet("clore-1", { last_seen_at: ago(290), quiet_until: ahead(10) })]);
	assert.deepEqual(await claim("clore-1"), { v2: true, runnerKind: "salad_transcribe", lanes: ["transcribe"], jobs: [], quietMs: 300_000 });
	assert.equal(asked.filter((r) => r.endsWith("claim_mcp_jobs_v2")).length, 1, "it looks once: the request is not held open");
	assert.deepEqual([seconds(rowOf("clore-1").quiet_until), seconds(rowOf("clore-1").last_seen_at)], [300, 0]);

	const held = { waitMs: 0, quiet: true, up: 3600 };
	const dead = job({ status: "running", instance_id: "clore-gone", started_at: ago(600), created_at: ago(700), updated_at: ago(300) });
	const others = (many: number, tool = "source_transcribe") => Array.from({ length: many }, () => job({ tool, args: { __instanceId: "clore-9" } }));
	for (const [why, body, over, jobs, unread] of [
		["it did not ask to be", { waitMs: 0 }, {}, []],
		["it does not say since when it runs", { waitMs: 0, quiet: true }, {}, []],
		["it is being ended", held, { status: "draining" }, []],
		["a job is in a tab's first seconds, which the claim does not see", held, {}, [job({ created_at: ago(3) })]],
		["the claim left a job to somebody else for now", held, {}, [job()]],
		["work of a machine that is gone", held, {}, [dead]],
		["one for it, touched after many that are not", held, {}, [...others(500), job({ created_at: ago(3), updated_at: ago(3) })]],
		["the waiting jobs could not be read", held, {}, [], (query) => query.includes("tab_only")],
		["nor those of its kind whole", held, {}, others(1), (query) => query.includes("id=in.")],
		["nor the running ones", held, {}, [], (query) => query.includes("status=eq.running")],
	] as Array<[string, Row, Row, Row[], ((query: string) => boolean)?]>) {
		site([quiet("clore-1", { quiet_until: ahead(10), ...over })], { mcp_jobs: jobs });
		if (unread) broken = (_method, table, _body, query) => table === "mcp_jobs" && unread(query);
		assert.equal("quietMs" in (await claim("clore-1", body)), false, why);
		// An earlier quiet is over all the same.
		assert.deepEqual([rowOf("clore-1").quiet_until, seconds(rowOf("clore-1").last_seen_at)], [null, 0], why);
	}
	for (const mcp_jobs of [[job({ tool: "editor_state" }), ...others(1), job({ args: { __tabOnly: true } })], others(501)]) {
		site([machine("clore-1")], { mcp_jobs });
		assert.equal((await claim("clore-1")).quietMs, 300_000, "nothing here is for it");
	}
	await settled();
});

// ─── Whose plan, and an edit that is open ────────────────────────────────────

/** Plans count in here, as they do on a site that sets nothing. */
async function plansCount(work: () => Promise<void>): Promise<void> {
	process.env.ENTITLEMENTS_ENFORCE = "1";
	clearEntitlementsCache();
	try {
		await work();
		await settled();
	} finally {
		process.env.ENTITLEMENTS_ENFORCE = "0";
		clearEntitlementsCache();
		setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
	}
}
/** Bob's plan. A person without a row has none. */
const planOf = (...features: string[]): Record<string, Row[]> => ({ user_entitlements: [{ user_id: BOB, features, permanent_features: [], max_storage_bytes: 1 }] });

/** Whom a job calls when it is written, whom the pass calls for it later, and whether `id` may be quiet while it waits. */
async function callsFor(machines: () => Row[], more: Record<string, Row[]>, over: Row, id: string): Promise<{ written: string[]; later: string[]; quiet: boolean }> {
	const seen = async (rows: Row[]) => {
		clearEntitlementsCache();
		forgetOwnKeyGate();
		site(machines(), { ...more, mcp_jobs: rows });
	};
	const fresh = job({ ...over, created_at: ago(0), updated_at: ago(0) });
	await seen([fresh]);
	await offerJobNow({ id: String(fresh.id), tool: String(fresh.tool), userId: String(fresh.user_id), args: fresh.args as Row });
	await settled();
	const written = callsTo().sort();
	await seen([job(over)]);
	const later = await pass();
	await seen([job(over)]);
	const { body } = await ask(id);
	await settled();
	return { written, later, quiet: "quietMs" in body };
}

test("a job that no machine but the person's own would be given calls no other, and keeps none asking", async () => {
	const shared = () => [quiet("clore-1"), quiet("clore-2", EDITOR)];
	const nobody = { written: [], later: [], quiet: true };
	const both = { written: ["clore-1", "clore-2"], later: ["clore-1", "clore-2"], quiet: false };
	await plansCount(async () => {
		// The tab of a person without a plan closed over a file: it waits for their next one, however long.
		assert.deepEqual(await callsFor(shared, {}, {}, "clore-1"), nobody);
		assert.deepEqual(await callsFor(shared, {}, { tool: "editor_state" }, "clore-2"), nobody);
		assert.deepEqual(await callsFor(shared, planOf("cloud_compute"), {}, "clore-1"), both);
		// Their own machine, with no plan: only that one.
		const own = () => [...shared(), quiet("clore-own", { ...OWN_POD, provider: "own_gpu", image_tag: OWN_GPU_IMAGE_TAG, image_family: null, llm_tier: null })];
		assert.deepEqual(await callsFor(own, {}, { tool: "editor_animate_scene" }, "clore-1"), { written: ["clore-own"], later: ["clore-own"], quiet: true });
		const pod = () => [...shared(), quiet("clore-pod", OWN_POD)];
		assert.deepEqual(await callsFor(pod, {}, { tool: "editor_state" }, "clore-2"), { written: ["clore-pod"], later: ["clore-pod"], quiet: true });
		// What they pay for with a credit counts, and calling a machine spends none.
		const onCredit = { args: { __trial: true, __workerOnly: true, provider: "local", fileId: "f1" } };
		const offeredToTab = { tool: "media_understand", args: { __trial: true, __browserIndex: true, question: "What is in it?" } };
		assert.deepEqual((await callsFor(shared, {}, offeredToTab, "clore-2")).later, ["clore-2"]);
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, freeCloudCredits: false });
		assert.deepEqual(await callsFor(shared, {}, offeredToTab, "clore-2"), nobody);
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, freeCloudCredits: true });
		assert.deepEqual([(await callsFor(shared, {}, onCredit, "clore-1")).written, (await callsFor(shared, {}, onCredit, "clore-1")).later], [both.written, both.later]);
		site(shared(), { mcp_jobs: [job(onCredit)] });
		await pass();
		const spends = () => asked.filter((line) => line.includes("consume_")).length;
		assert.equal(spends(), 0);
		await ask("clore-1");
		assert.equal(spends(), 1, "the machine that asks spends it: the look did not count as paid");
		// Only a machine runs this one, so a machine's ask is what ends it, with the reason.
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, freeCloudCredits: false });
		const comfy = { image_tag: "sha-1", image_family: "ai-image-video" };
		site([quiet("clore-3", comfy)], { mcp_jobs: [job({ tool: "editor_animate_scene" })] });
		assert.deepEqual(await pass(), ["clore-3"]);
		await ask("clore-3");
		assert.match(String(db.tables.mcp_jobs[0].error), /^upgrade_required:comfy/);
		assert.equal((await ask("clore-3")).body.quietMs, 300_000);
		// A site that does no such work on its machines, whatever the plan.
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, backend: false });
		assert.deepEqual(await callsFor(shared, planOf("cloud_compute"), {}, "clore-1"), nobody);
	});
	// The person's own machine is up and works at something else: the job waits for that one.
	const gpu = (over: Row = {}) => machine("clore-own", { provider: "own_gpu", dedicated_user_id: BOB, image_tag: OWN_GPU_IMAGE_TAG, image_family: null, ...over });
	const comfies = (own: Row) => () => [quiet("clore-3", { image_tag: "sha-1", image_family: "ai-image-video" }), own];
	assert.deepEqual(await callsFor(comfies(gpu()), {}, { tool: "editor_upscale_video" }, "clore-3"), { written: ["clore-own"], later: [], quiet: true });
	assert.deepEqual(await callsFor(comfies(gpu({ last_seen_at: ago(600) })), {}, { tool: "editor_upscale_video" }, "clore-3"), { written: ["clore-3"], later: ["clore-3"], quiet: false });
	await settled();
});

test("a job that no plan covers and only a machine can run is ended at once, though the one that is up is no good for it and rests", async () => {
	const light = () => [quiet("clore-1", { ...EDITOR, llm_tier: "gemma270m" })];
	const ideas = (over: Row = {}) => job({ id: "ideas", tool: "clip_generate_ideas", args: { fileId: "f1", __workerOnly: true }, created_at: ago(1), updated_at: ago(1), ...over });
	const own = (over: Row = {}) => machine("clore-own", { ...OWN_POD, ...over });
	const rowIs = () => String(db.tables.mcp_jobs[0].error ?? db.tables.mcp_jobs[0].status);
	/** What became of the job, by an offer and by a pass, and who was called. */
	const becomes = async (machines: () => Row[], more: Record<string, Row[]> = {}, over: Row = {}) => {
		const ends: string[] = [];
		for (const how of ["offer", "pass"]) {
			clearEntitlementsCache();
			site(machines(), { ...more, mcp_jobs: [ideas(over)] });
			const row = db.tables.mcp_jobs[0];
			if (how === "offer") await offerJobNow({ id: String(row.id), tool: String(row.tool), userId: BOB, args: row.args as Row });
			else await pass();
			await settled();
			ends.push(`${rowIs().split(":")[0]} ${callsTo().join()}`.trim());
		}
		return ends;
	};
	const both = (what: string) => [what, what];
	await plansCount(async () => {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, freeCloudCredits: false });
		assert.deepEqual(await becomes(light), both("upgrade_required"));
		assert.match(rowIs(), /^upgrade_required:cloud_compute: /);
		// An editor that is kept for somebody else reads his jobs too, and may do none of them.
		assert.deepEqual(await becomes(() => [quiet("clore-1", { ...EDITOR, enabled: false })]), both("upgrade_required"));
		// It waits when his plan covers it, his own machine is up for it, it names a machine, a tab could run it, or it is a workflow's.
		assert.deepEqual(await becomes(light, planOf("cloud_compute")), both("pending"));
		assert.deepEqual(await becomes(() => [...light(), own()]), ["pending clore-own", "pending"]);
		for (const no of [{ last_seen_at: ago(600) }, { enabled: false }, OWN_SPACE]) assert.deepEqual(await becomes(() => [...light(), own(no)]), both("upgrade_required"), JSON.stringify(no));
		assert.deepEqual(await becomes(light, {}, { args: { fileId: "f1", __workerOnly: true, __instanceId: "clore-9" } }), both("pending"));
		assert.deepEqual(await becomes(light, {}, { args: { fileId: "f1" }, created_at: ago(60) }), both("pending"));
		assert.ok(!asked.some((line) => line.includes("user_entitlements")), "a pass does not read his plan for that one");
		assert.deepEqual(await becomes(light, {}, { args: { ...STAMPED, fileId: "f1" } }), both("pending"));
		// Nobody's ask would end it: one that does other work, somebody's own, one that is gone, and one of a workflow's.
		// His own does not either, and he has no other here: it waits for whoever comes, as before.
		const other = quiet("clore-1");
		const anas = quiet("clore-2", { ...OWN_POD, dedicated_user_id: ANA });
		const gone = quiet("clore-3", { ...EDITOR, status: "unhealthy", quiet_until: null, last_seen_at: ago(60), llm_tier: "gemma270m" });
		const bobs = quiet("clore-4", OWN_SPACE);
		for (const none of [[other], [anas], [other, anas], [bobs], [other, bobs], [gone], [quiet(`${POOL}-1`, EDITOR)]]) {
			for (const end of await becomes(() => structuredClone(none))) assert.equal(end.split(" ")[0], "pending", JSON.stringify(none));
		}
		// This site runs no such work on its machines, whatever his plan.
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, backend: false });
		assert.deepEqual(await becomes(light, planOf("cloud_compute")), both("backend_off"));
	});
	// Plans do not count here: nothing is ended.
	assert.deepEqual(await becomes(light), both("pending"));
});

test("a HighLevel workflow's job goes by its stamp, whatever plan its person has", async () => {
	const pool = `${POOL}-1`;
	await plansCount(async () => {
		const flow = { tool: "source_transcribe", args: STAMPED };
		const found = await callsFor(() => [quiet(pool, EDITOR), quiet("clore-1")], {}, flow, pool);
		assert.deepEqual(found, { written: [pool], later: [pool], quiet: false });
		assert.deepEqual((await callsFor(() => [quiet(pool, EDITOR), quiet("clore-1")], {}, flow, "clore-1")).quiet, true);
		// What the machine writes with its own models calls it at once too, one with a graphics card or a Space without.
		const card = () => [quiet(pool, EDITOR), quiet("clore-1")];
		const cpu = () => [quiet(FLOW_SPACE, { ...EDITOR, provider: "hf_space", control_url: null, llm_tier: "gemma270m" }), quiet("clore-1", EDITOR)];
		const connection = { ghl_workflow_backends: [await sealedConnection("huggingface", { machine: FLOW_SPACE, spaceUrl: "https://agency-worker.hf.space", space: "agency/worker" }, { key: "hf_agency" })] };
		const forSpace = workflowMachineArgs(FLOW_SPACE, BOB) as Row;
		for (const [tool, more] of [["generate_social_meta", { __ownMachineLanguage: true, queueItemId: "q1" }], ["clip_generate_ideas", { __ownMachineLanguage: true, fileId: "f1" }], ["translate", { text: "Hello", source: "en", languages: ["es"] }]] as const) {
			assert.deepEqual(await callsFor(card, {}, { tool, args: { ...STAMPED, ...more } }, pool), { written: [pool], later: [pool], quiet: false }, tool);
			assert.deepEqual(await callsFor(cpu, connection, { tool, args: { ...forSpace, ...more } }, FLOW_SPACE), { written: [FLOW_SPACE], later: [FLOW_SPACE], quiet: false }, `${tool} on a Space`);
			assert.equal((await callsFor(cpu, connection, { tool, args: { ...forSpace, ...more } }, "clore-1")).quiet, true, `${tool} keeps no other machine asking`);
		}
		// With no machine at all, as on a site without its own, its first one is started. Nobody else's job starts any.
		const first = workflowMachineArgs(POOL.replace("co1", "co2"), BOB) as Row;
		for (const args of [first, {}]) {
			site([]);
			await offerJobNow({ id: "first", tool: "source_transcribe", userId: BOB, args });
			assert.equal(asked.includes("GET ghl_workflow_backends"), args === first);
		}
	});
});

test("a job for a page that is open calls no machine: the page asks by itself", async () => {
	const editors = () => [quiet("clore-1", EDITOR), quiet("clore-2", { ...EDITOR, llm_tier: "gemma270m" })];
	const nobody = { written: [], later: [], quiet: true };
	const both = { written: ["clore-1", "clore-2"], later: ["clore-1", "clore-2"], quiet: false };
	const open = { __sessionId: "s1", __deviceId: "tab-1" };
	assert.deepEqual(await callsFor(editors, {}, { tool: "editor_set_text", args: open }, "clore-1"), nobody);
	assert.deepEqual(await callsFor(editors, {}, { tool: "editor_set_text", args: { __deviceId: "tab-1", __workerOnly: true } }, "clore-1"), nobody);
	// The page went away, and the relay took its name off: a machine opens the edit again (lib/mcp/relay.ts).
	assert.deepEqual(await callsFor(editors, {}, { tool: "editor_set_text", args: { __sessionId: "s1" } }, "clore-1"), both);
	// Work in the background is not held to a page.
	assert.deepEqual((await callsFor(editors, {}, { tool: "template_render_video", args: { ...open, __background: true } }, "clore-1")).written, both.written);
	// A graphic saved from an edit that was put away: the tab's tool, for the machine that opens the edit.
	assert.deepEqual(await callsFor(editors, {}, { tool: "template_component_save", args: { __sessionId: "s1" } }, "clore-1"), both);
	for (const args of [{}, open, { __sessionId: "s1", __tabOnly: true }]) assert.deepEqual(await callsFor(editors, {}, { tool: "template_component_save", args }, "clore-1"), nobody, JSON.stringify(args));
	// Whatever a machine of the site's waits for calls one when it is written.
	const tools = [...new Set([...COMFY_PENDING_TOOLS, ...VISION_PENDING_TOOLS, ...BROWSER_EDITOR_LLM_TOOLS, ...BROWSER_EDITOR_NAMED_EDIT_TOOLS, ...BROWSER_EDITOR_SESSION_TOOLS, ...SALAD_TRANSCRIBE_TOOLS, "editor_state"])];
	const kinds = [{}, VISION, EDITOR, { ...EDITOR, llm_tier: "gemma270m" }, { image_tag: "sha-1", image_family: "ai-image-video" }];
	for (const args of [{}, { __sessionId: "s1" }, { __workerOnly: true }, { __background: true }]) {
		const waited = tools.filter((tool) => kinds.some((kind) => waitsFor(asMachine(machine("clore-1", kind), {}), job({ tool, args }), Date.now())));
		assert.deepEqual(waited.filter((tool) => kindsToOffer(tool, args).length === 0), [], JSON.stringify(args));
	}
	await settled();
});

test("a job held for the person's own machine is not refused for want of a plan when one of the site's asks first", async () => {
	const talk = (over: Row = {}) => job({ id: "talk", user_id: ANA, args: { fileId: "f1", __workerOnly: true, __instanceId: SPACE }, ...over });
	const row = () => [db.tables.mcp_jobs[0].status, String(db.tables.mcp_jobs[0].error ?? "").split(":")[0]];
	const world = (over: Row = {}) =>
		site([machine("clore-1"), machine("clore-2", EDITOR), space({ quiet_until: null, last_seen_at: ago(5) })], { ...spaceOf(ANA), ...can("clore-2", "stt_whisper", "webgpu_adapter", "llm_qwen9b"), mcp_jobs: [talk(over)] });
	const given = (body: Row) => ((body.users ?? []) as Row[]).map((u) => u.userId);
	await plansCount(async () => {
		// With no plan and no credit left, and with a credit that only the site's own machines cost.
		for (const freeCloudCredits of [false, true]) {
			setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, freeCloudCredits });
			world(freeCloudCredits ? { args: { ...(talk().args as Row), __trial: true } } : {});
			for (const id of ["clore-1", "clore-2"]) {
				const { body } = await ask(id);
				assert.deepEqual([body.transcribeJobs ?? [], given(body)], [[], []], id);
			}
			assert.deepEqual([row(), asked.filter((line) => line.includes("consume_"))], [["pending", ""], []]);
			assert.deepEqual(given((await ask(SPACE)).body), [ANA]);
		}
		// One that names nobody's machine is theirs to refuse, as before.
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, freeCloudCredits: false });
		world({ args: { fileId: "f1", __workerOnly: true } });
		await ask("clore-1");
		assert.deepEqual(row(), ["error", "upgrade_required"]);
	});
});

test("new work is seen past any number of jobs that no machine is given", async () => {
	const left = (many: number, tool: string, user = BOB) => Array.from({ length: many }, () => job({ tool, user_id: user, created_at: ago(86_400), updated_at: ago(86_400) }));
	const paid = { user_entitlements: [{ user_id: ANA, features: ["cloud_compute", "comfy"], permanent_features: [], max_storage_bytes: 1 }] };
	await plansCount(async () => {
		for (const [on, tool, many] of [
			[{}, "source_transcribe", 100],
			[EDITOR, "editor_state", 100],
			[EDITOR, "template_render_video", 100],
			[{ image_tag: null, image_family: null }, "source_transcribe", 200],
		] as Array<[Row, string, number]>) {
			clearEntitlementsCache();
			site([machine("clore-1", on)], { ...paid, mcp_jobs: left(many, tool), ...can("clore-1", "stt_whisper", "webgpu_adapter", "llm_qwen9b") });
			assert.equal((await ask("clore-1")).body.quietMs, 300_000, `${tool}: none of them is for it`);
			const fresh = job({ id: "new", tool, user_id: ANA });
			db.tables.mcp_jobs.push(fresh);
			brought = new Set();
			const { body } = await ask("clore-1");
			assert.deepEqual([brought.has("new"), "quietMs" in body], [true, false], tool);
		}
	});
	// The pass calls nobody for a job older than any machine's quiet: they knew of it when they went quiet, or ask for it soon.
	const touched = async (seconds: number) => {
		site([quiet("clore-1")], { mcp_jobs: [job({ created_at: ago(86_400), updated_at: ago(seconds) })] });
		return await pass();
	};
	assert.deepEqual([await touched(590), await touched(610)], [["clore-1"], []]);
	// A person's own machine reads that person's jobs alone, wherever in the line they are.
	const mine = job({ id: "mine", tool: "editor_state", created_at: ago(50_000), updated_at: ago(50_000) });
	const newer = Array.from({ length: 150 }, () => job({ tool: "editor_state", user_id: ANA }));
	site([machine("clore-pod", OWN_POD)], { mcp_jobs: [...left(150, "editor_state", ANA), mine, ...newer], ...can("clore-pod", "webgpu_adapter") });
	const { body } = await ask("clore-pod");
	assert.deepEqual([[...brought], "quietMs" in body], [["mine"], false]);
	// A Space that HighLevel workflows run on is a person's kind of machine, and nobody's: it is given what is stamped for it.
	const stamped = job({ id: "step", args: workflowMachineArgs(FLOW_SPACE, BOB) });
	site([machine(FLOW_SPACE, { provider: "hf_space", control_url: null, ...EDITOR })], { mcp_jobs: [job(), stamped], ...can(FLOW_SPACE, "stt_whisper") });
	const flow = (await ask(FLOW_SPACE)).body;
	assert.deepEqual([(flow.users as Row[]).map((u) => [u.userId, u.pendingCount]), "quietMs" in flow], [[[BOB, 1]], false]);
	await settled();
});

// ─── A database that was not updated yet ─────────────────────────────────────

test("without the two columns no machine is told to be quiet, and nothing else changes", async () => {
	before = true;
	try {
		site([machine("clore-1")]);
		assert.equal("quietMs" in (await ask("clore-1")).body, false);
		assert.equal("quietMs" in (await claim("clore-1", { waitMs: 0, quiet: true, up: 3600 })), false);
		assert.ok(!asked.some((r) => r.startsWith("PATCH")), "nothing is written that it has no place for");

		site([machine("clore-1")], { mcp_jobs: [job({ id: "waits" })] });
		assert.deepEqual([await pass(), asked], [[], NO_QUIET_ONE]);
		assert.deepEqual(((await ask("clore-1")).body.transcribeJobs as Row[]).map((j) => j.jobId), ["waits"]);
		asked = [];
		assert.deepEqual((await offerJobNow({ id: "new", tool: "source_transcribe", userId: BOB, args: {} })).map((o) => o.outcome), ["received"]);
		assert.ok(!asked.some((r) => r.startsWith("PATCH")), "that it answered is not written either");
		assert.equal((await loadMachines(getServiceSupabase()))[0].lastSeenAt, Date.parse(String(rowOf("clore-1").last_seen_at)));

		there["clore-1.test"] = () => Promise.reject(new Error("connect ECONNREFUSED"));
		await offerJobNow({ id: "new", tool: "source_transcribe", userId: BOB, args: {} });
		assert.equal(rowOf("clore-1").status, "unhealthy");
		assert.equal(rowOf("clore-1").notes, "did not answer a job offer for source_transcribe (new)");
	} finally {
		before = false;
	}
});

// ─── What else the next ask brings a machine ─────────────────────────────────

test("a download asked for reaches a quiet machine at once, and visits no Space that is asleep", async () => {
	process.env.LIVESTREAM_ADMIN_EMAIL = "support@app.test";
	const { getTool } = await import("../lib/mcp/registry");
	const { prefetchMachine } = await import("../lib/fleet/ops");
	const more = { ...spaceOf(ANA), users: [{ id: BOB, email: "support@app.test" }] };
	const wanted = () => db.tables.machine_capabilities.filter((c) => c.feature === "prefetch_wanted").map((c) => c.instance_id);
	const calls = () => called.map((c) => c.url.replace("https://", "")).sort();
	const askAll = async (...machines: Row[]) => {
		site(machines, more);
		await getTool("worker_prefetch")?.handler?.({ bundle: "realesrgan" }, { userId: BOB, supabase: getServiceSupabase() });
		await settled();
		assert.equal(wanted().length, machines.length);
		return calls();
	};
	// The call that starts a download does so on a quiet machine too.
	assert.deepEqual(await askAll(quiet("clore-1"), space()), ["ana-worker.hf.space/control/wake", "clore-1.test/control/prefetch"]);
	assert.deepEqual(await askAll(space({ quiet_until: null, last_seen_at: ago(3600) })), []);
	assert.deepEqual(await askAll(space({ quiet_until: null, last_seen_at: ago(5) })), [], "one that is not quiet asks in a moment");

	site([space()], more);
	await assert.rejects(prefetchMachine(SPACE, "realesrgan"), /no control url/);
	assert.deepEqual([wanted(), calls()], [[SPACE], ["ana-worker.hf.space/control/wake"]]);
	delete process.env.LIVESTREAM_ADMIN_EMAIL;
});

test("a chat question, and a transcription whose tab closes, call a quiet machine that may run them", async () => {
	const plan = { user_entitlements: [{ user_id: ANA, features: ["cloud_compute"], permanent_features: [], max_storage_bytes: 1 }] };
	const jobsCalledFor = () => called.filter((c) => c.url.endsWith("/control/wake")).map((c) => [c.machine, c.body.jobId, c.body.tool]);

	site([quiet("clore-1", EDITOR)], { ...plan, ...can("clore-1", "llm_qwen9b") });
	const { POST: askDirector } = await import("../app/api/ai-director/ask/route");
	const asked = await callRoute(askDirector, "/api/ai-director/ask", { method: "POST", userId: ANA, body: { prompt: "What is this about?" } });
	await settled();
	assert.deepEqual([asked.status, asked.json.engine], [200, "qwen9b"], JSON.stringify(asked.json));
	// Once to make sure that it is there, for the question is given to it by name, and once for the question.
	assert.deepEqual(jobsCalledFor(), [["clore-1", undefined, undefined], ["clore-1", asked.json.jobId, "director_ask"]]);

	const { POST: handOff } = await import("../app/api/transcribe-handoff/route");
	const release = async (more: Record<string, Row[]>, ...own: Row[]) => {
		site([quiet("clore-1", { image_tag: "transcribe", image_family: "transcribe" }), ...own], {
			mcp_jobs: [job({ id: "talk", user_id: ANA, status: "running", args: { fileId: "f1" } })],
			...more,
		});
		const { status, json } = await callRoute(handOff, "/api/transcribe-handoff", { method: "POST", userId: ANA, body: { action: "release", jobId: "talk" } });
		await settled();
		assert.deepEqual([status, json, db.tables.mcp_jobs[0].status], [200, { ok: true }, "pending"]);
		return jobsCalledFor();
	};
	assert.deepEqual(await release(plan), [["clore-1", "talk", "source_transcribe"]]);
	process.env.ENTITLEMENTS_ENFORCE = "1";
	clearEntitlementsCache();
	try {
		const free = { user_entitlements: [{ ...plan.user_entitlements[0], features: [] }] };
		assert.deepEqual(await release(free), [], "without a plan for it, the job waits for the person's next tab");
		clearEntitlementsCache();
		assert.deepEqual(await release({ ...free, ...spaceOf(ANA) }, space()), [[SPACE, "talk", "source_transcribe"]], "or for a machine of their own, which takes it");
	} finally {
		process.env.ENTITLEMENTS_ENFORCE = "0";
		clearEntitlementsCache();
	}
});

test("a paused job that is resumed calls a quiet machine that may run it", async () => {
	const { resumeAllOwnedMcpJobs, resumeOwnedMcpJob } = await import("../lib/mcp/job-pause");
	const held = (id: string, over: Row = {}) => job({ id, status: "paused", created_at: ago(7200), updated_at: ago(3600), ...over });
	site([quiet("clore-writes"), quiet("clore-sees", VISION)], { mcp_jobs: [held("talk"), held("look", { tool: "media_understand" }), held("ana's", { user_id: ANA })] });
	assert.equal(await resumeOwnedMcpJob(getServiceSupabase(), { userId: BOB, jobId: "ana's" }), null);
	await settled();
	assert.deepEqual(callsTo(), []);
	assert.deepEqual(await resumeOwnedMcpJob(getServiceSupabase(), { userId: BOB, jobId: "talk" }), { ok: true, jobId: "talk", status: "pending" });
	await settled();
	assert.deepEqual(called.map((c) => [c.machine, c.body.jobId]), [["clore-writes", "talk"]]);
	called = [];
	assert.deepEqual((await resumeAllOwnedMcpJobs(getServiceSupabase(), { userId: BOB })).jobIds, ["look"]);
	await settled();
	assert.deepEqual(callsTo().sort(), ["clore-sees", "clore-writes"], "the first job waits still, and nobody has asked for it");
});

test("a test job of support's calls the machine that it is for", async () => {
	const { runFleetTest } = await import("../lib/fleet/ops");
	site([quiet("clore-1"), quiet("clore-2")]);
	const { jobId } = await runFleetTest({ instanceId: "clore-2", kind: "transcribe", userId: BOB });
	await settled();
	assert.deepEqual(called.filter((c) => c.url.endsWith("/control/wake")).map((c) => [c.machine, c.body.jobId]), [["clore-2", jobId]]);
});

// ─── A machine that died while it was quiet ──────────────────────────────────

/** This site starts cloud workers: work is sent to its editors. */
async function withCloudWorker(work: () => Promise<void>): Promise<void> {
	const kept = { SALAD_FALLBACK_ENABLED: process.env.SALAD_FALLBACK_ENABLED, FLEET_ENABLED: process.env.FLEET_ENABLED };
	Object.assign(process.env, { SALAD_FALLBACK_ENABLED: "1", FLEET_ENABLED: "1" });
	try {
		await work();
		await settled();
	} finally {
		for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
}
const nobodyThere = () => {
	throw new TypeError("fetch failed");
};
/** Two of the site's editors, the first of them dead, both quiet unless told otherwise. */
const firstIsDead = (over: Row = {}, more: Record<string, Row[]> = {}) => {
	const { machine_capabilities: one } = can("clore-1", "llm_qwen9b");
	const { machine_capabilities: two } = can("clore-2", "llm_qwen9b");
	site([quiet("clore-1", { ...EDITOR, ...over }), quiet("clore-2", EDITOR)], { machine_capabilities: [...one, ...two], ...more });
	there["clore-1.test"] = nobodyThere;
};
const RENDER = { tool: "template_render_image", args: { preferContainer: true, __workerOnly: true, templateId: "0e000000-0000-4000-8000-000000000001" } };
/** The machine a job is named to, in both places. */
const namedTo = (row: Row = db.tables.mcp_jobs[0]) => [(row.args as Row).__instanceId ?? null, (row.args as Row).instanceId ?? null, row.instance_id ?? null];

test("a render sent after a quiet editor died goes to another one, and is refused at once where there is none", async () => {
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const send = (over: Partial<typeof RENDER> = {}) => dispatchBrowserJob({ userId: BOB, ...RENDER, ...over, claimTimeoutMs: 0, fileChecked: true });
	await withCloudWorker(async () => {
		firstIsDead();
		await send();
		await settled();
		assert.deepEqual(namedTo(), ["clore-2", "clore-2", "clore-2"]);
		// The dead one twice, then the other: whether it is there, and for the job.
		assert.deepEqual(called.map((c) => [c.machine, c.body.jobId]), [["clore-1", undefined], ["clore-1", undefined], ["clore-2", undefined], ["clore-2", db.tables.mcp_jobs[0].id]]);
		assert.deepEqual([rowOf("clore-1").status, rowOf("clore-2").status], ["unhealthy", "ready"]);
		// The next one is told apart without a call.
		called = [];
		await send();
		await settled();
		assert.deepEqual([...new Set(callsTo())], ["clore-2"]);

		firstIsDead();
		there["clore-2.test"] = nobodyThere;
		await assert.rejects(send(), /No cloud editor is online to run this/);
		assert.deepEqual(db.tables.mcp_jobs, [], "nothing waits for a machine that is gone");

		// One that is not quiet is not called first: it counts by its reports.
		site([machine("clore-1", EDITOR)], can("clore-1", "llm_qwen9b"));
		await send();
		await settled();
		const [row] = db.tables.mcp_jobs as Row[];
		assert.deepEqual(called.map((c) => c.body.jobId), [row.id]);
	});
});

test("a job named to a machine that is gone goes to any other, unless the work is that machine's", async () => {
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	// It died a few seconds ago, between two of its asks: nobody could know when the job was named to it.
	await withCloudWorker(async () => {
		firstIsDead({ quiet_until: null, last_seen_at: ago(5), contexts: 0 });
		await dispatchBrowserJob({ userId: BOB, ...RENDER, claimTimeoutMs: 0, fileChecked: true });
		await settled();
		const [row] = db.tables.mcp_jobs;
		assert.deepEqual([namedTo(), row.status, callsTo()], [[null, null, null], "pending", ["clore-1", "clore-2"]]);
		assert.equal((row.args as Row).templateId, RENDER.args.templateId, "the rest of it stays");
	});
	const waiting = (args: Row, over: Row = {}) => job({ id: "named", tool: "template_render_image", args: { __workerOnly: true, ...args }, instance_id: args.__instanceId, ...over });
	const offered = async (args: Row, over: Row = {}) => {
		const row = waiting(args, over);
		firstIsDead({}, { mcp_jobs: [row], ...spaceOf(ANA) });
		db.tables.worker_instances.push(space());
		there["ana-worker.hf.space"] = nobodyThere;
		await offerJobNow({ id: "named", tool: String(row.tool), userId: String(row.user_id), args: row.args as Row });
		await settled();
		return [namedTo()[0], [...new Set(callsTo())]];
	};
	assert.deepEqual(await offered({ __instanceId: "clore-1" }), [null, ["clore-1", "clore-2"]]);
	assert.deepEqual(await offered({ __instanceId: "clore-1" }, { status: "running" }), ["clore-1", ["clore-1"]], "somebody has it");
	// Support tests that very machine, an open edit lives on it, or it is the person's own.
	assert.deepEqual(await offered({ __instanceId: "clore-1", __pinHard: true }), ["clore-1", ["clore-1"]]);
	assert.deepEqual(await offered({ __instanceId: "clore-1", __sessionId: "s1" }), ["clore-1", ["clore-1"]]);
	assert.deepEqual(await offered({ __instanceId: SPACE }, { user_id: ANA }), [SPACE, [SPACE]]);

	// Named without a call, and found by the pass.
	firstIsDead({}, { mcp_jobs: [waiting({ __instanceId: "clore-1" })] });
	await pass();
	await settled();
	assert.deepEqual([namedTo(), [...new Set(callsTo())]], [[null, null, null], ["clore-1", "clore-2"]]);
});

test("work that is given to one machine, or that waits on whether one is up, makes sure of a quiet one first", async () => {
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const { routeAiLoadModel } = await import("../lib/mcp/ai-load-plan");
	const { completeQwen9Chat } = await import("../lib/fleet/qwen9-chat-run");
	const { POST: askDirector } = await import("../app/api/ai-director/ask/route");
	const send = (tool: string, args: Row) => dispatchBrowserJob({ userId: BOB, tool, args, handoff: true, claimTimeoutMs: 0, fileChecked: true });
	/** The calls that only ask whether a machine is there. */
	const madeSure = () => called.filter((c) => c.body.jobId === undefined).map((c) => c.machine);
	const bothGone = (more: Record<string, Row[]> = {}) => {
		firstIsDead({}, more);
		there["clore-2.test"] = nobodyThere;
	};

	// A model is loaded on the machine that the answer names.
	firstIsDead();
	const load = await routeAiLoadModel(BOB, { category: "llm", modelId: "qwen3.5-9b" });
	assert.equal(load.kind === "warm" && load.args.__instanceId, "clore-2", JSON.stringify(load));
	assert.deepEqual(madeSure(), ["clore-1", "clore-1", "clore-2"]);

	// The site's own chat with an editor's page.
	bothGone();
	await assert.rejects(completeQwen9Chat({ userId: BOB, messages: [{ role: "user", content: "Hello" }] }), /Qwen/);
	assert.deepEqual(db.tables.mcp_jobs, []);

	// The Director's own tab answers when no machine does, at once.
	const plan = { user_entitlements: [{ user_id: BOB, features: ["cloud_compute"], permanent_features: [], max_storage_bytes: 1 }] };
	bothGone(plan);
	const asked = await callRoute(askDirector, "/api/ai-director/ask", { method: "POST", userId: BOB, body: { prompt: "What is this about?" } });
	assert.deepEqual([asked.json, db.tables.mcp_jobs], [{ fallback: "qwen9b" }, []]);

	// Ideas and post texts: the person's tab, which keeps out of an editor's way, writes them; with no tab nothing can.
	const GB = 1024 ** 3;
	const tab = { user_id: BOB, topic: null, disconnected_at: null, last_seen_at: ago(1), recent_failures: null, capabilities: { isMobile: false, ready: ["llm:wllama:qwen3.5-4b"], budgetBytes: 6 * GB, loadedBytes: 3 * GB, llmBytes: 3 * GB, pressure: "ok" } };
	const write = () => send("generate_social_meta", { inline: true, transcript: "Hello.", provider: "url", fileId: "f1" });
	firstIsDead({}, { device_sessions: [tab] });
	await write();
	await settled();
	const leftToMachines = () => (db.tables.mcp_jobs.at(-1)?.args as Row).__workerOnly === true;
	assert.deepEqual([leftToMachines(), rowOf("clore-1").status, callsTo().includes("clore-2")], [true, "unhealthy", true]);
	bothGone({ device_sessions: [tab] });
	await write();
	await settled();
	assert.equal(leftToMachines(), false, "the tab may take it");
	assert.deepEqual(madeSure(), ["clore-1", "clore-1", "clore-2", "clore-2"]);
	await write();
	await settled();
	assert.equal(madeSure().length, 4, "they are known to be gone now");
	bothGone();
	await assert.rejects(write(), (e: Error & { status?: number }) => e.status === 503 && /queue_set_social_meta/.test(e.message));
	assert.deepEqual(db.tables.mcp_jobs, []);
	// With no tab and a machine of their own nothing hangs on whether an editor is there, and none is called to find out.
	firstIsDead({}, { own_cloud_connections: [{ user_id: BOB, host: "runpod", instance_id: "runpod-bob", enabled: true }] });
	await write();
	await settled();
	assert.deepEqual([db.tables.mcp_jobs.length, madeSure()], [1, []]);

	// A street interview, which any machine for it may take: how many could share its lines, or that there is none.
	const MEDIA = { image_tag: "sha-1", image_family: "ai-image-video" };
	const interview = () => send("editor_interview", { topic: "Pizza" });
	const boxes = (secondIsThere: boolean) => {
		site([quiet("clore-1", MEDIA), quiet("clore-2", MEDIA)], { machine_capabilities: ["clore-1", "clore-2"].flatMap((id) => can(id, "comfy_install").machine_capabilities) });
		there["clore-1.test"] = nobodyThere;
		if (!secondIsThere) there["clore-2.test"] = nobodyThere;
	};
	boxes(true);
	await interview();
	await settled();
	const [talk] = db.tables.mcp_jobs as Row[];
	assert.deepEqual([(talk.args as Row).__parallelBoxes, called.at(-1)?.machine, called.at(-1)?.body.jobId], [1, "clore-2", talk.id]);
	boxes(false);
	await assert.rejects(interview(), /none is online/);
	assert.deepEqual(db.tables.mcp_jobs, []);
});

test("without a plan for the site's machines, a render goes to the person's own machine first, if that can run it", async () => {
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const video = { tool: "template_render_video", args: { preferContainer: true, __workerOnly: true, templateId: RENDER.args.templateId } };
	const world = (more: Record<string, Row[]> = {}, own: Row = space({ quiet_until: null, last_seen_at: ago(5) }), ...features: string[]) => {
		const { machine_capabilities: ours } = can("clore-1", "llm_qwen9b", "tts_kokoro");
		const { machine_capabilities: theirs } = can(SPACE, "llm_gemma270m", ...features);
		site([machine("clore-1", EDITOR), own], { ...spaceOf(ANA), machine_capabilities: [...ours, ...theirs], ...more });
	};
	const send = async (args: Row = {}) => {
		await dispatchBrowserJob({ userId: ANA, tool: video.tool, args: { ...video.args, ...args }, claimTimeoutMs: 0, fileChecked: true });
		await settled();
		return namedTo()[0];
	};
	const withPlan = { user_entitlements: [{ user_id: ANA, features: ["cloud_compute"], permanent_features: [], max_storage_bytes: 1 }] };
	await withCloudWorker(() =>
		plansCount(async () => {
			world();
			assert.equal(await send(), SPACE);
			// Asleep: it is held for it and wakes it.
			clearEntitlementsCache();
			world({}, space({ quiet_until: null, last_seen_at: ago(7200) }));
			assert.deepEqual([await send(), typeof (db.tables.mcp_jobs[0].args as Row).__ownCloudSince], [SPACE, "number"]);
			// With a plan the site's editor has it, as before.
			clearEntitlementsCache();
			world(withPlan);
			assert.equal(await send(), "clore-1");
			// A narrated one goes only to a machine that has the voice.
			clearEntitlementsCache();
			world();
			assert.equal(await send({ narrateSlides: true }), "clore-1");
			world({}, undefined, "tts_kokoro");
			assert.equal(await send({ narrateSlides: true }), SPACE);
			// Somebody with no machine of their own: as before, for the plan to refuse or a credit to pay.
			world({ own_cloud_connections: [] });
			assert.equal(await send(), "clore-1");
		}),
	);
});
