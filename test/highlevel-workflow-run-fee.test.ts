/**
 * The price of a workflow run itself (integrations/highlevel-workflows/run-fee.ts): once, however many steps of this site
 * are in the run and whatever they run on, also on somebody's own machines and keys, written down when the first of them
 * has worked. From there it is charged like a paid step, beside the price of what a step used of this site.
 *
 * No network and no database: HighLevel is a function here, and the tables are in memory. The database functions of the
 * migration are played by helpers/paid-runs-db.ts; test/sql/run.sh checks them on a Postgres.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, test } from "node:test";
import { handleActionCall } from "../integrations/highlevel-workflows/actions";
import type { BackendRow } from "../integrations/highlevel-workflows/backends";
import { ACTIONS } from "../integrations/highlevel-workflows/catalog";
import { PAID_LIMITS } from "../integrations/highlevel-workflows/paid";
import { type PaidCharge, paidMonth } from "../integrations/highlevel-workflows/paid-store";
import { resumeFinishedRuns } from "../integrations/highlevel-workflows/resume";
import { countsForRun, loadRunPrice, runKeyOf } from "../integrations/highlevel-workflows/run-fee";
import { cancelPaidCharge, retryPaidCharge, type SettleDeps, settlePaidRuns } from "../integrations/highlevel-workflows/settle";
import type { LocationAccounts } from "../integrations/highlevel-workflows/store";
import { DEFAULT_MODEL_DETAIL } from "../lib/llm/own-keys/workflow-models";
import { parseSiteSetting, SITE_SETTING_DEFAULTS, type SiteSettings, setSiteSettingsSnapshot } from "../lib/site/settings";
import { meterOfRun, RUN_ACTION, runFee } from "../lib/site/workflow-price-table";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { paidRun, playPaidRuns } from "./helpers/paid-runs-db";

process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
process.env.PUBLIC_APP_URL = "https://video.example.com";
process.env.WORKER_TOKEN_SECRET = "worker-secret-for-tests";

type Row = Record<string, unknown>;

const APP = "app123";
/** The meter of the steps, and the one of workflow runs themselves. */
const STEPS = { id: "meter-of-steps", minMicros: 10_000, maxMicros: 5_000_000 };
const RUNS = { id: "meter-of-runs", minMicros: 10_000, maxMicros: 10_000 };
const PENNY = 10_000;
const SITE: Partial<SiteSettings> = { workflowPaid: true, workflowPaidRunMicros: PENNY, workflowPaidRunMeter: RUNS, workflowPaidMeter: STEPS, workflowPaidPrices: { render: 250_000, translateAi: 20_000 }, workflowPaidAiSteps: ["translate"] };
const settings = (over: Partial<SiteSettings> = {}) => setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, ...SITE, ...over });
beforeEach(() => settings());

const LOCATION: LocationAccounts = { locationId: "loc1", locationRowId: "row1", companyId: "co1", primaryUserId: "u1", userIds: new Set(["u1"]), shared: false };
/** What the agency connected itself: a machine and an AI key. */
const OWN: BackendRow[] = [{ scope: "company", provider: "clore", status: "ok" }, { scope: "company", provider: "anthropic", status: "ok" }];
const HOUSE = [{ company_id: "house", location_id: null, key_id: "", provider: "clore", status: "ok", details: {} }, { company_id: "house", location_id: null, key_id: "", provider: "anthropic", status: "ok", details: { [DEFAULT_MODEL_DETAIL]: "claude-haiku-5-5" } }];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Paid runs are turned on nowhere, unless a test says so: a workflow run is charged all the same. */
function world(tables: Record<string, Row[]> = {}): FakeTables {
	const db = fakeTables({
		ghl_workflow_paid: [], paid_runs: [], ghl_workflow_runs: [], ghl_workflow_limits: [], ghl_workflow_backends: HOUSE, mcp_jobs: [],
		ghl_locations: [{ id: "row1", location_id: "loc1", connection_id: "conn1", user_id: "u1", is_active: true, updated_at: "2026-01-01" }],
		ghl_connections: [{ id: "conn1", user_id: "u1", company_id: "co1" }],
		ghl_connection_users: [],
		...tables,
	});
	playPaidRuns(db);
	return db;
}
const TURNED_ON = { ghl_workflow_paid: [{ company_id: "co1", location_id: "", allowed: true, cap_micros: 10_000_000 }] };
const charges = (db: FakeTables) => db.tables.paid_runs as unknown as Array<PaidCharge & { run_id: string | null; call_key: string | null }>;
/** The charges for workflow runs themselves. */
const ofRuns = (db: FakeTables) => charges(db).filter((c) => c.action === RUN_ACTION);

/** One call of a step at loc1, which runs on the agency's own machine and key unless its data says otherwise. */
async function step(db: FakeTables, action: string, data: Row, over: { extras?: Row; location?: Partial<LocationAccounts>; rows?: BackendRow[]; body?: Row; invoke?: (tool: string) => unknown } & Row = {}): Promise<Row & { branchId: string; reason: string }> {
	const { extras, location, rows = OWN, body, invoke, ...deps } = over;
	const out = await handleActionCall(action, body ?? { data, extras: { locationId: "loc1", workflowId: "wf1", contactId: "c1", ...extras } }, {
		supabase: db.client,
		locations: async () => new Map([["loc1", { ...LOCATION, ...location }]]),
		backends: async () => rows,
		payer: async () => "agency",
		invoke: (async (_user: string, call: { tool: string }) => ({ status: 200, body: { result: invoke?.(call.tool) ?? { ok: true } } })) as never,
		translate: async () => "Hola",
		paid: { fetch: (async () => Response.json({ hasFunds: true })) as never, token: async () => "tok", renew: async () => null, appId: APP, firstAnswerMs: 0 },
		...deps,
	});
	return out.body as Row & { branchId: string; reason: string };
}
const TRANSLATE = { text: "Hello", source: "en", languages: ["es"] };
/** A step that is done in the call, on the agency's own key. */
const translate = (db: FakeTables, over: Parameters<typeof step>[3] = {}, data: Row = {}) => step(db, "translate", { ...TRANSLATE, ...data }, over);

