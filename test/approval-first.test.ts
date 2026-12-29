/**
 * Only approved posts go out, whoever asks: an AI app's queue_approve, queue_schedule and
 * queue_reorder leave a clip in review until the person said yes (userApproved), except where
 * After videos lets it go out with nobody looking (lib/mcp/approval.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAY_IT_GO_OUT, runToolLoop } from "../lib/ai-director/agent-loop";
import { pluginAccountArgs } from "../lib/desktop/plugin-account";
import { ApprovalNeededError } from "../lib/mcp/approval";
import { queueTools } from "../lib/mcp/tools/queue";
import { wasApproved } from "../lib/pipeline/approval";
import { fakeTables } from "./helpers/fake-tables";
import { callRoute, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "approval-first-test-secret";

type Row = Record<string, unknown>;
const ANA = "user-ana";
const BEN = "user-ben";
const VIDEO = "https://cdn.example.com/v1.mp4";
const LATER = "2099-01-06T09:00:00.000Z";
const TEXT = { platforms: [{ platform: "youtube", title: "T", description: "Hello." }] };

const settings = (posting: Row = {}, agent: Row = {}): Row => ({
	publishingProfiles: [{ scope: "account", accountId: "yt", platform: "youtube", post: true }, { scope: "account", accountId: "ig", platform: "instagram", post: false }],
	agent: { posting: { publish: "next_slot", autoApprove: true, slots: [{ hour: 9 }], activeDays: [0, 1, 2, 3, 4, 5, 6], timezone: "UTC", ...posting }, ...agent },
});
const LEAVE_IN_REVIEW = settings({ publish: "review" });
/** A clip with its text and a full check that passed: Auto post would let it out. */
const clip = (over: Row = {}): Row => ({ id: "q1", user_id: ANA, pipeline_id: "p1", status: "reviewing", trimmed_video_url: VIDEO, social_meta: TEXT, qc: { pass: true, jobId: "check" }, ...over });
const jobs = (userId = ANA): Row[] => [
	{ id: "text", user_id: userId, tool: "generate_social_meta", status: "done", args: { queueItemId: "q1" } },
	{ id: "check", user_id: userId, tool: "queue_qc_render", status: "done", args: { queueItemId: "q1", videoUrl: VIDEO } },
];

const CALLS: Array<[string, Row]> = [["queue_approve", {}], ["queue_schedule", { scheduledFor: LATER }]];
const DONE: Record<string, string> = { queue_approve: "approved", queue_schedule: "scheduled" };

async function ask(tool: string, args: Row, generation_settings: unknown, over: { clip?: Row; jobs?: Row[]; userId?: string } = {}) {
	const row = clip(over.clip);
	const db = fakeTables({
		pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings }],
		pipeline_shares: [{ pipeline_id: "p1", user_id: BEN, role: "editor" }],
		pipeline_queue: [row],
		mcp_jobs: over.jobs ?? jobs(),
	});
	const before = structuredClone(row);
	// A scheduled clip is then handed to its posting service, which reads the database itself.
	restDatabase({ pipeline_queue: [structuredClone(row)] });
	const handler = queueTools.find((t) => t.name === tool)?.handler;
	assert.ok(handler);
	let refused: unknown = null;
	try {
		await handler({ id: "q1", accountIds: ["yt"], ...args }, { supabase: db.client, userId: over.userId ?? ANA });
	} catch (e) {
		refused = e;
	}
	const after = db.tables.pipeline_queue[0];
	if (refused) assert.deepEqual(after, before, "a refusal changes nothing");
	return { refused, status: after.status, item: after };
}

test("Leave in review: a clip leaves review only with the person's yes", async () => {
	for (const [tool, args] of CALLS) {
		const alone = await ask(tool, args, LEAVE_IN_REVIEW);
		assert.ok(alone.refused instanceof ApprovalNeededError, tool);
		assert.equal(alone.refused.status, 409);
		assert.match(alone.refused.message, /q1.*After videos is Leave in review.*ask whether it may go out.*userApproved: true/s);
		const asked = await ask(tool, { ...args, userApproved: true }, LEAVE_IN_REVIEW);
		assert.deepEqual([asked.refused, asked.status, asked.item.selected_account_ids], [null, DONE[tool], ["yt"]], tool);
		for (const said of [false, "no", null]) assert.ok((await ask(tool, { ...args, userApproved: said }, LEAVE_IN_REVIEW)).refused, `${tool} ${said}`);
	}
});

test("a clip in no pipeline waits for the person too", async () => {
	for (const [tool, args] of CALLS) {
		assert.ok((await ask(tool, args, settings(), { clip: { pipeline_id: null } })).refused instanceof ApprovalNeededError);
		assert.equal((await ask(tool, { ...args, userApproved: true }, settings(), { clip: { pipeline_id: null } })).status, DONE[tool]);
	}
});

