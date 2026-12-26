/**
 * A press of Generate, where the pipeline posts by itself: its videos start their text and their
 * check as they are saved, and the last of the two places them. Until 2026-12-26 only a run an AI app
 * had queued started them, so what the button made stayed in review for good. The button's side, and
 * which runs ask for it: test/browser/worker-generate.spec.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AutoPostActions, autoPostAfterJob } from "../lib/pipeline/agent/auto-post";
import { enqueueSocialCopyForRendered, followUpUnattendedRender } from "../lib/pipeline/agent/finish-render";
import { autoPostSettings } from "../lib/pipeline/agent/harvest";
import { isPipelineRenderTool } from "../lib/pipeline/agent/render-tools";
import { relayJobRuns, withRelayJob } from "../packages/actioneditor-editor/services/relay-job-context";
import { fakeTables } from "./helpers/fake-tables";
import { callRoute, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "generate-auto-post-test-secret";

type Row = Record<string, unknown>;
const ANA = "user-ana";
const BEN = "user-ben";
const SPACE = "hfspace-user-ana";
const VIDEO = "https://cdn.example.com/v1.mp4";

const ON = { publish: "next_slot", autoApprove: true, slots: [{ hour: 9 }], activeDays: [0, 1, 2, 3, 4, 5, 6], timezone: "UTC" };
const settings = (posting: Row = {}, agent: Row = {}, post = true): Row => ({
	publishingProfiles: [{ scope: "account", accountId: "yt", platform: "youtube", post }],
	agent: { posting: { ...ON, ...posting }, ...agent },
});
/** Ana's own Space with no graphics card, awake. */
const hers = {
	own_cloud_connections: [{ user_id: ANA, host: "hf_space", instance_id: SPACE, enabled: true }],
	worker_instances: [{ instance_id: SPACE, provider: "hf_space", status: "ready", enabled: true, last_seen_at: new Date().toISOString(), llm_tier: "gemma270m", image_family: "browser-editor", dedicated_user_id: ANA, cpu_cores: 2 }],
};
const saved = (over: Row = {}): Row => ({ id: "q1", user_id: ANA, pipeline_id: "p1", status: "reviewing", trimmed_video_url: VIDEO, social_meta: {}, ...over });
const tables = (generation_settings: Row, over: Record<string, Row[]> = {}) =>
	fakeTables({
		pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings }],
		pipeline_shares: [{ pipeline_id: "p1", user_id: BEN, role: "editor" }],
		pipeline_queue: [saved()],
		mcp_jobs: [],
		...hers,
		...over,
	});

test("saving a video of the Generate button starts its text and its check only where it would be posted by itself", async () => {
	const { POST } = await import("../app/api/pipeline-queue/route");
	const save = async (generation_settings: Row, body: Row = {}) => {
		const db: Record<string, Row[]> = { pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings }] };
		restDatabase(db);
		const answer = await callRoute(POST, "/api/pipeline-queue", {
			userId: ANA,
			method: "POST",
			body: { pipelineId: "p1", status: "reviewing", sourceVideoUrl: VIDEO, trimmedVideoUrl: VIDEO, clipTitle: "row 1 · 9:16", followUp: true, ...body },
		});
		assert.equal(answer.status, 201, JSON.stringify(answer.json));
		const item = answer.json.item as Row;
		for (const job of db.mcp_jobs ?? []) assert.deepEqual([job.user_id, (job.args as Row).queueItemId, job.status], [ANA, item.id, "pending"]);
		return (db.mcp_jobs ?? []).map((job) => job.tool);
	};
	assert.deepEqual(await save(settings()), ["generate_social_meta", "queue_qc_render"]);
	assert.deepEqual(await save(settings(), { followUp: undefined }), [], "a queued run's videos start theirs when its job ends");
	assert.deepEqual(await save(settings({ publish: "review" })), [], "Leave in review: nothing the person did not ask for");
	assert.deepEqual(await save(settings({ autoApprove: false })), []);
	assert.deepEqual(await save(settings({}, { pausedWakes: { post: true } })), [], "Auto post is paused");
	assert.deepEqual(await save(settings({}, {}, false)), [], "no account has Auto post on");
	assert.deepEqual(await save(settings(), { status: "rendering" }), [], "no video yet");
});

test("the video is saved whatever becomes of the follow-up", async () => {
	const { POST } = await import("../app/api/pipeline-queue/route");
	const db: Record<string, Row[]> = { pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings: settings() }] };
	restDatabase(db);
	const answers = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input instanceof Request ? input.url : input).includes("/mcp_jobs")) throw new Error("the jobs table is away");
		return answers(input, init);
	}) as typeof fetch;
	const answer = await callRoute(POST, "/api/pipeline-queue", {
		userId: ANA,
		method: "POST",
		body: { pipelineId: "p1", status: "reviewing", sourceVideoUrl: VIDEO, trimmedVideoUrl: VIDEO, followUp: true },
	});
	assert.equal(answer.status, 201);
	assert.equal(db.pipeline_queue.length, 1);
});