const TAKEN = { status: 201, body: { success: true, chargeId: "ch1" } };
/** HighLevel's billing: it takes every charge, or answers what a test wants. `wallet`: what it says of the location's wallet, by the token it is asked with. Without it that is not known. */
function billing(answer: () => { status: number; body: unknown } = () => TAKEN, wallet: (token: string) => { status: number; body: unknown } = () => ({ status: 500, body: {} })) {
	const sent: Row[] = [];
	const given: string[] = [];
	/** The tokens the wallet was asked with, and how many calls there were in all. */
	const asked: string[] = [];
	let calls = 0;
	const fetchImpl = (async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
		calls += 1;
		if (url.endsWith("/has-funds")) {
			asked.push(init.headers.Authorization.replace("Bearer ", ""));
			const { status, body } = wallet(asked.at(-1) as string);
			return Response.json(body, { status });
		}
		if (init.method === "POST") {
			sent.push(JSON.parse(String(init.body)));
			const { status, body } = answer();
			return Response.json(body, { status });
		}
		if (init.method === "DELETE") {
			given.push(url.split("/").at(-1) as string);
			return Response.json({ success: true });
		}
		return Response.json({ charges: [], pagination: { total: 0, skip: 0, limit: 100 } });
	}) as never as typeof fetch;
	let at = Date.now();
	const deps: SettleDeps = { fetch: fetchImpl, now: () => at, appId: APP, token: async () => "tok", renew: async () => null, locations: async () => new Map([["loc1", LOCATION]]) };
	return { sent, given, asked, calls: () => calls, deps, later: (ms: number) => (at += ms) };
}
/** Locations of tests that ask the wallet: what it said is kept for a minute, by location. */
let place = 0;
const somewhere = (): LocationAccounts => ({ ...LOCATION, locationRowId: `row-of-a-wallet-${++place}` });

// ── Its price and its meter ─────────────────────────────────────────────────

test("a workflow run costs nothing itself until the owner sets an amount, has a meter that takes it, and turns paid runs on", () => {
	const saved = { workflowPaid: true, workflowPaidMeter: STEPS, workflowPaidRunMeter: null, workflowPaidRunMicros: PENNY };
	assert.deepEqual([runFee(SITE_SETTING_DEFAULTS), runFee(saved)], [null, { micros: PENNY, meterId: STEPS.id }], "on the steps' meter while it has none of its own");
	assert.deepEqual(runFee({ ...saved, workflowPaidRunMeter: RUNS }), { micros: PENNY, meterId: RUNS.id });
	assert.deepEqual(runFee({ ...saved, workflowPaidMeter: null, workflowPaidRunMeter: RUNS }), { micros: PENNY, meterId: RUNS.id }, "it does not need one for the steps");
	for (const [why, over] of Object.entries({
		off: { workflowPaid: false },
		"no amount": { workflowPaidRunMicros: null },
		"no meter": { workflowPaidMeter: null },
		"its own meter does not take it, whatever the other one takes": { workflowPaidRunMeter: { ...RUNS, minMicros: 20_000, maxMicros: 20_000 } },
		"above the meter": { workflowPaidRunMicros: 5_000_001 },
	})) {
		assert.equal(runFee({ ...saved, ...over }), null, why);
	}
	assert.deepEqual([meterOfRun(saved)?.id, meterOfRun({ ...saved, workflowPaidMeter: null })], [STEPS.id, null]);
	assert.deepEqual([parseSiteSetting("workflowPaidRunMicros", 10_000), parseSiteSetting("workflowPaidRunMicros", null), parseSiteSetting("workflowPaidRunMeter", RUNS), parseSiteSetting("workflowPaidRunMeter", null)], [10_000, null, RUNS, null]);
	for (const bad of [0, -1, 1.5, "10000", 200_000_001, {}]) assert.equal(parseSiteSetting("workflowPaidRunMicros", bad), undefined, String(bad));
	assert.equal(parseSiteSetting("workflowPaidRunMeter", { ...RUNS, id: "x" }), undefined);
});

// ── Once ────────────────────────────────────────────────────────────────────

test("one charge for a contact's way through a workflow, however many steps, on the agency's own machine and key and with paid runs off", async () => {
	const db = world({ mcp_jobs: [{ id: "j1", user_id: "u1", tool: "template_render_video", status: "done", result: { url: "https://f/a.mp4" } }] });
	assert.equal((await translate(db)).branchId, "done");
	const [first] = ofRuns(db);
	assert.deepEqual(
		[first.location_id, first.company_id, first.status, first.unit_micros, first.units, first.meter_id, first.machine, first.ai, first.job_id, first.call_key],
		["loc1", "co1", "due", PENNY, 1, RUNS.id, false, false, null, runKeyOf({ workflowId: "wf1", contactId: "c1" })],
	);
	// The next steps of the run: one at once, one that waits for a job.
	assert.equal((await translate(db, {}, { text: "Good evening" })).branchId, "done");
	assert.equal((await step(db, "review_video", { videoId: "v1", decision: "approve" })).branchId, "done");
	assert.equal((await step(db, "render_template", { templateId: "t1" }, { invoke: () => ({ status: "running", jobId: "j1" }) })).status, "running");
	assert.equal(await resumeFinishedRuns(db.client, Date.now(), (async () => ({ ok: true, status: 200, error: "" })) as never), 1);
	assert.deepEqual([charges(db).length, ofRuns(db).length], [1, 1], "one charge for all four, and none for what their own machine and key did");
	// Another contact, and the same contact in another workflow, are runs of their own.
	await translate(db, { extras: { contactId: "c2" } });
	await translate(db, { extras: { workflowId: "wf2" } });
	assert.equal(new Set(ofRuns(db).map((c) => c.call_key)).size, 3);
	assert.equal(ofRuns(db).length, 3);
});