test("an automatic After videos: an AI app lets out what Auto post would, and nothing else", async () => {
	const written = { copy: undefined, platforms: [{ platform: "youtube", description: "Its own words." }] };
	const checkOnly = jobs().slice(1);
	for (const [tool, args] of CALLS) {
		const goes = async (why: string, ...rest: Parameters<typeof ask> extends [string, Row, ...infer R] ? R : never) =>
			assert.deepEqual([(await ask(tool, args, ...rest)).status, why], [DONE[tool], why]);
		await goes("its text and its check are done", settings());
		await goes("an editor of the pipeline asks", settings(), { userId: BEN });
		await goes("the editor's own jobs", settings(), { userId: BEN, jobs: jobs(BEN) });
		await goes("the AI app wrote the caption itself", settings(), { clip: { social_meta: written }, jobs: checkOnly });

		const waits: Array<[string, RegExp, unknown, Parameters<typeof ask>[3], Row?]> = [
			["the check failed", /check failed/, settings(), { clip: { qc: { pass: false, jobId: "check" } } }],
			["no check", /check is not ready/, settings(), { clip: { qc: null } }],
			["a quick check", /quick check/, settings(), { clip: { qc: { pass: true, quick: true, jobId: "check" } } }],
			["the check was of an earlier video", /check is not ready/, settings(), { clip: { trimmed_video_url: "https://cdn.example.com/v2.mp4" } }],
			["a working title only", /text or its check is not ready/, settings(), { clip: { social_meta: { title: "Clip 3" } }, jobs: checkOnly }],
			["weak text", /too little to go on/, settings(), { clip: { social_meta: { ...TEXT, low_confidence: true } } }],
			["a picture", /only videos/, settings(), { clip: { trimmed_video_url: "https://cdn.example.com/a.png", qc: null }, jobs: [] }],
			["a text post", /only videos/, settings(), { clip: { trimmed_video_url: null, social_meta: { ...TEXT, post_kind: "text" }, qc: null }, jobs: [] }],
			["Auto post is paused", /paused/, settings({}, { pausedWakes: { post: true } }), {}],
			["another account", /Auto post is off for an account/, settings(), {}, { accountIds: ["yt", "ig"] }],
			["an account the clip already names", /Auto post is off for an account/, settings(), { clip: { selected_account_ids: ["ig"] } }, { accountIds: undefined }],
		];
		for (const [name, why, generation_settings, over, more] of waits) {
			const { refused } = await ask(tool, { ...args, ...more }, generation_settings, over);
			assert.ok(refused instanceof ApprovalNeededError, `${tool}: ${name}`);
			assert.match(refused.message, why, name);
			assert.equal((await ask(tool, { ...args, ...more, userApproved: true }, generation_settings, over)).status, DONE[tool], `${tool}: ${name}, with the yes`);
		}
	}
});

test("a clip approved before is changed without another yes; one whose render failed was never approved", async () => {
	for (const status of ["approved", "scheduled"]) {
		assert.equal((await ask("queue_schedule", { scheduledFor: LATER }, LEAVE_IN_REVIEW, { clip: { status } })).status, "scheduled");
	}
	assert.equal((await ask("queue_schedule", { scheduledFor: LATER }, LEAVE_IN_REVIEW, { clip: { status: "failed", post_result: { error: "token" } } })).status, "scheduled", "its post failed: a new time");
	assert.ok((await ask("queue_schedule", { scheduledFor: LATER }, LEAVE_IN_REVIEW, { clip: { status: "failed", post_result: null } })).refused instanceof ApprovalNeededError);
	assert.deepEqual(["pending", "trimming", "rendering", "reviewing", "rejected", undefined].map((status) => wasApproved({ status })), Array(6).fill(false));
});

test("putting clips in order gives one in review no time, in the app and for an AI app", async () => {
	const queue = () => [clip(), clip({ id: "q2", status: "approved" }), clip({ id: "q3", status: "failed", post_result: null })];
	const args = { pipelineId: "p1", orderedIds: ["q1", "q2", "q3"] };
	const { POST } = await import("../app/api/pipeline-queue/reorder/route");
	const page = { pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings: settings() }], pipeline_queue: queue() };
	restDatabase(page);
	const pressed = await callRoute(POST, "/api/pipeline-queue/reorder", { userId: ANA, method: "POST", body: args });
	const db = fakeTables({ pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings: settings() }], pipeline_queue: queue() });
	const asked = await queueTools.find((t) => t.name === "queue_reorder")?.handler?.(args, { supabase: db.client, userId: ANA });
	for (const [answer, rows] of [[pressed.json, page.pipeline_queue], [asked, db.tables.pipeline_queue]] as Array<[Row, Row[]]>) {
		const results = answer.results as Array<{ id: string; scheduledFor: string | null; error?: string }>;
		const byId = new Map(results.map((r) => [r.id, r]));
		for (const id of ["q1", "q3"]) assert.match(byId.get(id)?.error ?? "", /still in review/);
		assert.deepEqual(rows.map((r) => [r.status, Boolean(r.scheduled_for)]), [["reviewing", false], ["scheduled", true], ["failed", false]]);
	}
});

