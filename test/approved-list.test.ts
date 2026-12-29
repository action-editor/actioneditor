/**
 * A post between Approve and Past posts: where it stands, what Publish → Approved lists, and Post now
 * from the review window. A video approved in a pipeline without posting times was shown nowhere and
 * nothing said that it would not go out by itself (2026-12-29).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { postNowPost, type ReviewQueueItem, sendPostNow } from "../lib/clip/review-actions";
import { type ApprovedRow, approvedPosts, approvedState, postedTo, wentOutAt, wentOutTo } from "../lib/pipeline/approved-list";
import { withQueuePause } from "../lib/pipeline/queue-pause";
import type { PostCopy } from "../lib/posting/copy";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";
import { callRoute, type DbRow, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "approved-list-test-secret";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const ahead = (minutes: number) => ago(-minutes);
const answers = (...oks: boolean[]) => ({ results: oks.map((ok, i) => ({ accountId: `a${i + 1}`, ok, ...(ok ? {} : { error: "Not today." }) })) });

test("where a post stands", () => {
	const cases: Array<[ApprovedRow, ReturnType<typeof approvedState>]> = [
		[{ status: "reviewing" }, null],
		[{ status: "generating" }, null],
		[{ status: "approved" }, "waiting"],
		// An answer from before it was taken off the calendar says nothing about now.
		[{ status: "approved", post_result: answers(true) }, "waiting"],
		[{ status: "approved", social_meta: withQueuePause({}, ahead(60)) }, "paused"],
		[{ status: "scheduled", scheduled_for: ahead(1) }, "scheduled"],
		[{ status: "scheduled", scheduled_for: ago(1) }, "posted"],
		[{ status: "scheduled", scheduled_for: ago(1), post_result: answers(true, false) }, "failed"],
		[{ status: "scheduled", scheduled_for: null }, "waiting"],
		[{ status: "posting", updated_at: ago(9) }, "posting"],
		[{ status: "posting", updated_at: ago(11) }, "stuck"],
		[{ status: "posted" }, "posted"],
		[{ status: "failed", post_result: answers(false) }, "failed"],
		// No service was asked: its video could not be made.
		[{ status: "failed", post_result: null }, null],
	];
	for (const [row, state] of cases) assert.equal(approvedState(row, NOW), state, JSON.stringify(row));
});

test("what needs a person is listed first, then what waits as it was given, then the times in order; what went out is not", () => {
	const row = (id: string, rest: ApprovedRow) => ({ id, ...rest });
	const rows = [
		row("later", { status: "scheduled", scheduled_for: ahead(90) }),
		row("w1", { status: "approved" }),
		row("out", { status: "posted" }),
		row("passed", { status: "scheduled", scheduled_for: ago(5) }),
		row("sooner", { status: "scheduled", scheduled_for: ahead(30) }),
		row("held", { status: "approved", social_meta: withQueuePause({}, null) }),
		row("w2", { status: "approved" }),
		row("stuck", { status: "posting", updated_at: ago(60) }),
		row("wrong", { status: "failed", post_result: answers(false) }),
		row("made badly", { status: "failed" }),
	];
	assert.deepEqual(
		approvedPosts(rows, NOW).map(({ row: r, state }) => [r.id, state]),
		[["wrong", "failed"], ["stuck", "stuck"], ["w1", "waiting"], ["w2", "waiting"], ["held", "paused"], ["sooner", "scheduled"], ["later", "scheduled"]],
	);
});

test("the accounts that have a post and the ones that do not, with their service's reason", () => {
	assert.deepEqual(postedTo(answers(true, false)), { sent: ["a1"], failed: [{ accountId: "a2", error: "Not today." }] });
	assert.deepEqual(postedTo({ results: [{ accountId: "a1", ok: false }, { ok: true }, null] }), { sent: [], failed: [{ accountId: "a1", error: "" }] });
	for (const nothing of [null, undefined, {}, { skipped: "no auto-post platform" }, { results: "x" }]) assert.deepEqual(postedTo(nothing), { sent: [], failed: [] });
});

test("a post sent before its time went out when it was sent", () => {
	assert.equal(wentOutAt({ status: "posted", scheduled_for: ahead(600), updated_at: ago(1) }), ago(1));
	// Numbers read later touch the row: its time stays.
	assert.equal(wentOutAt({ status: "posted", scheduled_for: ago(600), updated_at: ago(1) }), ago(600));
	assert.equal(wentOutAt({ status: "scheduled", scheduled_for: ago(600), updated_at: ago(900) }), ago(600));
	assert.equal(wentOutAt({ status: "posted", scheduled_for: null, updated_at: ago(1) }), ago(1));
});

test("a post went out to the accounts that took it, else to the ones it was given a time for", () => {
	assert.deepEqual(wentOutTo({ post_result: answers(true, false), selected_account_ids: ["a1", "a2"] }), ["a1"]);
	assert.deepEqual(wentOutTo({ post_result: null, selected_account_ids: ["a2"] }), ["a2"]);
	assert.deepEqual(wentOutTo({ selected_account_ids: null }), []);
});

// ── GET /api/pipeline-queue/approved ─────────────────────────────────────────

function pipelineTables(posting: unknown): Record<string, DbRow[]> {
	const [earlier, later] = [-3_600_000, 3_600_000].map((ms) => new Date(Date.now() + ms).toISOString());
	const row = (id: string, rest: DbRow): DbRow => ({ id, user_id: "owner", pipeline_id: "p1", updated_at: new Date().toISOString(), ...rest });
	return {
		pipeline_configs: [{ id: "p1", user_id: "owner", name: "Shop", generation_settings: { agent: { posting } } }],
		pipeline_shares: [{ pipeline_id: "p1", user_id: "editor", role: "editor" }],
		pipeline_queue: [
			row("timed", { status: "scheduled", scheduled_for: later }),
			row("waiting", { status: "approved" }),
			row("new", { status: "reviewing" }),
			row("wrong", { status: "failed", post_result: answers(false) }),
			row("refused at its time", { status: "scheduled", scheduled_for: earlier, post_result: answers(true, false), error: "Not today." }),
			row("being sent", { status: "posting" }),
			row("went out at its time", { status: "scheduled", scheduled_for: earlier }),
			row("went out", { status: "posted" }),
			row("could not be made", { status: "failed", error: "The video could not be made." }),
			row("elsewhere", { status: "approved", pipeline_id: "p2" }),
		],
	};
}
const list = async (userId: string | undefined, posting: unknown = {}) => {
	const { GET } = await import("../app/api/pipeline-queue/approved/route");
	const db = fakeTables(pipelineTables(posting));
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => fakeRest(db, new Request(input, init))) as typeof fetch;
	return callRoute(GET, "/api/pipeline-queue/approved?pipelineId=p1", userId ? { userId } : {});
};

test("the pipeline's owner reads its approved posts, and whether approving gives one a time", async () => {
	const { status, json } = await list("owner");
	assert.equal(status, 200);
	assert.deepEqual((json.items as DbRow[]).map((r) => r.id), ["wrong", "refused at its time", "being sent", "waiting", "timed"]);
	assert.equal(json.role, "owner");
	assert.equal(json.hasPostingTimes, false);

	const timed = await list("owner", { enabled: false, slots: [{ hour: 9, minute: 0 }] });
	assert.equal(timed.json.hasPostingTimes, true, "posting times count with Auto post off");

	const shared = await list("editor");
	assert.deepEqual([shared.json.role, (shared.json.items as DbRow[]).length], ["editor", 5]);
});

test("someone without the pipeline reads nothing", async () => {
	assert.equal((await list(undefined)).status, 401);
	const { status, json } = await list("stranger");
	assert.ok(status === 403 || status === 404, String(status));
	assert.equal(json.items, undefined);
});

// ── Post now ─────────────────────────────────────────────────────────────────

const COPY: PostCopy = { general: { caption: "It rains." } };
const item = (rest: Partial<ReviewQueueItem>): ReviewQueueItem => ({ id: "q1", source_video_url: "", start_sec: 0, end_sec: 8, selected_account_ids: ["a1"], ...rest });

/** Answers the two addresses Post now uses, and keeps what they were asked. */
function site(answer: { patch?: [number, unknown]; post?: [number, unknown] | "down" } = {}) {
	const asked: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		const method = init?.method ?? "GET";
		asked.push({ method, path: String(input), body });
		const given = method === "PATCH" ? (answer.patch ?? [200, { item: { ...item(body), status: body.status } }]) : (answer.post ?? [200, { ok: true, status: "posted", results: answers(true).results }]);
		if (given === "down") throw new TypeError("Failed to fetch");
		return new Response(JSON.stringify(given[1]), { status: given[0] });
	}) as typeof fetch;
	return asked;
}
const press = (row: Partial<ReviewQueueItem>, changed = false) => postNowPost({ item: item(row), accountIds: ["a1"], copy: COPY, changed });