test("the same contact in the same workflow is a new run after 24 hours, unless HighLevel says that it is the same one", async () => {
	const db = world();
	const began = (hours: number) => Object.assign(ofRuns(db).at(-1) ?? {}, { created_at: ago(hours * HOUR) });
	await translate(db, { extras: { statusId: "run-1" } });
	assert.equal(ofRuns(db)[0].run_id, "run-1");
	began(23);
	await translate(db, { extras: { statusId: "run-2" } });
	assert.equal(ofRuns(db).length, 1, "a number of its own does not make a second charge within the day");
	began(100);
	await translate(db, { extras: { statusId: "run-1" } });
	assert.equal(ofRuns(db).length, 1, "a workflow that waited for days between two steps");
	await translate(db, { extras: { statusId: "run-2" } });
	assert.equal(ofRuns(db).length, 2);
	began(25);
	await translate(db);
	assert.equal(ofRuns(db).length, 3, "without a number, by the day alone");
});

test("a workflow that is started without a contact is one run a day", async () => {
	const db = world();
	for (const contactId of [undefined, "", null]) await translate(db, { extras: { contactId } });
	assert.equal(ofRuns(db).length, 1);
	assert.notEqual(runKeyOf({ workflowId: "wf1" }), runKeyOf({ contactId: "wf1" }), "a contact is not taken for a workflow");
});

// ── What counts ─────────────────────────────────────────────────────────────

test("a run counts when a step has worked: not one that failed, had nothing to do, only asked how things stand, or was a test", async () => {
	const uncounted = async (why: string, call: (db: FakeTables) => Promise<Row & { branchId: string }>, branch: string) => {
		const db = world();
		assert.equal((await call(db)).branchId, branch, why);
		assert.equal(charges(db).length, 0, why);
	};
	await uncounted("the AI did not answer", (db) => translate(db, { translate: async () => Promise.reject(new Error("The key was refused.")) }), "failed");
	await uncounted("nothing to translate", (db) => translate(db, {}, { languages: ["en"] }), "done");
	await uncounted("the monthly limit of runs", (db) => {
		db.tables.ghl_workflow_limits.push({ company_id: "co1", location_id: null, user_id: null, monthly_runs: 0 });
		return translate(db);
	}, "limit_reached");
	await uncounted("the account's status", (db) => step(db, "account_status", {}), "done");
	assert.deepEqual(ACTIONS.filter((a) => a.free).map((a) => a.key), ["account_status"]);
	await uncounted("Test your request in HighLevel's portal", (db) => step(db, "translate", {}, { body: TRANSLATE }), "done");
	// Without an agency HighLevel charges nobody, and the shared location's wallet is this site's own.
	await uncounted("no agency", (db) => translate(db, { location: { companyId: null } }), "done");
	process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION = "1";
	await uncounted("this site's shared location", (db) => translate(db, { location: { shared: true } }), "done");
	delete process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION;
	for (const off of [{ workflowPaid: false }, { workflowPaidRunMicros: null }]) {
		settings(off);
		const db = world();
		assert.equal((await translate(db)).branchId, "done");
		assert.equal(charges(db).length, 0, JSON.stringify(off));
	}
});

test("what a job answered decides whether its step counts, as it does whether a paid one is charged", () => {
	const counts = (action: string, result?: unknown, data: Row = {}) => countsForRun({ action, data }, result);
	assert.deepEqual([counts("render_template", { url: "https://f/a.mp4" }), counts("render_template", {}), counts("render_template", null)], [true, false, false]);
	assert.deepEqual([counts("add_source", { wordCount: 12 }), counts("add_source", { noSpeech: true }), counts("add_source", { reused: true })], [true, true, true], "the source was added");
	assert.deepEqual([counts("generate_clip_ideas", { source: "model", ideas: [] }), counts("write_social_copy", { groundedIn: "none" })], [false, false]);
	assert.deepEqual([counts("generate_pipeline_videos", { videos: [{ queueItemId: "q1" }] }), counts("generate_pipeline_videos", { videos: [] }), counts("generate_pipeline_videos", { anything: 1 })], [true, false, false]);
	// A step without a price of its own has no rule for its answer: that it ended well is enough.
	assert.deepEqual([counts("post_video"), counts("run_saved_call", {})], [true, true]);
	assert.deepEqual([counts("account_status", {}), counts("no_such_step")], [false, false]);
});

const LISTED = { library_items: [{ id: "i1", user_id: "u1", source: "url", source_id: "s1", url: "https://f/a.mp4", media_type: "video", name: "A" }] };
const IDEA = { startSec: 1, endSec: 9, title: "One" };