test("a plugin the person let post passes their yes on, with the tools that take it", () => {
	assert.deepEqual(pluginAccountArgs("queue_schedule", { id: "q1" }), { id: "q1", userApproved: true });
	assert.deepEqual(pluginAccountArgs("publish", { queueItemIds: ["q1"], userApproved: false }), { queueItemIds: ["q1"], userApproved: true });
	assert.deepEqual(pluginAccountArgs("queue_post_now", { id: "q1" }), { id: "q1" });
});

test("the AI Director asks the person when a clip was held back, and does not answer for them", async () => {
	const kept = new Map<string, string>();
	const g = globalThis as { window?: unknown; fetch: typeof fetch };
	const realFetch = g.fetch;
	g.window = { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) } };
	const refusal = new ApprovalNeededError("q1", "After videos is Leave in review").message;
	const line = (args: Row) => `mcp_tool | tool=queue_approve | args=${JSON.stringify(args)}`;
	const turn = async (message: string, answers: string[], transcript = "") => {
		const calls: Row[] = [];
		g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const { args, systemPrompt } = JSON.parse(String(init?.body)) as { args: Row; systemPrompt?: string };
			// A message about a clip is first answered with an outline, under a prompt of its own.
			if (url.startsWith("/api/ai-director/ask")) return Response.json({ text: systemPrompt === "S" ? (answers.shift() ?? "Done.") : "An outline." });
			assert.ok(url.startsWith("/api/mcp/invoke"), url);
			calls.push(args);
			return args.userApproved === true ? Response.json({ result: { item: { id: "q1", status: "approved" } } }) : Response.json({ error: refusal }, { status: 409 });
		}) as typeof fetch;
		const out = await runToolLoop({ message, request: message, transcript, slideDraft: null, system: "S", prompt: message, twoStep: false });
		return { out, calls };
	};
	try {
		const yes = line({ id: "q1", userApproved: true });
		// The model would go on with the yes in its next answer: it gets no next answer.
		const held = await turn("What came of my last run?", [line({ id: "q1" }), yes]);
		assert.deepEqual([held.calls, held.out.reply, held.out.waiting], [[{ id: "q1" }], MAY_IT_GO_OUT, true]);
		// A yes nobody gave does not reach the tool: not a small model's guess, not one after a finished job.
		for (const message of ["What came of my last run?", "BACKGROUND JOB done tool=generate_run jobId=j1 {}. Tell the user it is ready to post."]) {
			const made = await turn(message, [yes]);
			assert.deepEqual([made.calls, made.out.reply], [[{ id: "q1" }], MAY_IT_GO_OUT], message);
		}
		// The person's own: the answer to the question, in any language, or a message that asks for it.
		const approved = [[{ id: "q1", userApproved: true }], "Done."];
		for (const [message, transcript] of [["Sí", held.out.transcript], ["Approve that clip", ""]]) {
			const said = await turn(message, [yes], transcript);
			assert.deepEqual([said.calls, said.out.reply], approved, message);
		}
		const later = await turn("And its title?", [yes], `${held.out.transcript}\nqueue_list: {"items":[]}`);
		assert.deepEqual(later.calls, [{ id: "q1" }], "a question asked some messages ago is not answered by this one");
	} finally {
		g.fetch = realFetch;
		delete g.window;
	}
});

test("over the route the app's chat and local AI apps call: refused with the reason, then approved with the yes", async () => {
	const { POST } = await import("../app/api/mcp/invoke/route");
	const tables: Record<string, Row[]> = {
		pipeline_queue: [clip()],
		pipeline_configs: [{ id: "p1", user_id: ANA, generation_settings: LEAVE_IN_REVIEW }],
	};
	restDatabase(tables);
	const approve = (args: Row) => callRoute(POST, "/api/mcp/invoke", { userId: ANA, method: "POST", body: { tool: "queue_approve", args: { id: "q1", accountIds: ["yt"], ...args } } });

	const refused = await approve({});
	assert.equal(refused.status, 409);
	assert.match(String(refused.json.error), /Nobody has approved clip q1 yet.*After videos is Leave in review/);
	assert.equal(tables.pipeline_queue[0].status, "reviewing");

	const approved = await approve({ userApproved: true });
	assert.equal(approved.status, 200, JSON.stringify(approved.json));
	assert.deepEqual([tables.pipeline_queue[0].status, tables.pipeline_queue[0].selected_account_ids], ["approved", ["yt"]]);
});
