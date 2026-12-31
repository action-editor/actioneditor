/**
 * A failed job may be run once more, by a machine, under a new id. What the editor must not do
 * meanwhile is call the work failed: a picture or scene made at the second try never got to its clip,
 * because the clip had stopped waiting at the first (2026-12-26).
 *
 * Here: which jobs run again (lib/mcp/retry-chain.ts), that a poller and an AI app hear it, that a job on the
 * person's own Hugging Face studio is one of them with its edit looked up anew
 * (lib/mcp/studio-session.ts), and that a page's scene is written on its take. What the editor does
 * with it: test/browser/ai-recipe-jobs.spec.ts.
 */
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { test } from "node:test";
import { jobIsOver } from "../lib/job/poll";
import { MCP_JOB_CANCELLED } from "../lib/mcp/job-cancelled";
import { WORKFLOW_HOUSE, WORKFLOW_STAMP_TTL_MS, workflowMachineArgs, workflowPoolId } from "../lib/fleet/workflow-stamp";
import { failedJobsToRunAgain, redispatchFailedJob, runFailedJobsAgain, type StaleJobRow } from "../lib/mcp/job-staleness";
import { mayRunAgain, paidRunIsOver, runsAgainSoon } from "../lib/mcp/retry-chain";
import { studioRetryArgs } from "../lib/mcp/studio-session";
import { fakeTables } from "./helpers/fake-tables";
import { callRoute, type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "job-second-try-test-secret";
process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";

const ANA = "user-ana";
const SPACE = "hfspace-user-ana";
const STUDIO = { __ownMachineStudio: true, __runOn: "hf", __workerOnly: true };
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

const failed = (over: DbRow = {}): DbRow => ({
	id: "job-1",
	user_id: ANA,
	tool: "editor_generate_image",
	status: "error",
	error: "The studio timed out",
	args: { prompt: "a red door", ...STUDIO },
	attempts: 0,
	instance_id: SPACE,
	created_at: ago(300),
	updated_at: ago(5),
	started_at: ago(200),
	finished_at: ago(5),
	progress: null,
	result: null,
	...over,
});

test("a failure of the moment is run once more, and nothing else is", () => {
	assert.equal(mayRunAgain(failed()), true);
	for (const [why, over] of [
		["still running", { status: "running" }],
		["had its second try", { attempts: 1 }],
		["was already taken for one", { args: { __retried: true } }],
		["the request itself is wrong", { error: "prompt is required" }],
		["it was cancelled", { error: MCP_JOB_CANCELLED }],
		["an edit lives in the page that holds it", { tool: "editor_set_text", args: { __sessionId: "s1" } }],
		["a person's own AI account made it", { args: { __external: { provider: "fal" } } }],
		["the ideas are planned anew each time", { tool: "look_plan_ideas", args: {} }],
	] as const) {
		assert.equal(mayRunAgain(failed(over)), false, why);
	}
	// A picture for an edit is no edit of it: only its place is the edit's.
	assert.equal(mayRunAgain(failed({ args: { ...STUDIO, __sessionId: "s1", __deviceId: "d1" } })), true);
	assert.equal(mayRunAgain(failed({ tool: "studio_set_room", args: { ...STUDIO, __sessionId: "s1" } })), false);
});

test("its poller is told for as long as a machine is due to take it", () => {
	assert.equal(runsAgainSoon(failed()), true);
	assert.equal(runsAgainSoon(failed({ updated_at: ago(400) })), false, "no machine came for it");
	assert.equal(runsAgainSoon(failed({ instance_id: null })), false, "a tab ran it: there may be no machine at all");
	assert.equal(runsAgainSoon(failed({ error: MCP_JOB_CANCELLED })), false);
	// Taken, with the new job's id not on it yet.
	assert.equal(runsAgainSoon(failed({ args: { ...STUDIO, __retried: true } })), true);
	assert.equal(runsAgainSoon(failed({ args: { ...STUDIO, __retried: true }, updated_at: ago(60) })), false);
	// The queue counts the try in the same write.
	assert.equal(runsAgainSoon(failed({ args: { ...STUDIO, __retried: true }, attempts: 1 })), true);
	assert.equal(runsAgainSoon(failed({ attempts: 1 })), false, "it had its second try");

	assert.equal(jobIsOver({ status: "error", failed: true, retrying: true }), false);
	assert.equal(jobIsOver({ status: "error", failed: true, retrying: false }), true);
	assert.equal(jobIsOver({ status: "done", done: true }), true);
	assert.equal(jobIsOver({ status: "running" }), false);
});

test("a paid run's job has its second try only while its price is still put aside", async () => {
	const pool = (company: string) => workflowPoolId("clore", "editor", "company", company);
	const step = (company: string, over: DbRow = {}) =>
		failed({ tool: "template_render_video", args: { templateId: "t1", ...workflowMachineArgs(pool(company), ANA) }, instance_id: `${pool(company)}-ab12cd34`, error: "Failed to fetch", ...over });
	const ours = (over?: DbRow) => step(WORKFLOW_HOUSE, over);
	// Settling lets the price go three minutes after the failure: the queue stops half a minute before.
	for (const [seconds, over] of [[5, false], [140, false], [155, true], [200, true]] as const) assert.equal(paidRunIsOver(ours({ updated_at: ago(seconds) })), over, `${seconds} s`);
	assert.equal(paidRunIsOver(ours({ attempts: 1 })), true, "it had its second try");
	assert.equal(paidRunIsOver(ours({ error: "The template is gone" })), true);
	assert.equal(paidRunIsOver(ours({ instance_id: null })), true, "no machine had it");
	// An agency's own machines, and every other job, are not held to that.
	for (const other of [step("co1"), failed()]) assert.equal(paidRunIsOver({ ...other, updated_at: ago(900), attempts: 1 }), false);

	// The same where a poll of the job, not a machine, makes the second one.
	for (const [row, again] of [
		[ours({ claimed_by: `box:${pool(WORKFLOW_HOUSE)}-ab12cd34` }), true],
		[ours({ claimed_by: `box:${pool(WORKFLOW_HOUSE)}-ab12cd34`, updated_at: ago(200) }), false],
		[step("co1", { claimed_by: `box:${pool("co1")}-ab12cd34`, updated_at: ago(200) }), true],
		// A day after the step's stamp was made no machine may take its job: a second one would only wait.
		[step("co1", { claimed_by: `box:${pool("co1")}-ab12cd34`, args: { templateId: "t1", ...workflowMachineArgs(pool("co1"), ANA, Date.now() - WORKFLOW_STAMP_TTL_MS - 1000) } }), false],
	] as const) {
		const db = fakeTables({ mcp_jobs: [{ ...row }] });
		assert.equal((await redispatchFailedJob(db.client as never, row as unknown as StaleJobRow)) !== null, again);
		assert.equal(db.tables.mcp_jobs.length, again ? 2 : 1);
	}
});

test("two machines that find the same failed job at the same moment queue one second try", async () => {
	const db = fakeTables({ mcp_jobs: [failed({ tool: "source_index_segments", error: "Failed to fetch", args: { fileId: "f1" } })] });
	const now = Date.now();
	const look = async () => structuredClone(await failedJobsToRunAgain(db.client, now));
	const found = [await look(), await look()];
	assert.deepEqual(found.map((rows) => rows.length), [1, 1]);
	const [first, second] = [await runFailedJobsAgain(db.client, found[0], now), await runFailedJobsAgain(db.client, found[1], now)];
	assert.deepEqual([first.queued, first.jobs.length, second.queued, second.jobs.length], [1, 1, 0, 0]);
	const [old, next, ...more] = db.tables.mcp_jobs;
	assert.equal(more.length, 0);
	assert.deepEqual([next.status, next.attempts, (next.args as DbRow).fileId], ["pending", 1, "f1"]);
	assert.deepEqual([(old.args as DbRow).__retried, (old.args as DbRow).__retryJobId], [true, next.id], "whoever asks for the first is sent to the second");
	assert.deepEqual(await look(), []);
});

test("the job page says a failed job is about to run again, then answers for the new one", async () => {
	const { GET } = await import("../app/api/mcp/jobs/[jobId]/route");
	const read = () => callRoute(GET, "/api/mcp/jobs/job-1", { userId: ANA, params: { jobId: "job-1" } });
	const jobs = [failed()];
	restDatabase({ mcp_jobs: jobs });
	assert.deepEqual(await read().then(({ json }) => [json.failed, json.retrying]), [true, true]);

	jobs[0].args = { ...STUDIO, __retried: true, __retryJobId: "job-2" };
	jobs.push(failed({ id: "job-2", status: "done", error: null, attempts: 1, result: { url: "https://files.test/door.png" } }));
	assert.deepEqual(await read().then(({ json }) => [json.jobId, json.done, json.retrying, json.url]), ["job-2", true, false, "https://files.test/door.png"]);

	jobs.splice(0, 2, failed({ error: "prompt is required" }));
	assert.deepEqual(await read().then(({ json }) => [json.failed, json.retrying]), [true, false]);
});

test("an AI app's status request says the job runs once more, then names the new one", async () => {
	const { getTool } = await import("../lib/mcp/registry");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	// A person's Space whose page is of the build before: the queue's next look runs the job again.
	const oldPage = { tool: "source_index_segments", error: "Failed to fetch dynamically imported module: https://app.test/assets/segments.js", claimed_by: "dev_page1" };
	const jobs = [failed({ ...oldPage, args: { __ownMachineIndex: true, __workerOnly: true } })];
	restDatabase({ mcp_jobs: jobs });
	const ask = async (waitMs = 0) =>
		(await getTool("mcp_job_status")?.handler?.({ jobId: "job-1", waitMs }, { userId: ANA, supabase: getServiceSupabase() } as never)) as Record<string, unknown>;

	const first = await ask();
	assert.deepEqual([first.status, first.done, first.ok, first.error, first.retryJobId], ["running", false, true, null, null]);
	assert.match(String(first.waiting), /run once more/);

	// A caller that waits hears of the new job as soon as it is there.
	setTimeout(() => {
		jobs[0].args = { ...(jobs[0].args as DbRow), __retried: true, __retryJobId: "job-2" };
	}, 500);
	const next = await ask(8_000);
	assert.deepEqual([next.status, next.retryJobId, (next.nextStep as { args: DbRow }).args.jobId], ["error", "job-2", "job-2"]);

	jobs.splice(0, 1, failed({ ...oldPage, updated_at: ago(400) }));
	assert.deepEqual(await ask().then((o) => [o.status, o.done]), ["error", true], "no machine came for it");
	jobs.splice(0, 1, failed({ ...oldPage, error: "files is required" }));
	assert.deepEqual(await ask().then((o) => [o.status, o.done]), ["error", true], "the request itself is wrong");
});

test("the call that started a job goes on when the job is about to run again", async () => {
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const oldPage = "Failed to fetch dynamically imported module: https://app.test/assets/segments.js";
	// How each job stands when its caller first looks, by the file it is for.
	const stands: Record<string, DbRow> = {
		"old page": { error: oldPage },
		taken: { error: oldPage, args: { __retried: true, __retryJobId: "job-2" } },
		wrong: { error: "files is required" },
		"second try": { error: oldPage, attempts: 1 },
	};
	const tables: Record<string, DbRow[]> = { mcp_jobs: [] };
	restDatabase(tables);
	const fails = setInterval(() => {
		for (const row of tables.mcp_jobs) {
			if (row.status !== "error") Object.assign(row, failed({ id: row.id, tool: row.tool, updated_at: ago(0), ...stands[String((row.args as DbRow).name)] }));
		}
	}, 50);
	try {
		const answers = await Promise.all(
			Object.keys(stands).map((name) =>
				dispatchBrowserJob({ userId: ANA, tool: "source_index_segments", args: { __ownMachineIndex: true, name } }).then(
					(out) => (out as { status: string }).status,
					(err: Error) => err.message,
				),
			),
		);
		assert.deepEqual(answers, ["running", "running", "files is required", oldPage]);
	} finally {
		clearInterval(fails);
	}
});

/* ── A studio job made for an edit ─────────────────────────────────── */

const session = (over: DbRow = {}): DbRow => ({
	id: "edit",
	user_id: ANA,
	template_id: "tpl-1",
	surface: "worker",
	device_id: "page-1",
	instance_id: SPACE,
	status: "live",
	mcp_client_id: null,
	last_edit_at: ago(60),
	last_seen_at: ago(60),
	...over,
});
const page = (device: string): DbRow => ({ user_id: ANA, device_id: device, disconnected_at: null, last_seen_at: ago(1) });

test("the second try of a studio job goes to the page that holds its edit now", async () => {
	const again = (sessions: DbRow[], devices: DbRow[], args: DbRow) =>
		studioRetryArgs({ supabase: fakeTables({ editor_sessions: sessions, device_sessions: devices }).client, userId: ANA, tool: "editor_animate_image", args });
	const made = { prompt: "it rains", ...STUDIO, __sessionId: "edit", __deviceId: "page-0", __wakeTemplateId: "tpl-1" };
	const rest = { prompt: "it rains", ...STUDIO };

	assert.deepEqual(await again([session()], [page("page-1")], made), { ...rest, __sessionId: "edit", __deviceId: "page-1", __wakeTemplateId: "tpl-1" });
	assert.deepEqual(await again([session({ status: "hibernated" })], [], made), { ...rest, __sessionId: "edit", __wakeTemplateId: "tpl-1" });
	assert.deepEqual(await again([], [], made), rest, "the edit is closed: the clip is made and kept as a file");
	assert.deepEqual(await again([session()], [page("page-1")], { ...rest, __deviceId: "page-0" }), rest, "one made for no edit gets none");
});

test("asked about a failed studio job, the server sends it out again with its edit", async () => {
	const env = { SALAD_FALLBACK_ENABLED: "1", FLEET_ENABLED: "1", WORKER_TOKEN_SECRET: "job-second-try" };
	const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	Object.assign(process.env, env);
	try {
		const row = failed({ tool: "editor_animate_image", args: { prompt: "it rains", ...STUDIO, __sessionId: "edit", __deviceId: "page-0" } });
		const db = fakeTables({ mcp_jobs: [row], editor_sessions: [session()], device_sessions: [page("page-1")] });
		const id = await redispatchFailedJob(db.client, { ...row } as unknown as StaleJobRow);
		const next = db.tables.mcp_jobs.find((r) => r.id === id);
		assert.ok(next, "a new job was made");
		const args = next.args as DbRow;
		assert.deepEqual([args.__sessionId, args.__deviceId, args.__ownMachineStudio, args.__runOn], ["edit", "page-1", true, "hf"]);
	} finally {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

/* ── A scene a page made ───────────────────────────────────────────── */

const VIDEO = "https://files.test/scene.mp4";
const JOB = "11111111-1111-4111-8111-111111111111";
const scene = (over: { owner?: string; storyline?: string; role?: string } = {}) => ({
	mcp_jobs: [failed({ id: JOB, tool: "editor_animate_scene", status: "running", error: null, args: { ...STUDIO, __aiContentSegmentId: "take-1", seed: 7 } })],
	avatar_generation_segments: [{ id: "take-1", generation_id: "gen-1", status: "running", output_url: null, last_frame_url: null, sort_order: 0, version: 1 } as DbRow],
	avatar_generations: [{ id: "gen-1", user_id: over.owner ?? ANA, storyline_id: over.storyline ?? null } as DbRow],
	user_storylines: over.storyline ? [{ id: over.storyline, user_id: over.owner ?? ANA } as DbRow] : [],
	storyline_shares: over.role ? [{ storyline_id: over.storyline, user_id: ANA, role: over.role } as DbRow] : [],
});
const report = async (body: DbRow) => {
	const { PATCH } = await import("../app/api/mcp/jobs/route");
	return callRoute(PATCH, "/api/mcp/jobs", { userId: ANA, method: "PATCH", body: { jobId: JOB, ...body } });
};

test("a scene made by a page is written on its take", async () => {
	const tables = scene();
	restDatabase(tables);
	const answer = await report({ status: "done", result: { url: VIDEO, lastFrameUrl: "https://files.test/last.png" } });
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	const [take] = tables.avatar_generation_segments;
	assert.deepEqual([take.status, take.output_url, take.last_frame_url], ["done", VIDEO, "https://files.test/last.png"]);
});

test("one that failed says so on its take", async () => {
	const tables = scene();
	restDatabase(tables);
	await report({ status: "error", error: "The studio timed out" });
	assert.equal(tables.avatar_generation_segments[0].status, "failed");
	assert.equal(tables.avatar_generation_segments[0].output_url, null);
});

test("a page writes on no take its account may not edit", async () => {
	for (const [who, tables, written] of [
		["another account's", scene({ owner: "user-ben" }), false],
		["a storyline shared to look at", scene({ owner: "user-ben", storyline: "story-1", role: "user" }), false],
		["a storyline shared to edit", scene({ owner: "user-ben", storyline: "story-1", role: "editor" }), true],
	] as const) {
		restDatabase(tables);
		await report({ status: "done", result: { url: VIDEO } });
		assert.equal(tables.avatar_generation_segments[0].output_url, written ? VIDEO : null, who);
	}
});