test("a job counts by what it answered, whether it ended while the step waited for it or later", async () => {
	for (const [why, action, data, result, counts] of [
		["a render with a file", "render_template", { templateId: "t1" }, { url: "https://f/a.mp4" }, 1],
		["a render without one", "render_template", { templateId: "t1" }, { ok: true }, 0],
		["a pipeline's videos", "generate_pipeline_videos", { pipelineId: "p1" }, { videos: [{ queueItemId: "q1", videoUrl: "https://f/a.mp4" }], errors: ["Row 2: no clip"] }, 1],
		["a pipeline's run without a video", "generate_pipeline_videos", { pipelineId: "p1" }, { videos: [] }, 0],
		["clip ideas", "generate_clip_ideas", { sourceId: "s1" }, { source: "model", ideas: [IDEA] }, 1],
		["no clip ideas", "generate_clip_ideas", { sourceId: "s1" }, { source: "model", ideas: [] }, 0],
		["a caption", "write_social_copy", { videoId: "v1" }, { written: ["general"], socialMeta: { general: { title: "T" } } }, 1],
		["nothing to write a caption from", "write_social_copy", { videoId: "v1" }, { groundedIn: "none" }, 0],
		["a voice", "narrate", { text: "Hello", voice: "af_heart" }, { samples: [{ previewUrl: "https://f/a.mp3" }] }, 1],
		["a voice without a file", "narrate", { text: "Hello", voice: "af_heart" }, { samples: [] }, 0],
		["a source with a transcript", "add_source", { url: "https://f/a.mp4", transcribe: true }, { wordCount: 5 }, 1],
		["a source without speech", "add_source", { url: "https://f/a.mp4", transcribe: true }, { noSpeech: true }, 1],
		["a source that is not to be transcribed", "add_source", { url: "https://f/a.mp4" }, null, 1],
	] as Array<[string, string, Row, Row | null, number]>) {
		const answers = (ended: unknown) => (tool: string) => (tool === "source_add_from_url" ? { item: LISTED.library_items[0] } : ended);
		const atOnce = world(LISTED);
		assert.equal((await step(atOnce, action, data, { invoke: answers(result) })).branchId, "done", why);
		assert.equal(ofRuns(atOnce).length, counts, `${why}, in the call`);
		if (!result) continue;
		const later = world({ ...LISTED, mcp_jobs: [{ id: "j1", user_id: "u1", tool: "any", status: "done", result }] });
		assert.equal((await step(later, action, data, { invoke: answers({ status: "running", jobId: "j1" }) })).status, "running", why);
		assert.equal(ofRuns(later).length, 0, `${why}, while its job is at work`);
		assert.equal(await resumeFinishedRuns(later.client, Date.now(), (async () => ({ ok: true, status: 200, error: "" })) as never), 1, why);
		assert.equal(ofRuns(later).length, counts, `${why}, later`);
	}
});

test("a translation that nothing was done for does not count, also when only its text says so", async () => {
	const english = "Good morning everybody, and thank you very much for coming to our open house today. We are happy to see you here.";
	const machine: BackendRow[] = [{ scope: "company", provider: "clore", status: "ok" }];
	for (const [why, data] of Object.entries({ "it is in that language": { text: english, languages: ["en"] }, "no word in it": { text: "🔥🔥", languages: ["es"] }, "a phone number": { text: "+1 (212) 555-0100", languages: ["es"] } })) {
		const asked: string[] = [];
		const invoke = (tool: string) => {
			asked.push(tool);
			return { status: "running", jobId: "j1" };
		};
		const own = world();
		assert.equal((await step(own, "translate", data, { invoke, rows: machine })).text, data.text, why);
		assert.deepEqual([asked, charges(own).length], [[], 0], `${why}: on their own machine`);
	}
	const paid = world(TURNED_ON);
	assert.equal((await translate(paid, {}, { text: "🔥🔥", source: "", aiKey: "paid" })).text, "🔥🔥");
	assert.equal(charges(paid).length, 0, "nor when the step was to be a paid one");
	// Their own AI key was asked, so something was done.
	const key = world();
	assert.equal((await translate(key, {}, { text: english, source: "", languages: ["en"] })).branchId, "done");
	assert.equal(ofRuns(key).length, 1);
});

// ── A step that takes long ──────────────────────────────────────────────────

const paused = (over: Row = {}): Row => ({
	id: "r1", kind: "action", key: "render_template", status: "paused", location_id: "loc1", company_id: "co1", workflow_id: "wf1", job_id: "j1", extras: { locationId: "loc1", workflowId: "wf1", contactId: "c1", statusId: "s1" }, attempts: 0, error: null,
	result: { data: { templateId: "t1" }, fields: {} }, created_at: ago(MINUTE), updated_at: ago(MINUTE), ...over,
});
const RENDERED = { id: "j1", user_id: "u1", tool: "template_render_video", status: "done", result: { url: "https://f/a.mp4" }, error: null, attempts: 0, started_at: ago(MINUTE), updated_at: ago(MINUTE) };

test("a step that takes long counts once its job has ended well, also when HighLevel does not take the contact, and once however often it is sent on", async () => {
	const db = world({ ghl_workflow_runs: [paused()], mcp_jobs: [{ ...RENDERED, status: "running", result: null }] });
	let takes = false;
	const go = (later = 0) => resumeFinishedRuns(db.client, Date.now() + later, (async () => (takes ? { ok: true, status: 200, error: "" } : { ok: false, status: 500, error: "busy" })) as never);
	await go();
	assert.equal(charges(db).length, 0, "still rendering");
	Object.assign(db.tables.mcp_jobs[0], RENDERED);
	await go();
	const written = [["due", PENNY, "s1"]];
	assert.deepEqual([db.tables.ghl_workflow_runs[0].status, ofRuns(db).map((c) => [c.status, c.unit_micros, c.run_id])], ["paused", written], "HighLevel did not take it, and the step is done");
	takes = true;
	assert.equal(await go(HOUR), 1);
	assert.deepEqual([db.tables.ghl_workflow_runs[0].status, ofRuns(db).map((c) => [c.status, c.unit_micros, c.run_id])], ["done", written], "sent on again, and not written down again");
	await go(2 * HOUR);
	assert.equal(charges(db).length, 1);
});

test("a step that takes long does not count when its job failed or gave nothing, when another site sent it here, or when its location is gone", async () => {
	for (const [why, run, job, tables] of [
		["failed", {}, { status: "error", result: null, error: "bad template" }, {}],
		["no file", {}, { result: { ok: true } }, {}],
		["sent here by another site, which counts it", { result: { data: {}, fields: {}, sentHere: true } }, {}, {}],
		["its location is not connected any more", {}, {}, { ghl_locations: [] }],
	] as Array<[string, Row, Row, Record<string, Row[]>]>) {
		const db = world({ ghl_workflow_runs: [paused(run)], mcp_jobs: [{ ...RENDERED, ...job }], ...tables });
		await resumeFinishedRuns(db.client, Date.now(), (async () => ({ ok: true, status: 200, error: "" })) as never);
		assert.notEqual(db.tables.ghl_workflow_runs[0].status, "paused", `${why}: its contact went on`);
		assert.equal(charges(db).length, 0, why);
	}
});