test("Post now in review approves what the card shows, without a time, and sends it", async () => {
	const asked = site();
	const { outcome, item: after, saved } = await press({ status: "reviewing" });
	assert.deepEqual(asked.map((a) => `${a.method} ${a.path}`), ["PATCH /api/pipeline-queue", "POST /api/pipeline-queue/post"]);
	const { social_meta, ...sent } = asked[0].body;
	// With a time left on the row, or a new one given, a refusal would leave it on a calendar nobody holds.
	assert.deepEqual(sent, { id: "q1", status: "approved", selected_account_ids: ["a1"], autoSchedule: false, scheduled_for: null });
	assert.deepEqual((social_meta as { copy: PostCopy }).copy.general.caption, "It rains.");
	assert.deepEqual([outcome.sent, outcome.failed, after.status, saved], [["a1"], [], "posted", true]);
});

test("a post that is approved and was not changed goes straight out, and keeps its time when it is refused", async () => {
	for (const row of [{ status: "approved" }, { status: "scheduled", scheduled_for: new Date(Date.now() + 3_600_000).toISOString() }]) {
		const asked = site({ post: [409, { error: "Another schedule update is in progress." }] });
		const { outcome, item: after, saved } = await press(row);
		assert.deepEqual(asked.map((a) => a.method), ["POST"], row.status);
		assert.equal(outcome.refused, "Another schedule update is in progress.");
		assert.deepEqual([after.status, after.scheduled_for, saved], [row.status, (row as { scheduled_for?: string }).scheduled_for, true]);
	}
});

