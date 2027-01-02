/**
 * A press of Generate, where the pipeline posts by itself: its videos start their text and their
 * check as they are saved, and the last of the two places them. Until 2026-12-26 only a run an AI app
 * had queued started them, so what the button made stayed in review for good. The button's side, and
 * which runs ask for it: test/browser/worker-generate.spec.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AutoPostActions, autoPostAfterJob } from "../lib/pipeline/agent/auto-post";
import { enqueueSocialCopyForRendered, followUpQueuedRun, followUpUnattendedRender } from "../lib/pipeline/agent/finish-render";
import { queueTools } from "../lib/mcp/tools/queue";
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
		const db: Record<string, Row[]> = { pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings }], ...structuredClone(hers) };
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

test("a queued run's videos get their text and check as its job ends, a HighLevel workflow's none: they would run elsewhere than its step says", async () => {
	/** The jobs there are after a run with these arguments has ended. */
	const after = async (args: unknown) => {
		const db = tables(settings());
		const started = await followUpQueuedRun({ supabase: db.client, userId: ANA, args, result: { videos: [{ queueItemId: "q1", videoUrl: VIDEO }] } });
		assert.equal(started, db.tables.mcp_jobs.length);
		return db.tables.mcp_jobs.map((job) => job.tool);
	};
	assert.deepEqual(await after({ pipelineId: "p1", mode: "all" }), ["generate_social_meta", "queue_qc_render"]);
	for (const stamp of ["__workflowMachine", "__workflowKey", "__workflowSave"]) assert.deepEqual(await after({ pipelineId: "p1", mode: "all", [stamp]: {} }), [], stamp);
	for (const args of [{ mode: "all" }, null]) assert.deepEqual(await after(args), [], "no pipeline is named");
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

const approveTool = queueTools.find((t) => t.name === "queue_approve");

test("a page left open while Auto post sent its clip cannot send it a second time", async () => {
	const { PATCH } = await import("../app/api/pipeline-queue/route");
	const APPROVE = { status: "approved", selected_account_ids: ["yt"] };
	const CHANGE_TIME = { status: "scheduled", scheduled_for: "2099-01-06T09:00:00.000Z" };
	const press = async (status: string, body: Row = APPROVE, during?: (row: Row) => void) => {
		const row = saved({ status });
		restDatabase({ pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings: {} }], pipeline_queue: [row] });
		const answers = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "PATCH") during?.(row);
			return answers(input, init);
		}) as typeof fetch;
		const answer = await callRoute(PATCH, "/api/pipeline-queue", { userId: ANA, method: "PATCH", body: { id: "q1", ...body } });
		return { answer, row };
	};
	for (const status of ["posted", "posting"]) {
		for (const body of [APPROVE, CHANGE_TIME]) {
			const { answer, row } = await press(status, body);
			assert.deepEqual([answer.status, answer.json.code], [409, "gone_out"]);
			assert.match(String(answer.json.error), /already been posted/);
			assert.deepEqual([row.status, row.selected_account_ids, row.scheduled_for], [status, undefined, undefined]);
		}
	}
	for (const body of [APPROVE, CHANGE_TIME]) {
		const caught = await press("scheduled", body, (row) => {
			row.status = "posting";
		});
		assert.deepEqual([caught.answer.json.code, caught.row.status], ["gone_out", "posting"], "it went out while the request was read");
	}

	const { answer, row } = await press("reviewing");
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
	assert.deepEqual([row.status, row.selected_account_ids], ["approved", ["yt"]]);
});

test("an AI app that approves after Auto post was faster changes nothing", async () => {
	const at = "2099-01-05T09:00:00.000Z";
	const approve = async (row: Row, args: Row = {}) => {
		const db = tables(settings(), { pipeline_queue: [saved(row)] });
		const answer = (await approveTool?.handler?.({ id: "q1", ...args }, { supabase: db.client, userId: ANA })) as { item: Row; nextStep?: unknown };
		return { answer, item: db.tables.pipeline_queue[0] };
	};
	await assert.rejects(approve({ status: "posted" }), /already been posted/);
	const timed = { status: "scheduled", scheduled_for: at, selected_account_ids: ["yt"] };
	for (const args of [{}, { accountIds: ["yt"] }]) {
		const { answer, item } = await approve(timed, args);
		assert.deepEqual([answer.item.status, answer.item.scheduled_for, answer.nextStep], ["scheduled", at, undefined], "nothing is left to do");
		assert.deepEqual([item.status, item.scheduled_for], ["scheduled", at]);
	}
	const moved = (await approve(timed, { accountIds: ["other"] })).item;
	assert.deepEqual([moved.status, moved.selected_account_ids, moved.scheduled_for], ["approved", ["other"], null], "other accounts: a change someone asked for, and it waits for a time");
	assert.equal((await approve({ status: "reviewing" }, { accountIds: ["yt"], userApproved: true })).item.status, "approved");
});

test("Auto post places the clip between an AI app's look at it and its approval: the clip keeps its time", async () => {
	const at = "2099-01-05T09:00:00.000Z";
	const approveWhile = async (meanwhile: Row) => {
		const db = tables(settings());
		const { from } = db.client;
		db.client.from = (table: string) => {
			const query = from(table);
			const { update } = query;
			query.update = (values: Row) => {
				if (table === "pipeline_queue") Object.assign(db.tables.pipeline_queue[0], meanwhile);
				return update.call(query, values);
			};
			return query;
		};
		const answer = approveTool?.handler?.({ id: "q1", accountIds: ["yt"], userApproved: true }, { supabase: db.client, userId: ANA }) as Promise<{ item: Row; nextStep?: unknown }>;
		return { answer, item: db.tables.pipeline_queue[0] };
	};
	const placed = await approveWhile({ status: "scheduled", scheduled_for: at, selected_account_ids: ["yt"] });
	const { item, nextStep } = await placed.answer;
	assert.deepEqual([item.status, item.scheduled_for, nextStep], ["scheduled", at, undefined]);
	assert.deepEqual([placed.item.status, placed.item.scheduled_for], ["scheduled", at]);
	await assert.rejects((await approveWhile({ status: "posted" })).answer, /already been posted/);
});