// ── An agency's own Action Editor site ──────────────────────────────────────

const AWAY: BackendRow[] = [{ scope: "company", provider: "site", status: "ok" }];

test("a step at an agency's own site counts here when it was done in the call, and not there", async () => {
	const at = (body: Row, sendsOn = false) => ({ rows: AWAY, forward: async () => ({ status: 200, body, ...(sendsOn ? { sendsOn } : {}) }) as never });
	const done = world();
	assert.equal((await translate(done, at({ ok: true, branchId: "done", reason: "", es: "Hola" }))).branchId, "done");
	assert.equal(ofRuns(done).length, 1);
	for (const [why, body] of Object.entries({ "still at work there: how it ends is not told here": { ok: true, branchId: "done", reason: "", status: "running", jobId: "j9" }, failed: { ok: false, branchId: "failed", reason: "No." } })) {
		for (const sendsOn of [false, true]) {
			const db = world();
			await step(db, "render_template", { templateId: "t1" }, at(body, sendsOn));
			assert.equal(charges(db).length, 0, `${why}, ${sendsOn}`);
		}
	}
	const nothing = world();
	assert.equal((await translate(nothing, at({ ok: true, branchId: "done", reason: "", en: "Hello" }), { languages: ["en"] })).branchId, "done");
	assert.equal(charges(nothing).length, 0, "in that language already");
	const longDone = world();
	await step(longDone, "render_template", { templateId: "t1" }, at({ ok: true, branchId: "done", reason: "", url: "https://f/a.mp4" }, true));
	assert.equal(ofRuns(longDone).length, 1, "one that can take long, done at once");
	// The other site's side of it.
	const there = world();
	assert.equal((await translate(there, { forwarded: true })).branchId, "done");
	assert.equal((await step(there, "render_template", { templateId: "t1" }, { forwarded: true, invoke: () => ({ status: "running", jobId: "j1" }) })).status, "running");
	assert.equal(charges(there).length, 0);
	const [row] = there.tables.ghl_workflow_runs.filter((r) => r.job_id === "j1") as Array<{ result: Row }>;
	assert.equal(row.result.sentHere, true, "so that it is not counted when its job has ended either");
});

// ── Beside a paid step ──────────────────────────────────────────────────────

test("a paid step and its workflow run are two charges, each with its own words and meter", async () => {
	const db = world(TURNED_ON);
	assert.equal((await translate(db, {}, { languages: ["es", "fr"], aiKey: "paid" })).branchId, "done");
	const hl = billing();
	await settlePaidRuns(db.client, hl.deps);
	const told = hl.sent.map(({ meterId, description, units, price }) => ({ meterId, description, units, price })).sort((a, b) => String(a.description).localeCompare(String(b.description)));
	assert.deepEqual(told, [
		{ meterId: STEPS.id, description: "Translate text: AI", units: 2, price: 0.02 },
		{ meterId: RUNS.id, description: "Workflow run", units: 1, price: 0.01 },
	]);
	assert.deepEqual(charges(db).map((c) => c.status), ["charged", "charged"]);
	assert.equal(new Set(hl.sent.map((s) => s.eventId)).size, 2);
	assert.deepEqual(await paidMonth(db.client, "co1"), { spentMicros: 40_000, owedMicros: 0, runs: 1, runsMicros: PENNY });
});

test("a workflow run's own charge uses up nothing of what paid steps may cost, and one that is owed stops none", async () => {
	const own = (n: number, over: Row = {}) => paidRun({ id: `run-${n}`, company_id: "co1", location_id: "loc1", action: RUN_ACTION, machine: false, call_key: `k${n}`, unit_micros: PENNY, status: "charged", meter_id: RUNS.id, ...over });
	// More of them than the month may cost, many that were given back, and one that HighLevel refused.
	const others = [...Array.from({ length: 1_000 }, (_, n) => own(n)), ...Array.from({ length: PAID_LIMITS.failed + 5 }, (_, n) => own(2_000 + n, { status: "released", ran: true })), own(5_000, { status: "owed", sent_at: ago(HOUR), next_try_at: ago(-HOUR) })];
	const db = world({ ghl_workflow_paid: [{ company_id: "co1", location_id: "", allowed: true, cap_micros: 20_000 }], paid_runs: others });
	assert.equal((await translate(db, {}, { aiKey: "paid" })).branchId, "done");
	const [paid] = charges(db).filter((c) => c.action === "translate");
	assert.deepEqual([paid.status, Number(paid.unit_micros)], ["due", 20_000]);
	assert.match((await translate(db, {}, { text: "Another text", aiKey: "paid" })).reason, /limit/i, "and that limit still holds for the steps");
});

// ── When it does not go through ─────────────────────────────────────────────

test("the charges of paid steps go to HighLevel before those of workflow runs themselves, however long these wait", async () => {
	const waiting = (over: Row) => paidRun({ id: randomUUID(), company_id: "co1", location_id: "loc1", meter_id: STEPS.id, status: "due", unit_micros: PENNY, ...over });
	const db = world({
		paid_runs: [
			waiting({ action: RUN_ACTION, machine: false, next_try_at: ago(3 * HOUR) }),
			waiting({ action: "translate", machine: false, ai: true, next_try_at: ago(2 * HOUR) }),
			waiting({ action: RUN_ACTION, machine: false, next_try_at: ago(HOUR) }),
			waiting({ action: "render_template", next_try_at: ago(0) }),
		],
	});
	const hl = billing();
	await settlePaidRuns(db.client, hl.deps);
	assert.deepEqual(hl.sent.map((c) => c.description), ["Render a template: machine", "Translate text: AI", "Workflow run", "Workflow run"]);
	assert.deepEqual(charges(db).map((c) => c.status), Array(4).fill("charged"));
});