test("one that was changed, or that an account refused, is approved anew first; one that never finished cannot be", async () => {
	const cases: Array<[Partial<ReviewQueueItem>, boolean, string[]]> = [
		[{ status: "approved" }, true, ["PATCH", "POST"]],
		[{ status: "failed", post_result: answers(false) }, false, ["PATCH", "POST"]],
		[{ status: "approved", scheduled_for: new Date(Date.now() + 3_600_000).toISOString() }, false, ["PATCH", "POST"]],
		[{ status: "posting", updated_at: "2026-01-01T00:00:00.000Z" }, true, ["POST"]],
		// The card chose an account for a post that had none.
		[{ status: "approved", selected_account_ids: [] }, false, ["PATCH", "POST"]],
		[{ status: "approved", selected_account_ids: ["gone"] }, false, ["PATCH", "POST"]],
	];
	for (const [row, changed, methods] of cases) {
		const asked = site();
		const { saved } = await press(row, changed);
		assert.deepEqual(asked.map((a) => a.method), methods, JSON.stringify(row));
		assert.equal(saved, row.status !== "posting");
	}
});

test("nothing is sent when the change is refused, or when its scheduled post could not be taken back", async () => {
	const asked = site({ patch: [409, { error: "Already posted." }] });
	assert.deepEqual(await press({ status: "reviewing" }), { outcome: { sent: [], failed: [], refused: "Already posted." }, item: item({ status: "reviewing" }), saved: false });
	assert.equal(asked.length, 1);

	const held = site({ patch: [200, { item: item({ status: "approved" }), ghlSync: { ok: false, error: "It may still go out at its time." } }] });
	const { outcome, item: after } = await press({ status: "scheduled", scheduled_for: new Date(Date.now() + 3_600_000).toISOString() }, true);
	assert.deepEqual([outcome.refused, after.status, held.length], ["It may still go out at its time.", "approved", 1]);
});

test("an account's refusal is on the post afterwards; no answer is not called a refusal", async () => {
	site({ post: [200, { ok: false, status: "failed", results: answers(true, false).results }] });
	const { outcome, row } = await sendPostNow("q1");
	assert.deepEqual(outcome, { sent: ["a1"], failed: [{ accountId: "a2", error: "Not today." }] });
	assert.deepEqual([approvedState(row), row.error, postedTo(row.post_result)], ["failed", "Not today.", outcome]);

	site({ post: "down" });
	assert.deepEqual(await sendPostNow("q1"), { outcome: { sent: [], failed: [], noAnswer: true }, row: {} });
});