/** Five minutes ago. HighLevel does not say that a post went out, so its clip still reads "scheduled". */
const justNow = () => new Date(Date.now() - 5 * 60_000).toISOString();
const taken = (id = "q1"): Row => ({ id: `r-${id}`, pipeline_queue_id: id, user_id: ANA, connection_id: "yt", publisher: "highlevel", status: "accepted", scheduled_for: justNow() });

test("a clip whose time has passed cannot be moved, unscheduled, paused or approved again once a service took it", async () => {
	const { PATCH } = await import("../app/api/pipeline-queue/route");
	const LATER = "2099-01-06T09:00:00.000Z";
	const press = async (body: Row, receipts: Row[]) => {
		const row = saved({ status: "scheduled", scheduled_for: justNow() });
		const before = { ...row };
		restDatabase({ pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings: {} }], pipeline_queue: [row], publish_receipts: receipts });
		const answer = await callRoute(PATCH, "/api/pipeline-queue", { userId: ANA, method: "PATCH", body: { id: "q1", ...body } });
		return { answer, row, before };
	};
	const presses: Row[] = [
		{ status: "scheduled", scheduled_for: LATER },
		{ scheduled_for: LATER },
		{ status: "approved", scheduled_for: null, autoSchedule: false },
		{ status: "approved", selected_account_ids: ["yt"] },
		{ paused: true },
	];
	for (const body of presses) {
		const { answer, row, before } = await press(body, [taken()]);
		assert.deepEqual([answer.status, answer.json.code], [409, "gone_out"], JSON.stringify(body));
		assert.deepEqual(row, before, "nothing was written");
	}
	const newTime = { status: "scheduled", scheduled_for: LATER };
	for (const [body, receipts, why] of [
		[newTime, [], "nobody took it"],
		[{ ...newTime, selected_account_ids: ["yt", "ig"] }, [taken()], "one of its accounts never got it"],
	] as Array<[Row, Row[], string]>) {
		const { answer, row } = await press(body, receipts);
		assert.deepEqual([answer.status, row.scheduled_for], [200, LATER], why);
	}
	const removed = await press({ ...newTime, selected_account_ids: ["new"] }, [{ ...taken(), connection_id: null }]);
	assert.equal(removed.answer.status, 409, "the post's account was removed since: it may be this one, connected again");

	const ask = (name: string, args: Row) => {
		const db = tables(settings(), { pipeline_queue: [saved({ status: "scheduled", scheduled_for: justNow() })], publish_receipts: [taken()] });
		return Promise.resolve(queueTools.find((t) => t.name === name)?.handler?.({ id: "q1", ...args }, { supabase: db.client, userId: ANA })) as Promise<{ item: Row }>;
	};
	for (const args of [{}, { accountIds: ["yt"] }]) {
		await assert.rejects(ask("queue_schedule", { scheduledFor: "2099-01-06T09:00:00Z", ...args }), /already been posted/);
		await assert.rejects(ask("queue_approve", args), /already been posted/);
	}
	assert.equal((await ask("queue_schedule", { scheduledFor: "2099-01-06T09:00:00Z", accountIds: ["yt", "ig"] })).item.status, "scheduled");
});

test("putting clips in order gives no new time to one that went out, and says so", async () => {
	const queue = () => [
		saved({ status: "scheduled", scheduled_for: justNow() }),
		saved({ id: "q2", status: "posted" }),
		saved({ id: "q3", status: "approved" }),
	];
	const args = { pipelineId: "p1", orderedIds: ["q1", "q2", "q3"] };
	const { POST } = await import("../app/api/pipeline-queue/reorder/route");
	const page = { pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings: settings() }], pipeline_queue: queue(), publish_receipts: [taken()] };
	restDatabase(page);
	const pressed = await callRoute(POST, "/api/pipeline-queue/reorder", { userId: ANA, method: "POST", body: args });
	const db = tables(settings(), { pipeline_queue: queue(), publish_receipts: [taken()] });
	const asked = await queueTools.find((t) => t.name === "queue_reorder")?.handler?.(args, { supabase: db.client, userId: ANA });

	for (const [answer, rows] of [[pressed.json, page.pipeline_queue], [asked, db.tables.pipeline_queue]] as Array<[Row, Row[]]>) {
		const results = answer.results as Array<{ id: string; scheduledFor: string | null; error?: string }>;
		assert.deepEqual(results.map((r) => [r.id, /already been posted/.test(r.error ?? "")]), [["q1", true], ["q2", true], ["q3", false]]);
		assert.deepEqual([answer.ok, (answer.summary as Row).failed, (answer.summary as Row).total], [false, 2, 3]);
		assert.deepEqual(rows.map((r) => r.status), ["scheduled", "posted", "scheduled"]);
		assert.ok(Date.parse(String(rows[0].scheduled_for)) < Date.now(), "it keeps the time it went out at");
		assert.equal(rows[2].scheduled_for, results[2].scheduledFor);
	}
});