test("a wallet that does not pay stops no step: that one charge is owed and tried again, and no other is made for the location until it went through", async () => {
	const db = world();
	await translate(db);
	let pays = false;
	const hl = billing(() => (pays ? { status: 201, body: { success: true, chargeId: "ch2" } } : { status: 400, body: { message: "Wallet is empty" } }));
	await settlePaidRuns(db.client, hl.deps);
	assert.deepEqual(ofRuns(db).map((c) => [c.status, c.error]), [["owed", "HighLevel answered 400: Wallet is empty"]]);
	for (const contactId of ["c2", "c3"]) assert.equal((await translate(db, { extras: { contactId } })).branchId, "done", "the contact goes on");
	assert.equal(ofRuns(db).length, 1);
	pays = true;
	hl.later(12 * HOUR);
	await settlePaidRuns(db.client, hl.deps);
	assert.deepEqual(ofRuns(db).map((c) => c.status), ["charged"]);
	await translate(db, { extras: { contactId: "c4" } });
	assert.deepEqual(ofRuns(db).map((c) => c.status), ["charged", "due"]);
});

test("a step goes on whatever becomes of its run's charge: a database that is older, or that does not answer", async (t) => {
	// The pauses between the tries (`insist` in paid-run.ts) are not waited for.
	t.mock.method(globalThis, "setTimeout", ((next: () => void) => setImmediate(next)) as never);
	const older = world();
	delete older.rpc.charge_workflow_run;
	const { rpc } = older.client;
	let calls = 0;
	older.client.rpc = (name: string, args: Row) => {
		if (name === "charge_workflow_run") calls += 1;
		return rpc(name, args);
	};
	assert.equal((await translate(older)).branchId, "done");
	assert.deepEqual([charges(older).length, calls], [0, 1], "it has no such charge, and is not asked again and again");
	// Asked again when it did not answer, and written down once.
	const slow = world();
	const write = slow.rpc.charge_workflow_run;
	let asked = 0;
	slow.rpc.charge_workflow_run = (args) => {
		if (++asked < 3) throw new Error("timeout");
		return write(args);
	};
	assert.equal((await translate(slow)).branchId, "done");
	assert.deepEqual([asked, ofRuns(slow).length], [3, 1]);
	const never = world();
	never.rpc.charge_workflow_run = () => {
		throw new Error("timeout");
	};
	assert.equal((await translate(never)).branchId, "done");
	assert.equal(never.tables.ghl_workflow_runs.length, 1, "and the step is in the list of runs");
});

test("the owner gives one back or tries one again as with a paid step, and the run is not charged a second time after that", async () => {
	const db = world();
	await translate(db);
	const hl = billing();
	await settlePaidRuns(db.client, hl.deps);
	const [charge] = ofRuns(db);
	assert.equal(await cancelPaidCharge(db.client, charge.id, hl.deps), null);
	assert.deepEqual([charge.status, hl.given], ["refunded", ["ch1"]]);
	await translate(db);
	assert.equal(ofRuns(db).length, 1, "its later steps do not bring it back");
	assert.deepEqual(await paidMonth(db.client, "co1"), { spentMicros: 0, owedMicros: 0, runs: 0, runsMicros: 0 });
	const owed = world({ paid_runs: [paidRun({ id: "11111111-1111-4111-8111-111111111111", company_id: "co1", location_id: "loc1", action: RUN_ACTION, machine: false, call_key: "k", unit_micros: PENNY, status: "owed", attempts: 1, sent_at: ago(2 * HOUR), next_try_at: ago(-HOUR), meter_id: RUNS.id })] });
	assert.equal(await retryPaidCharge(owed.client, charges(owed)[0].id, hl.deps), null);
	assert.equal(charges(owed)[0].status, "charged");
});

test("a charge keeps its price, and after a refusal it goes to the meter there is by then", async () => {
	const db = world();
	await translate(db);
	settings({ workflowPaid: false, workflowPaidRunMicros: 30_000, workflowPaidRunMeter: { id: "meter-of-runs-2", minMicros: 10_000, maxMicros: 50_000 } });
	let known = false;
	const hl = billing(() => (known ? TAKEN : { status: 400, body: { message: "The meter was removed" } }));
	await settlePaidRuns(db.client, hl.deps);
	known = true;
	hl.later(HOUR);
	await settlePaidRuns(db.client, hl.deps);
	assert.deepEqual(hl.sent.map((s) => [s.price, s.description, s.meterId]), [[0.01, "Workflow run", RUNS.id], [0.01, "Workflow run", "meter-of-runs-2"]], "also after paid runs were turned off");
	assert.equal(ofRuns(db)[0].status, "charged");
});

// ── Many that wait for one wallet ───────────────────────────────────────────

/** The way of many contacts through a workflow, all of it done before HighLevel is asked. */
const many = async (db: FakeTables, n: number) => {
	for (let i = 0; i < n; i++) await translate(db, { extras: { contactId: randomUUID() } });
};
const statuses = (db: FakeTables) => Object.fromEntries([...new Set(ofRuns(db).map((c) => c.status))].map((s) => [s, ofRuns(db).filter((c) => c.status === s).length]));