test("from the button to a time on the calendar, with nobody approving it", async () => {
	const db = tables(settings());
	const started = await followUpUnattendedRender({ supabase: db.client, userId: ANA, pipelineId: "p1", queueItemId: "q1" });
	assert.equal(started, 2);
	const [text, check] = db.tables.mcp_jobs as Array<Row & { args: Row }>;
	assert.deepEqual([text.args.__instanceId, check.args.__instanceId], [SPACE, SPACE], "her own machine does both, with every tab closed");
	assert.equal(await followUpUnattendedRender({ supabase: db.client, userId: ANA, pipelineId: "p1", queueItemId: "q1" }), 0, "one of each at a time");

	const placed: unknown[][] = [];
	const actions: AutoPostActions = {
		postNow: async (...a) => void placed.push(["now", ...a]),
		nextSlot: async (...a) => void placed.push(["slot", ...a]),
		scheduleAt: async (...a) => void placed.push(["at", ...a]),
	};
	const item = db.tables.pipeline_queue[0];
	const done = (job: Row, patch: Row) => {
		job.status = "done";
		Object.assign(item, patch);
		return autoPostAfterJob(db.client, { tool: String(job.tool), userId: ANA, args: job.args }, actions);
	};
	assert.equal((await done(text, { social_meta: { platforms: [{ platform: "youtube", title: "T", description: "Hello." }] } })).status, "left", "its check is still running");
	// The verdict as the job's route saves it: from the check that was asked for.
	const verdict = { pass: true, jobId: check.id, ...(check.args.__quickCheck ? { quick: true } : {}) };
	assert.deepEqual(await done(check, { qc: verdict }), { status: "placed", how: "next_slot" });
	assert.deepEqual(placed, [["slot", ANA, "q1", "p1"]]);
	assert.deepEqual([item.status, item.selected_account_ids], ["approved", ["yt"]]);
});

test("a check that lets a post go out looks at the pictures; one before a person's review stays the quick one", async () => {
	for (const [generation_settings, quick] of [[settings(), undefined], [settings({ publish: "review" }), true]] as const) {
		const db = tables(generation_settings);
		await enqueueSocialCopyForRendered({ supabase: db.client, userId: ANA, pipelineId: "p1", result: { videos: [{ queueItemId: "q1" }] } });
		const check = db.tables.mcp_jobs.find((job) => job.tool === "queue_qc_render");
		assert.equal((check?.args as Row).__quickCheck, quick);
	}
});

test("on a shared pipeline the video is its owner's, and so are its text and check", async () => {
	const db = tables(settings());
	assert.equal(await followUpUnattendedRender({ supabase: db.client, userId: BEN, pipelineId: "p1", queueItemId: "q1" }), 2);
	assert.deepEqual(db.tables.mcp_jobs.map((job) => job.user_id), [ANA, ANA]);

	const viewer = tables(settings(), { pipeline_shares: [{ pipeline_id: "p1", user_id: BEN, role: "viewer" }] });
	assert.equal(await followUpUnattendedRender({ supabase: viewer.client, userId: BEN, pipelineId: "p1", queueItemId: "q1" }), 0);
	const other = tables(settings(), { pipeline_queue: [saved({ pipeline_id: "p2" })] });
	assert.equal(await followUpUnattendedRender({ supabase: other.client, userId: ANA, pipelineId: "p1", queueItemId: "q1" }), 0, "a video of another pipeline");
	assert.deepEqual([viewer.tables.mcp_jobs, other.tables.mcp_jobs], [[], []]);
});

test("whether a pipeline's videos go out by themselves", () => {
	assert.deepEqual(autoPostSettings(settings()).accountIds, ["yt"]);
	const goes = (value: unknown) => autoPostSettings(value).goesOut;
	assert.deepEqual([goes(settings()), goes(settings({ publish: "post_now" })), goes(settings({ publish: "review" })), goes(null), goes({ agent: "broken" })], [true, true, false, false, false]);
});

test("a page knows a queued run from a press of its button, while the run lasts", async () => {
	assert.equal(relayJobRuns(isPipelineRenderTool), false);
	let release = () => {};
	const running = withRelayJob("job-1", () => new Promise<void>((resolve) => (release = resolve)), "generate_run");
	const beside = withRelayJob("job-2", async () => relayJobRuns(isPipelineRenderTool), "source_search_vision");
	assert.equal(await beside, true, "a search beside it does not hide it");
	release();
	await running;
	assert.equal(relayJobRuns(isPipelineRenderTool), false);
	assert.equal(await withRelayJob("job-3", async () => relayJobRuns(isPipelineRenderTool), "editor_set_text"), false);
	await assert.rejects(withRelayJob("job-4", async () => Promise.reject(new Error("stopped")), "generate_run"));
	assert.equal(relayJobRuns(isPipelineRenderTool), false, "a failed run is over too");
});