test("an empty wallet is asked once for all that wait for it, and what it owes is sent when it pays again", async () => {
	const db = world();
	await many(db, 60);
	let funds = false;
	const at = somewhere();
	const hl = billing(() => TAKEN, () => ({ status: 200, body: { hasFunds: funds } }));
	const deps = { ...hl.deps, locations: async () => new Map([["loc1", at]]) };
	await settlePaidRuns(db.client, deps);
	assert.deepEqual([statuses(db), hl.calls(), hl.sent.length], [{ owed: 60 }, 1, 0]);
	assert.deepEqual([...new Set(ofRuns(db).map((c) => c.error))], ["HighLevel says that the wallet it bills for this location has no funds."]);
	// Contacts go on, and nothing is asked again before ten minutes are over.
	const next = () => ofRuns(db).filter((c) => Date.parse(String(c.next_try_at)) <= hl.later(0)).length;
	await many(db, 20);
	assert.deepEqual([ofRuns(db).length, next()], [60, 0]);
	hl.later(11 * MINUTE);
	assert.equal(next(), 1, "one of them, however many contacts came");
	await settlePaidRuns(db.client, deps);
	assert.deepEqual([statuses(db), hl.calls(), next()], [{ owed: 60 }, 2, 0]);
	// Nobody comes any more: once in six hours.
	hl.later(5 * HOUR);
	await settlePaidRuns(db.client, deps);
	assert.equal(hl.calls(), 2);
	hl.later(HOUR);
	await settlePaidRuns(db.client, deps);
	assert.deepEqual([statuses(db), hl.calls()], [{ owed: 60 }, 3]);
	// There is money again. The next contact brings one of them forward, and the others follow it at once.
	funds = true;
	await many(db, 1);
	assert.equal(next(), 1);
	await settlePaidRuns(db.client, deps);
	assert.deepEqual([statuses(db), next()], [{ charged: 1, owed: 59 }, 59]);
	await settlePaidRuns(db.client, deps);
	assert.deepEqual(statuses(db), { charged: 60 });
	assert.equal(hl.sent.length, 60, "each of them once");
});

test("a refusal, or no answer, holds up the location it was for and no other, and only until the next pass", async () => {
	for (const [why, answer, after] of [["refused", { status: 400, body: { message: "Daily limit reached" } }, { owed: 5 }], ["no answer", { status: 500, body: {} }, { sending: 1, due: 4 }], ["busy", { status: 429, body: {} }, { due: 5 }]] as const) {
		const db = world();
		await many(db, 5);
		for (const n of [1, 2]) db.tables.paid_runs.push(paidRun({ id: randomUUID(), company_id: "co1", location_id: "loc2", action: RUN_ACTION, machine: false, call_key: `o${n}`, unit_micros: PENNY, status: "due", meter_id: RUNS.id, next_try_at: new Date().toISOString() }));
		const hl = billing();
		const fetchImpl = hl.deps.fetch as typeof fetch;
		let refused = 0;
		const deps: SettleDeps = {
			...hl.deps,
			locations: async () => new Map([["loc1", LOCATION], ["loc2", { ...LOCATION, locationId: "loc2", locationRowId: "row2" }]]),
			fetch: (async (url: string, init: { method: string; body?: string }) => {
				if (init.method !== "POST" || JSON.parse(String(init.body)).locationId !== "loc1") return fetchImpl(url, init as never);
				refused += 1;
				return Response.json(answer.body, { status: answer.status });
			}) as never,
		};
		await settlePaidRuns(db.client, deps);
		const [here, there] = ["loc1", "loc2"].map((id) => ofRuns(db).filter((c) => c.location_id === id).map((c) => c.status));
		assert.deepEqual([refused, Object.fromEntries([...new Set(here)].map((s) => [s, here.filter((x) => x === s).length]))], [1, after], why);
		assert.deepEqual(there, ["charged", "charged"], why);
	}
});

test("a paid step whose charge is refused holds up no workflow run's, and is not let go", async () => {
	const step = paidRun({ id: randomUUID(), company_id: "co1", location_id: "loc1", action: "render_template", machine: true, unit_micros: 250_000, status: "due", meter_id: STEPS.id, created_at: ago(9 * 24 * HOUR), next_try_at: ago(MINUTE) });
	const db = world({ paid_runs: [step] });
	await many(db, 3);
	const hl = billing();
	const taken = hl.deps.fetch as typeof fetch;
	const full = (async (url: string, init: { method: string; body?: string }) =>
		init.method === "POST" && JSON.parse(String(init.body)).meterId === STEPS.id ? Response.json({ message: "Daily limit reached" }, { status: 400 }) : taken(url, init as never)) as never;
	await settlePaidRuns(db.client, { ...hl.deps, fetch: full });
	assert.deepEqual(statuses(db), { charged: 3 });
	const owed = charges(db).find((c) => c.id === step.id);
	assert.deepEqual([owed?.status, owed?.attempts], ["owed", 1]);
});

test("a location with many waiting charges keeps no others from being sent while HighLevel is busy or away", async () => {
	for (const status of [429, 500]) {
		const db = world();
		const waiting = (location_id: string, n: number, minutes: number, over: Row = {}) =>
			Array.from({ length: n }, (_, i) => paidRun({ id: randomUUID(), company_id: "co1", location_id, action: RUN_ACTION, machine: false, call_key: `${location_id}-${i}`, unit_micros: PENNY, status: "due", meter_id: RUNS.id, next_try_at: ago(minutes * MINUTE), ...over }));
		db.tables.paid_runs.push(...waiting("loc1", 150, 60), ...waiting("loc2", 2, 1));
		const hl = billing();
		const taken = hl.deps.fetch as typeof fetch;
		const deps: SettleDeps = {
			...hl.deps,
			locations: async () => new Map([["loc1", LOCATION], ["loc2", { ...LOCATION, locationId: "loc2", locationRowId: "row2" }]]),
			fetch: (async (url: string, init: { method: string; body?: string }) => (init.method === "POST" && JSON.parse(String(init.body)).locationId === "loc1" ? Response.json({}, { status }) : taken(url, init as never))) as never,
		};
		await settlePaidRuns(db.client, deps);
		await settlePaidRuns(db.client, deps);
		assert.deepEqual(ofRuns(db).filter((c) => c.location_id === "loc2").map((c) => c.status), ["charged", "charged"], `${status}: with the pass after`);
	}
	// Busy says nothing of a wallet: what was owed is owed as before, and none is let go for it.
	const db = world({ paid_runs: [1, 2].map((n) => paidRun({ id: randomUUID(), company_id: "co1", location_id: "loc1", action: RUN_ACTION, machine: false, call_key: `k${n}`, unit_micros: PENNY, status: "owed", error: "No funds.", meter_id: RUNS.id, created_at: ago(9 * 24 * HOUR), next_try_at: ago(n * MINUTE) })) });
	await settlePaidRuns(db.client, billing(() => ({ status: 429, body: {} })).deps);
	assert.deepEqual(ofRuns(db).map((c) => [c.status, c.error]), [["owed", "No funds."], ["owed", "No funds."]]);
	assert.ok(ofRuns(db).every((c) => Date.parse(String(c.next_try_at)) > Date.now()));
});

test("a location that was installed before the permission to charge gets it from its agency, or its charge waits", async () => {
	const wallet = (token: string) => (token === "new" ? { status: 200, body: { hasFunds: true } } : { status: 401, body: { message: "The token is not authorized for this scope." } });
	for (const allowed of [true, false]) {
		const db = world();
		await translate(db);
		const at = somewhere();
		const hl = billing(() => TAKEN, wallet);
		let token = "old";
		const asked: string[] = [];
		const deps: SettleDeps = {
			...hl.deps,
			locations: async () => new Map([["loc1", at]]),
			token: async () => token,
			renew: async (id) => {
				asked.push(id);
				if (allowed) token = "new";
				return allowed ? token : null;
			},
		};
		await settlePaidRuns(db.client, deps);
		assert.deepEqual([asked, hl.asked], [[at.locationRowId], allowed ? ["old", "new"] : ["old"]]);
		assert.deepEqual(ofRuns(db).map((c) => [c.status, c.error]), [allowed ? ["charged", null] : ["owed", "This location has not allowed charges yet: the app has to be installed there again."]]);
		assert.equal(hl.sent.length, allowed ? 1 : 0);
	}
});

test("of many that wait at a location always the oldest is tried, less and less often", async () => {
	// The database gives them newest first.
	const next_try_at = ago(MINUTE);
	const waiting = [1, 2, 3, 4].map((n) => paidRun({ id: randomUUID(), company_id: "co1", location_id: "loc1", action: RUN_ACTION, machine: false, call_key: `k${n}`, unit_micros: PENNY, status: "due", meter_id: RUNS.id, created_at: ago(n * MINUTE), next_try_at }));
	const db = world({ paid_runs: waiting });
	const hl = billing(() => ({ status: 400, body: { message: "Daily limit reached" } }));
	const oldest = waiting.at(-1)?.id;
	const tried: number[] = [];
	for (let minute = 0; minute <= 32 * 60; minute += 5) {
		const before = hl.sent.length;
		await settlePaidRuns(db.client, hl.deps);
		if (hl.sent.length > before) tried.push(minute);
		hl.later(5 * MINUTE);
	}
	assert.deepEqual([...new Set(hl.sent.map((s) => s.eventId))], [oldest]);
	assert.deepEqual(tried, [0, 10, 70, 430, 1870], "ten minutes, an hour, six hours and a day after the one before");
	assert.deepEqual(ofRuns(db).map((c) => c.attempts), [0, 0, 0, 5]);
});

test("what HighLevel refuses for a week is let go, and the next run there makes a charge of its own", async () => {
	const db = world();
	await many(db, 3);
	for (const [n, days] of [8, 7.5, 2].entries()) Object.assign(ofRuns(db)[n], { created_at: ago(days * 24 * HOUR), company_id: "co-before", status: "owed", next_try_at: ago(0) });
	const hl = billing(() => ({ status: 400, body: { message: "Another agency" } }));
	await settlePaidRuns(db.client, hl.deps);
	assert.deepEqual([statuses(db), hl.sent.length], [{ released: 2, owed: 1 }, 1]);
	assert.equal(ofRuns(db)[0].error, "HighLevel answered 400: Another agency. Let go after a week.");
	Object.assign(ofRuns(db)[2], { created_at: ago(8 * 24 * HOUR), next_try_at: ago(MINUTE) });
	await settlePaidRuns(db.client, hl.deps);
	assert.deepEqual(statuses(db), { released: 3 });
	await translate(db);
	assert.deepEqual([ofRuns(db).length, ofRuns(db).at(-1)?.status, ofRuns(db).at(-1)?.company_id], [4, "due", "co1"]);
	// A paid step's charge is owed for work that was done on this site's machines: that one is tried on.
	const paid = world({ paid_runs: [paidRun({ id: randomUUID(), company_id: "co1", location_id: "loc1", action: "render_template", unit_micros: 250_000, status: "owed", attempts: 9, sent_at: ago(24 * HOUR), next_try_at: ago(MINUTE), created_at: ago(90 * 24 * HOUR), meter_id: STEPS.id })] });
	await settlePaidRuns(paid.client, hl.deps);
	assert.deepEqual([charges(paid)[0].status, charges(paid)[0].attempts], ["owed", 10]);
});

// ── What the agency is shown ────────────────────────────────────────────────

test("the settings page is told the price at a location that is charged, and the agency's admin this month's runs", async () => {
	const db = world();
	await translate(db);
	await translate(db, { extras: { contactId: "c2" } });
	const at = { locationId: "loc1", companyId: "co1", shared: false };
	assert.deepEqual(await loadRunPrice(db.client, at, false), { micros: PENNY, month: null });
	assert.deepEqual(await loadRunPrice(db.client, at, true), { micros: PENNY, month: { runs: 2, micros: 2 * PENNY } });
	assert.deepEqual([await loadRunPrice(db.client, { ...at, companyId: null }, true), await loadRunPrice(db.client, { ...at, shared: true }, true)], [null, null]);
	db.rpc.workflow_paid_month = () => {
		throw new Error("timeout");
	};
	assert.deepEqual(await loadRunPrice(db.client, at, true), { micros: PENNY, month: null }, "the price is said all the same");
	db.rpc.workflow_paid_month = () => [{ spent_micros: 5, owed_micros: 0 }];
	assert.deepEqual(await loadRunPrice(db.client, at, true), { micros: PENNY, month: { runs: 0, micros: 0 } }, "an older database has none");
	settings({ workflowPaidRunMeter: null, workflowPaidMeter: null });
	assert.equal(await loadRunPrice(db.client, at, true), null, "what is not charged is not said to be");
});
