/**
 * Core posting for the queue against a fake publisher and in-memory tables:
 * the rules that keep a clip from
 * being posted twice hold whichever publisher holds the account.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { highLevelPublisher, toHighLevelPayload } from "../integrations/highlevel";
import { postPipelineQueueItem } from "../lib/pipeline/post";
import { queueReceiptKey, receiptIsPosted, receiptStatusFor } from "../lib/posting/idempotency";
import { activePublishers, canPostTo, publisherFor } from "../lib/posting/publishers";
import {
	cancelQueueItemPosts,
	insideLeadTime,
	type PipelineQueueItem,
	type PostingDeps,
	rescheduleQueueItem,
	scheduleQueueItem,
} from "../lib/posting/queue";
import { deleteQueueItem, type QueueItemToDelete } from "../lib/posting/delete-item";
import { clipHasGoneOut } from "../lib/posting/receipts";
import type { CancelResult, Publisher, PublishOutcome, PublishRequest } from "../lib/posting/types";
import { buildPlatformSettingsFromMeta } from "../lib/social/meta-llm";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { callRoute, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "posting-queue-test-secret";

const FUTURE = "2099-01-01T12:00:00.000Z";
const LATER = "2099-02-01T12:00:00.000Z";

interface Fake extends Publisher {
	published: PublishRequest[];
	cancelled: string[];
	moved: Array<{ id: string; to: string }>;
	next: Array<PublishOutcome | Error>;
	cancelAnswer: CancelResult;
}

function fakePublisher(id: string, opts: Partial<Publisher> = {}): Fake {
	let n = 0;
	const fake: Fake = {
		id,
		label: id,
		signupUrl: () => null,
		levels: () => ({ hosted: true, own: true }),
		platforms: [{ platform: "youtube", kinds: ["video"] }, { platform: "x", kinds: ["video", "text"] }],
		scheduling: { native: true, minLeadMs: 300_000, edit: true, cancel: true },
		reportsStatus: false,
		idempotent: false,
		mediaFetchedAt: "accept",
		published: [],
		cancelled: [],
		moved: [],
		next: [],
		cancelAnswer: "cancelled",
		connectMethods: async () => [],
		async publish(req) {
			fake.published.push(req);
			const planned = fake.next.shift();
			if (planned instanceof Error) throw planned;
			return planned ?? { state: req.scheduledFor ? "accepted" : "published", externalPostId: `${id}-post-${++n}`, payload: { sent: req.post.caption } };
		},
		async reschedule(receipt, scheduledFor) {
			fake.moved.push({ id: receipt.externalPostId ?? "", to: scheduledFor });
			return { state: "accepted", externalPostId: receipt.externalPostId ?? undefined };
		},
		async cancel(receipt) {
			fake.cancelled.push(receipt.externalPostId ?? "");
			return fake.cancelAnswer;
		},
		...opts,
	};
	return fake;
}

function account(id: string, publisher: string, platform = "youtube") {
	return {
		id,
		user_id: "u1",
		platform,
		display_name: `${platform} ${id}`,
		origin_id: null,
		ghl_account_id: `acct-${id}`,
		ghl_location_id: "loc1",
		publisher,
		external_account_id: `acct-${id}`,
		external_workspace_id: "loc1",
		hosting: "hosted",
		publisher_connection_id: null,
		status: "ok",
	};
}

function setup(accounts: ReturnType<typeof account>[], publishers: Fake[]) {
	const db = fakeTables(
		{
			pipeline_queue: [{ id: "q1", user_id: "u1", status: "scheduled", scheduled_for: FUTURE, updated_at: "2026-01-01T00:00:00.000Z", sync_lock_until: null }],
			user_social_connections: accounts,
			publish_receipts: [],
		},
		{ publish_receipts: ["idempotency_key"] },
	);
	const deps: PostingDeps = { supabase: db.client, publishers };
	const item: PipelineQueueItem = {
		id: "q1",
		user_id: "u1",
		status: "scheduled",
		source_video_url: "https://cdn.example.com/a.mp4",
		clip_title: "A clip",
		scheduled_for: FUTURE,
		selected_account_ids: accounts.map((a) => a.id),
		social_meta: { platforms: [{ platform: "youtube", description: "Hello.", tags: ["one"] }] },
	};
	return { db, deps, item };
}

const receipts = (db: FakeTables) => db.tables.publish_receipts as Array<Record<string, unknown>>;
const queueRow = (db: FakeTables) => db.tables.pipeline_queue[0] as Record<string, unknown>;

test("scheduling records the intent, calls each account's own publisher once, and keeps what came back", async () => {
	const hl = fakePublisher("highlevel");
	const up = fakePublisher("upload-post");
	const { db, deps, item } = setup([account("a", "highlevel"), account("b", "upload-post")], [hl, up]);

	const res = await scheduleQueueItem(item, deps);

	assert.equal(res.error, undefined);
	assert.equal(hl.published.length, 1);
	assert.equal(up.published.length, 1);
	assert.equal(hl.published[0].scheduledFor, FUTURE);
	assert.equal(hl.published[0].post.caption, "Hello.\n\n#one");
	assert.deepEqual(receipts(db).map((r) => [r.publisher, r.status, r.mode, r.idempotency_key]), [
		["highlevel", "accepted", "scheduled", queueReceiptKey("q1", "a", 0)],
		["upload-post", "accepted", "scheduled", queueReceiptKey("q1", "b", 0)],
	]);
	assert.equal(receipts(db)[0].external_post_id, "highlevel-post-1");
	assert.equal(queueRow(db).ghl_post_id, "highlevel-post-1");
	assert.equal(queueRow(db).status, "scheduled");
	assert.equal(queueRow(db).sync_lock_until, null, "the lease is released");
	assert.equal(res.ghlScheduledPostId, res.receiptId);
});

test("a post that cannot be recorded is not sent", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	db.failInsert.add("publish_receipts");

	const res = await scheduleQueueItem(item, deps);

	assert.equal(hl.published.length, 0);
	assert.match(res.error ?? "", /could not be recorded/);
	assert.equal(queueRow(db).status, "approved", "nothing accepted it, so the time is unpinned");
	assert.equal(queueRow(db).scheduled_for, null);
});

test("scheduling again cancels the earlier post first, and a failed cancel aborts the replacement", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	await scheduleQueueItem(item, deps);

	queueRow(db).updated_at = "2026-01-02T00:00:00.000Z";
	await scheduleQueueItem({ ...item, scheduled_for: LATER }, deps);
	assert.deepEqual(hl.cancelled, ["highlevel-post-1"]);
	assert.deepEqual(receipts(db).map((r) => [r.status, r.idempotency_key]), [
		["cancelled", queueReceiptKey("q1", "a", 0)],
		["accepted", queueReceiptKey("q1", "a", 1)],
	]);

	hl.cancelAnswer = "failed";
	queueRow(db).scheduled_for = FUTURE;
	const res = await scheduleQueueItem(item, deps);
	assert.match(res.error ?? "", /Could not cancel the existing post/);
	assert.equal(hl.published.length, 2, "no third post was created");
	assert.equal(receipts(db)[1].status, "accepted", "the live post stays on record");
	assert.deepEqual([queueRow(db).scheduled_for, res.item?.scheduled_for], [LATER, LATER], "the clip shows the time its post still has");
});

/** Two accounts of one service, which gives a post back for all but the accounts in `stuck`. */
function twoAccounts() {
	const stuck = new Set<string | null>();
	const hl = fakePublisher("highlevel", { label: "HighLevel" });
	hl.cancel = async (receipt) => (stuck.has(receipt.connectionId) ? "failed" : "cancelled");
	const made = setup([account("a", "highlevel"), account("b", "highlevel", "x")], [hl]);
	Object.assign(queueRow(made.db), { selected_account_ids: ["a", "b"] });
	const live = () => receipts(made.db).filter((r) => r.status === "accepted").map((r) => [r.connection_id, r.scheduled_for]);
	return { ...made, hl, stuck, live };
}
const HELD = "x: HighLevel did not take the earlier post back, so that one may still go out at its time.";

test("a post that cannot be taken back costs the clip's other accounts nothing, and none gets two", async () => {
	const { db, deps, item, stuck, live } = twoAccounts();
	await scheduleQueueItem(item, deps);
	stuck.add("b");
	const moved = await scheduleQueueItem({ ...item, scheduled_for: LATER }, deps);
	assert.deepEqual([moved.partial, moved.error, queueRow(db).status, queueRow(db).error], [true, HELD, "scheduled", HELD]);
	assert.deepEqual(live(), [["b", FUTURE], ["a", LATER]]);

	// Its other account has no post either, when the service refuses the new one: the clip shows the time of the one it has.
	const refused = twoAccounts();
	await scheduleQueueItem(refused.item, refused.deps);
	refused.stuck.add("b");
	refused.hl.next.push({ state: "failed", code: "provider", message: "token expired" });
	queueRow(refused.db).scheduled_for = LATER;
	const none = await scheduleQueueItem({ ...refused.item, scheduled_for: LATER }, refused.deps);
	assert.equal(none.error, `${HELD}; youtube: token expired`);
	assert.deepEqual([queueRow(refused.db).status, queueRow(refused.db).scheduled_for, refused.live()], ["scheduled", FUTURE, [["b", FUTURE]]]);

	// Taken back after all, it is made anew like the rest.
	stuck.clear();
	assert.equal((await scheduleQueueItem({ ...item, scheduled_for: LATER }, deps)).error, undefined);
	assert.deepEqual(live(), [["a", LATER], ["b", LATER]]);
});

test("a stuck post of an account the clip no longer goes to is told, and the others go on", async () => {
	const off = twoAccounts();
	await scheduleQueueItem(off.item, off.deps);
	off.stuck.add("b");
	const res = await scheduleQueueItem({ ...off.item, selected_account_ids: ["a"], scheduled_for: LATER }, off.deps);
	assert.equal(res.error, HELD);
	assert.deepEqual(off.live(), [["b", FUTURE], ["a", LATER]]);

	// Removed from the site, that account may be back under another id: only one whose own post was taken back goes on.
	const gone = twoAccounts();
	await scheduleQueueItem(gone.item, gone.deps);
	receipts(gone.db)[1].connection_id = null;
	gone.stuck.add(null);
	gone.db.tables.user_social_connections.push(account("c", "highlevel", "x"));
	assert.equal((await scheduleQueueItem({ ...gone.item, selected_account_ids: ["a", "c"], scheduled_for: LATER }, gone.deps)).error, HELD);
	assert.deepEqual(gone.live(), [[null, FUTURE], ["a", LATER]]);
	const only = await scheduleQueueItem({ ...gone.item, selected_account_ids: ["c"] }, gone.deps);
	assert.match(only.error ?? "", /Could not cancel the existing post/);
	assert.equal(gone.hl.published.length, 3);
});

test("accounts that cannot be read leave a scheduled post as it is", async () => {
	const { db, deps, item, live } = twoAccounts();
	await scheduleQueueItem(item, deps);
	db.client.from = ((from) => (table: string) => {
		if (table !== "user_social_connections") return from(table);
		return { select: () => ({ in: async () => ({ data: null, error: { message: "connection lost" } }) }) };
	})(db.client.from) as typeof db.client.from;
	queueRow(db).scheduled_for = LATER;
	const res = await scheduleQueueItem({ ...item, scheduled_for: LATER }, deps);
	assert.match(res.error ?? "", /accounts could not be read, so nothing was sent.*previous schedule is still in place/);
	assert.deepEqual([live(), queueRow(db).scheduled_for], [[["a", FUTURE], ["b", FUTURE]], FUTURE]);
});

test("one account failing is partial: the other stays scheduled and the error names the platform", async () => {
	const hl = fakePublisher("highlevel");
	const up = fakePublisher("upload-post");
	up.next.push({ state: "failed", code: "daily_cap", message: "Daily cap reached" });
	const { db, deps, item } = setup([account("a", "highlevel"), account("b", "upload-post")], [hl, up]);

	const res = await scheduleQueueItem(item, deps);

	assert.equal(res.partial, true);
	assert.match(res.error ?? "", /youtube: Daily cap reached/);
	assert.deepEqual(receipts(db).map((r) => [r.status, r.error_code]), [["accepted", null], ["failed", "daily_cap"]]);
	assert.equal(queueRow(db).status, "scheduled");
});

test("no answer is unknown: it is reported, kept on record and never retried", async () => {
	const hl = fakePublisher("highlevel");
	hl.next.push({ state: "unknown", message: "timed out" });
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);

	const res = await scheduleQueueItem(item, deps);

	assert.equal(hl.published.length, 1);
	assert.equal(receipts(db)[0].status, "unknown");
	assert.match(res.error ?? "", /not known whether this was posted/);
});

test("a publisher that throws is a failure with its message, not a crash", async () => {
	const hl = fakePublisher("highlevel");
	hl.next.push(new Error("token expired"));
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	const res = await scheduleQueueItem(item, deps);
	assert.match(res.error ?? "", /token expired/);
	assert.equal(receipts(db)[0].status, "failed");
});

test("a time inside the publisher's lead is posted now and the clip is marked posted", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	const soon = new Date(Date.now() + 60_000).toISOString();

	const res = await scheduleQueueItem({ ...item, scheduled_for: soon }, deps);

	assert.equal(hl.published[0].scheduledFor, null);
	assert.equal(res.postedImmediately, true);
	assert.deepEqual([receipts(db)[0].status, receipts(db)[0].mode], ["published", "now"]);
	assert.equal(queueRow(db).status, "posted");
});

test("an account nothing here can post to is skipped; with none left the clip goes back to approved", async () => {
	const hl = fakePublisher("highlevel", { supportsPlatform: (p) => p !== "x" });
	const up = fakePublisher("upload-post");
	// X on HighLevel: no. X on a publisher that lists it: yes.
	assert.equal(canPostTo({ publisher: "highlevel", platform: "twitter" }, undefined, {}, [hl, up]), false);
	assert.equal(canPostTo({ publisher: "upload-post", platform: "x" }, undefined, {}, [hl, up]), true);
	assert.equal(canPostTo({ publisher: "none", platform: "youtube" }, undefined, {}, [hl, up]), false);

	const { db, deps, item } = setup([account("a", "highlevel", "x"), account("c", "none")], [hl, up]);
	const res = await scheduleQueueItem(item, deps);
	assert.equal(res.error, undefined);
	assert.equal(hl.published.length, 0);
	assert.equal(queueRow(db).status, "approved");
	assert.deepEqual(queueRow(db).post_result, { skipped: "no auto-post platform" });
});

test("a clip changed while it was being sent has this attempt's posts taken back", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	const publish = hl.publish.bind(hl);
	hl.publish = async (req, ctx) => {
		queueRow(db).updated_at = "2026-06-01T00:00:00.000Z"; // the user edits the clip mid-sync
		return publish(req, ctx);
	};

	const res = await scheduleQueueItem(item, deps);

	assert.match(res.error ?? "", /changed while it was being sent/);
	assert.deepEqual(hl.cancelled, ["highlevel-post-1"]);
	assert.equal(receipts(db)[0].status, "cancelled");
});

test("reschedule moves posts in place; a publisher that cannot edit reports failure so the caller recreates", async () => {
	const hl = fakePublisher("highlevel");
	const fixed = fakePublisher("upload-post", { scheduling: { native: true, minLeadMs: 0, edit: false, cancel: true } });
	const { db, deps, item } = setup([account("a", "highlevel"), account("b", "upload-post")], [hl, fixed]);
	await scheduleQueueItem(item, deps);

	const moved = await rescheduleQueueItem("q1", "u1", LATER, deps);

	assert.deepEqual(moved, { rescheduled: 1, failed: 1 });
	assert.deepEqual(hl.moved, [{ id: "highlevel-post-1", to: LATER }]);
	assert.equal(receipts(db)[0].scheduled_for, LATER);
	// Inside the lead, nothing can be moved.
	const soon = new Date(Date.now() + 60_000).toISOString();
	assert.deepEqual(await rescheduleQueueItem("q1", "u1", soon, deps), { rescheduled: 0, failed: 2 });
});

test("cancel closes every open post, leaves published ones alone, and reports a post that is still live", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel"), account("b", "highlevel")], [hl]);
	await scheduleQueueItem(item, deps);
	receipts(db)[1].status = "published";

	assert.deepEqual(await cancelQueueItemPosts("q1", "u1", deps), { cancelled: 1, failed: 0, heldBy: [], takenBack: ["a"], held: [] });
	assert.deepEqual(receipts(db).map((r) => r.status), ["cancelled", "published"]);
	assert.equal(queueRow(db).ghl_post_id, null);

	receipts(db)[0].status = "accepted";
	hl.cancelAnswer = "failed";
	queueRow(db).ghl_post_id = "highlevel-post-1";
	const held = [{ connectionId: "a", platform: "youtube", label: "highlevel", scheduledFor: FUTURE }];
	assert.deepEqual(await cancelQueueItemPosts("q1", "u1", deps), { cancelled: 0, failed: 1, heldBy: ["highlevel"], takenBack: [], held });
	assert.equal(queueRow(db).ghl_post_id, "highlevel-post-1", "the pointer stays while the post is live");

	// A publisher removed from this install cannot cancel: the post counts as still live.
	assert.deepEqual(await cancelQueueItemPosts("q1", "u1", { ...deps, publishers: [] }), { cancelled: 0, failed: 1, heldBy: ["highlevel"], takenBack: [], held });
});

/** HighLevel says nothing when a post goes out: its time passes, and the clip and its receipt still read as before. */
function timePasses(db: FakeTables): string {
	const at = new Date(Date.now() - 5 * 60_000).toISOString();
	queueRow(db).scheduled_for = at;
	for (const r of receipts(db)) if (r.status === "accepted") r.scheduled_for = at;
	return at;
}

test("a clip that went out at its time is neither taken back nor posted again (Upcoming offers Change time for 15 minutes more)", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	await scheduleQueueItem(item, deps);
	const at = timePasses(db);

	assert.deepEqual(await rescheduleQueueItem("q1", "u1", LATER, deps), { rescheduled: 0, failed: 1 });
	assert.deepEqual(await cancelQueueItemPosts("q1", "u1", deps), { cancelled: 0, failed: 0, heldBy: [], takenBack: [], held: [] });
	assert.equal(queueRow(db).ghl_post_id, "highlevel-post-1", "the clip still says which post it is");
	// The route wrote the new time before it asked.
	Object.assign(queueRow(db), { status: "scheduled", scheduled_for: LATER });
	const res = await scheduleQueueItem({ ...item, scheduled_for: LATER }, deps);

	assert.match(res.error ?? "", /already been posted/);
	assert.deepEqual([hl.published.length, hl.moved, hl.cancelled], [1, [], []], "the publisher hears nothing more");
	assert.deepEqual([res.item?.status, res.item?.scheduled_for, queueRow(db).status, queueRow(db).scheduled_for], ["posted", at, "posted", at]);
	assert.deepEqual(receipts(db).map((r) => r.status), ["published"]);
});

test("an account gets a clip once: one that has it is left out, whoever schedules or posts again", async () => {
	const hl = fakePublisher("highlevel");
	const first = setup([account("a", "highlevel"), account("b", "highlevel")], [hl]);
	await scheduleQueueItem({ ...first.item, selected_account_ids: ["a"] }, first.deps);
	timePasses(first.db);
	queueRow(first.db).scheduled_for = LATER;
	const more = await scheduleQueueItem({ ...first.item, scheduled_for: LATER }, first.deps);
	assert.equal(more.error, undefined);
	assert.deepEqual(hl.published.map((r) => [r.account.connectionId, r.scheduledFor]), [["a", FUTURE], ["b", LATER]]);

	// A publisher that reports back is asked, and its word holds.
	const up = fakePublisher("upload-post", { reportsStatus: true, status: async () => ({ state: "published", externalPostId: "x" }) });
	const asked = setup([account("c", "upload-post")], [up]);
	await scheduleQueueItem(asked.item, asked.deps);
	assert.match((await scheduleQueueItem({ ...asked.item, scheduled_for: LATER }, asked.deps)).error ?? "", /already been posted/);
	assert.deepEqual([up.published.length, up.cancelled], [1, []]);

	// Post now, where the first try reached one account of two.
	const sent: string[] = [];
	const real = highLevelPublisher.publish;
	highLevelPublisher.publish = async (req) => {
		sent.push(req.account.connectionId);
		return req.account.connectionId === "b" && sent.length === 2 ? { state: "failed", code: "provider", message: "token expired" } : { state: "published", externalPostId: `hl-${sent.length}` };
	};
	try {
		const { db, item } = setup([account("a", "highlevel"), account("b", "highlevel")], []);
		pipelineClip(item, db, []);
		assert.equal((await postPipelineQueueItem("u1", "q1", db.client)).status, "failed");
		queueRow(db).status = "approved";
		assert.equal((await postPipelineQueueItem("u1", "q1", db.client)).status, "posted");
		assert.deepEqual(sent, ["a", "b", "b"]);
	} finally {
		highLevelPublisher.publish = real;
	}
});

test("a scheduled clip that one account refused can still go to that one after its time", async () => {
	const refused: PublishOutcome = { state: "failed", code: "provider", message: "token expired" };
	const partly = async () => {
		const hl = fakePublisher("highlevel");
		hl.next = [{ state: "accepted", externalPostId: "hl-a" }, refused];
		const made = setup([account("a", "highlevel"), account("b", "highlevel")], [hl]);
		pipelineClip(made.item, made.db, []);
		assert.equal((await scheduleQueueItem(made.item, made.deps)).partial, true);
		timePasses(made.db);
		return { ...made, hl };
	};

	const { db, deps, item, hl } = await partly();
	const out = (accounts: string[]) => clipHasGoneOut(db.client, { ...queueRow(db), id: "q1", user_id: "u1", selected_account_ids: accounts });
	assert.deepEqual([await out(["a", "b"]), await out(["b"]), await out(["a"])], [false, false, true]);
	assert.equal((await scheduleQueueItem({ ...item, scheduled_for: LATER }, deps)).error, undefined);
	assert.deepEqual(hl.published.map((r) => r.account.connectionId), ["a", "b", "b"]);

	const sent: string[] = [];
	const real = highLevelPublisher.publish;
	highLevelPublisher.publish = async (req) => {
		sent.push(req.account.connectionId);
		return { state: "published", externalPostId: "hl-now" };
	};
	try {
		const now = await partly();
		assert.equal((await postPipelineQueueItem("u1", "q1", now.db.client)).status, "posted");
		assert.deepEqual(sent, ["b"], "Post now sends it to the one without it");

		const all = await partly();
		Object.assign(receipts(all.db)[1], { status: "accepted", scheduled_for: queueRow(all.db).scheduled_for });
		await assert.rejects(postPipelineQueueItem("u1", "q1", all.db.client), /already handed to the publisher/);
		assert.deepEqual([sent.length, queueRow(all.db).status], [1, "posted"]);
	} finally {
		highLevelPublisher.publish = real;
	}
});

/** A clip of pipeline p1 with the text AI copy left on it, whose settings nobody chose. */
function pipelineClip(item: PipelineQueueItem, db: FakeTables, publishingProfiles: unknown[]): PipelineQueueItem {
	const social_meta = {
		platforms: [{ platform: "youtube", title: "A title", description: "Hello.", tags: ["one"] }],
		platform_settings: buildPlatformSettingsFromMeta([]),
	};
	db.tables.pipeline_configs = [{ id: "p1", user_id: "u1", generation_settings: { publishingProfiles } }];
	Object.assign(queueRow(db), { pipeline_id: "p1", source_video_url: item.source_video_url, selected_account_ids: item.selected_account_ids, social_meta });
	return { ...item, pipeline_id: "p1", social_meta };
}
const card = (accountId: string, privacyLevel: string) => ({ id: accountId, scope: "account", accountId, platform: "youtube", post: true, settings: { privacyLevel, categoryId: "" } });
/** Who sees the post, as HighLevel is told. */
const privacySent = (req: PublishRequest) => toHighLevelPayload(req.post, req.account.externalAccountId, req.scheduledFor).youtubePostDetails?.privacyLevel;

test("an account set to Private in the pipeline's Publish settings is scheduled as private (2026-12-26: it went out public)", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel"), account("b", "highlevel")], [hl]);

	const res = await scheduleQueueItem(pipelineClip(item, db, [card("a", "private")]), deps);

	assert.equal(res.error, undefined);
	assert.deepEqual(hl.published.map((req) => [req.account.connectionId, privacySent(req)]), [["a", "private"], ["b", "public"]]);
});

test("Post now sends the same settings as a scheduled post", async () => {
	const sent: PublishRequest[] = [];
	const real = highLevelPublisher.publish;
	highLevelPublisher.publish = async (req) => {
		sent.push(req);
		return { state: "published", externalPostId: "hl-1" };
	};
	try {
		const { db, item } = setup([account("a", "highlevel"), account("b", "highlevel")], []);
		pipelineClip(item, db, [card("a", "unlisted")]);
		const res = await postPipelineQueueItem("u1", "q1", db.client);
		assert.equal(res.ok, true, JSON.stringify(res.results));
		assert.deepEqual(sent.map((req) => [req.account.connectionId, privacySent(req)]), [["a", "unlisted"], ["b", "public"]]);
	} finally {
		highLevelPublisher.publish = real;
	}
});

test("Post now, where one account's earlier post cannot be taken back: the other is posted to, and that one gets no second", async () => {
	const kept = { publish: highLevelPublisher.publish, cancel: highLevelPublisher.cancel };
	const sent: string[] = [];
	const { db, deps, item, stuck, live } = twoAccounts();
	Object.assign(highLevelPublisher, {
		cancel: async (receipt: { connectionId: string | null }) => (stuck.has(receipt.connectionId) ? "failed" : "cancelled"),
		publish: async (req: PublishRequest): Promise<PublishOutcome> => {
			sent.push(req.account.connectionId);
			return { state: "published", externalPostId: `hl-now-${sent.length}` };
		},
	});
	try {
		pipelineClip(item, db, []);
		await scheduleQueueItem(item, deps);
		stuck.add("b");
		const res = await postPipelineQueueItem("u1", "q1", db.client);
		assert.deepEqual(sent, ["a"]);
		assert.deepEqual(res.results.map((r) => [r.accountId, r.ok]), [["b", false], ["a", true]]);
		assert.match(String(queueRow(db).error), /HighLevel did not take the earlier post back/);
		assert.deepEqual(live(), [["b", FUTURE]]);

		// Nobody left to post to: the clip waits as it did.
		queueRow(db).status = "scheduled";
		queueRow(db).selected_account_ids = ["b"];
		await assert.rejects(postPipelineQueueItem("u1", "q1", db.client), /Could not cancel the existing scheduled post/);
		assert.deepEqual([sent, queueRow(db).status], [["a"], "scheduled"]);
	} finally {
		Object.assign(highLevelPublisher, kept);
	}
});

test("a new time, a new text or a new order from the page or an AI app: one stuck post does not take the other account's away", async () => {
	const { PATCH } = await import("../app/api/pipeline-queue/route");
	const { POST } = await import("../app/api/pipeline-queue/reorder/route");
	const { queueTools } = await import("../lib/mcp/tools/queue");
	const kept = { publish: highLevelPublisher.publish, cancel: highLevelPublisher.cancel, reschedule: highLevelPublisher.reschedule };
	const isStuck = (receipt: { connectionId: string | null }) => receipt.connectionId === "b";
	const refusal: PublishOutcome = { state: "failed", code: "provider", message: "This post cannot be edited." };
	Object.assign(highLevelPublisher, {
		cancel: async (receipt: { connectionId: string | null }) => (isStuck(receipt) ? "failed" : "cancelled"),
		reschedule: async (receipt: { connectionId: string | null }): Promise<PublishOutcome> => (isStuck(receipt) ? refusal : { state: "accepted" }),
		publish: async (): Promise<PublishOutcome> => ({ state: "accepted", externalPostId: "hl-new" }),
	});
	const posting = { publish: "next_slot", autoApprove: false, slots: [{ hour: 9 }], activeDays: [0, 1, 2, 3, 4, 5, 6], timezone: "UTC" };
	const tables = () => ({
		pipeline_configs: [{ id: "p1", user_id: "u1", generation_settings: { agent: { posting } } }],
		pipeline_queue: [{ id: "q1", user_id: "u1", pipeline_id: "p1", status: "scheduled", scheduled_for: FUTURE, source_video_url: "https://cdn.example.com/a.mp4", selected_account_ids: ["a", "b"], ghl_post_id: "hl-a", updated_at: "2026-01-01T00:00:00.000Z", social_meta: {} }],
		user_social_connections: [account("a", "highlevel"), account("b", "highlevel", "x")],
		publish_receipts: ["a", "b"].map((id) => ({ id: `r-${id}`, pipeline_queue_id: "q1", user_id: "u1", connection_id: id, platform: id === "a" ? "youtube" : "x", publisher: "highlevel", status: "accepted", mode: "scheduled", scheduled_for: FUTURE, external_post_id: `hl-${id}` })),
	});
	const live = (rows: Array<Record<string, unknown>>) => rows.filter((r) => r.status === "accepted").map((r) => [r.connection_id, r.scheduled_for]);
	try {
		for (const body of [{ status: "scheduled", scheduled_for: LATER }, { social_meta: { platforms: [{ platform: "youtube", description: "A new text." }] } }]) {
			const db: Record<string, Array<Record<string, unknown>>> = tables();
			restDatabase(db);
			const { status, json } = await callRoute(PATCH, "/api/pipeline-queue", { userId: "u1", method: "PATCH", body: { id: "q1", ...body } });
			assert.deepEqual([status, (json.ghlSync as { error?: string }).error], [200, HELD], JSON.stringify(json));
			assert.deepEqual(live(db.publish_receipts), [["b", FUTURE], ["a", body.scheduled_for ?? FUTURE]]);
		}
		const page: Record<string, Array<Record<string, unknown>>> = tables();
		restDatabase(page);
		const ordered = await callRoute(POST, "/api/pipeline-queue/reorder", { userId: "u1", method: "POST", body: { pipelineId: "p1", orderedIds: ["q1"] } });
		assert.equal((ordered.json.results as Array<{ error?: string }>)[0].error, HELD, JSON.stringify(ordered.json));
		assert.deepEqual(live(page.publish_receipts).map(([id]) => id), ["b", "a"]);

		// An AI app that wants the clip on other accounts: it is told, and the clip names what it still has.
		const db = fakeTables(tables());
		const approve = queueTools.find((t) => t.name === "queue_approve")?.handler;
		await assert.rejects(Promise.resolve(approve?.({ id: "q1", accountIds: ["c"] }, { supabase: db.client, userId: "u1" })), /the clip keeps that account; the accounts whose post was taken back were left out/);
		assert.deepEqual([(queueRow(db).selected_account_ids as string[]), queueRow(db).status, live(receipts(db))], [["b"], "scheduled", [["b", FUTURE]]]);
	} finally {
		Object.assign(highLevelPublisher, kept);
	}
});

/** The database without an answer to one table's reads. */
const withoutTable = (db: FakeTables, name: string) => {
	const gone = { select: () => gone, eq: () => gone, maybeSingle: async () => ({ data: null, error: { message: "connection lost" } }) };
	const { from } = db.client;
	db.client.from = (table: string) => (table === name ? gone : from(table));
};

test("when the pipeline's settings cannot be read nothing is sent, and a post already scheduled stays", async () => {
	const hl = fakePublisher("highlevel");
	const first = setup([account("a", "highlevel")], [hl]);
	const clip = pipelineClip(first.item, first.db, [card("a", "private")]);
	withoutTable(first.db, "pipeline_configs");
	const res = await scheduleQueueItem(clip, first.deps);
	assert.match(res.error ?? "", /posting settings \(privacy, post type, required text\) could not be read, so nothing was sent/);
	assert.equal(hl.published.length, 0);
	assert.equal(queueRow(first.db).status, "approved");

	const again = setup([account("a", "highlevel")], [hl]);
	const live = pipelineClip(again.item, again.db, [card("a", "private")]);
	await scheduleQueueItem(live, again.deps);
	withoutTable(again.db, "pipeline_configs");
	const moved = await scheduleQueueItem({ ...live, scheduled_for: LATER }, again.deps);
	assert.match(moved.error ?? "", /The previous schedule is still in place/);
	assert.deepEqual([hl.published.length, hl.cancelled.length], [1, 0], "the post at its first time is neither doubled nor taken down");
	assert.equal(receipts(again.db)[0].status, "accepted");
	assert.equal(queueRow(again.db).status, "scheduled");

	const now = setup([account("a", "highlevel")], []);
	pipelineClip(now.item, now.db, [card("a", "private")]);
	Object.assign(queueRow(now.db), { status: "approved", scheduled_for: null });
	withoutTable(now.db, "pipeline_configs");
	// Its first reader of the pipeline is the avatar rule; posting's own read is what must stop it.
	await assert.rejects(postPipelineQueueItem("u1", "q1", now.db.client), /could not be read, so nothing was sent/);
	assert.equal(queueRow(now.db).status, "approved", "the clip waits as it did");
});

test("the pipeline's required text is in every post, from the same read as its settings: a second read that failed left it out", async () => {
	const rule = { id: "r1", scopeMode: "platform", platform: "all", field: "description", position: "append", text: "Ad, paid partnership" };
	const settings = { publishingProfiles: [card("a", "private")], requiredText: { rules: [rule] } };
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	const clip = pipelineClip(item, db, []);
	(db.tables.pipeline_configs[0] as Record<string, unknown>).generation_settings = settings;
	// The first read of the pipeline answers, any later one does not.
	const { from } = db.client;
	let reads = 0;
	db.client.from = (table: string) => {
		if (table !== "pipeline_configs" || ++reads === 1) return from(table);
		const gone = { select: () => gone, eq: () => gone, maybeSingle: async () => ({ data: null, error: { message: "connection lost" } }) };
		return gone;
	};
	const res = await scheduleQueueItem(clip, deps);
	assert.equal(res.error, undefined);
	assert.match(hl.published[0].post.caption, /Ad, paid partnership/);
	assert.equal(privacySent(hl.published[0]), "private");

	// Post now reads the pipeline first for the avatar rule, then once for posting.
	const sent: PublishRequest[] = [];
	const real = highLevelPublisher.publish;
	highLevelPublisher.publish = async (req) => {
		sent.push(req);
		return { state: "published", externalPostId: "hl-1" };
	};
	try {
		const now = setup([account("a", "highlevel")], []);
		pipelineClip(now.item, now.db, []);
		(now.db.tables.pipeline_configs[0] as Record<string, unknown>).generation_settings = settings;
		assert.equal((await postPipelineQueueItem("u1", "q1", now.db.client)).ok, true);
		assert.match(sent[0].post.caption, /Ad, paid partnership/);
	} finally {
		highLevelPublisher.publish = real;
	}
});

const toDelete = (db: FakeTables): QueueItemToDelete => ({ id: "q1", user_id: "u1", status: String(queueRow(db)?.status ?? ""), clip_title: "A clip", pipeline_id: null });

test("a clip is deleted only once its post is taken back; kept, it still says the post is out there", async () => {
	const hl = fakePublisher("highlevel", { label: "HighLevel" });
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	await scheduleQueueItem(item, deps);

	hl.cancelAnswer = "failed";
	const kept = await deleteQueueItem(db.client, toDelete(db), { decidedBy: "u1" }, deps);
	assert.equal(kept.ok, false);
	assert.deepEqual(kept.ok ? null : [kept.status, kept.code, kept.heldBy], [409, "post_still_live", "HighLevel"]);
	assert.match(kept.ok ? "" : kept.error, /could not be taken back from HighLevel, so it may still go out/);
	assert.equal(queueRow(db)?.id, "q1", "the clip is still there");
	assert.equal(receipts(db)[0].status, "accepted", "and its post stays on record");

	hl.cancelAnswer = "cancelled";
	assert.deepEqual(await deleteQueueItem(db.client, toDelete(db), { decidedBy: "u1" }, deps), { ok: true });
	assert.equal(db.tables.pipeline_queue.length, 0);
	assert.equal(receipts(db)[0].status, "cancelled");
});

test("a clip kept because of one account's post names only that account; scheduled again, the other gets its post back", async () => {
	const { db, deps, item, stuck, live } = twoAccounts();
	await scheduleQueueItem(item, deps);
	stuck.add("b");
	const kept = await deleteQueueItem(db.client, toDelete(db), { decidedBy: "u1" }, deps);
	assert.deepEqual(kept.ok ? null : [kept.heldBy, kept.takenBack], ["HighLevel", 1]);
	assert.match(kept.ok ? "" : kept.error, /The clip was kept, without the accounts whose post was taken back/);
	assert.deepEqual([queueRow(db).selected_account_ids, live()], [["b"], [["b", FUTURE]]]);

	assert.equal((await scheduleQueueItem(item, deps)).error, HELD);
	assert.deepEqual(live(), [["b", FUTURE], ["a", FUTURE]]);
});

test("a post that cannot be taken back by anyone here (account gone, no answer) leaves a way to delete the clip", async () => {
	const hl = fakePublisher("highlevel");
	const { db, deps, item } = setup([account("a", "highlevel")], [hl]);
	await scheduleQueueItem(item, deps);
	const without: PostingDeps = { ...deps, publishers: [] };
	const kept = await deleteQueueItem(db.client, toDelete(db), { decidedBy: "u1" }, without);
	assert.equal(kept.ok, false);
	assert.deepEqual(await deleteQueueItem(db.client, toDelete(db), { decidedBy: "u1", anyway: true }, without), { ok: true });
	assert.equal(db.tables.pipeline_queue.length, 0);
});

test("a clip whose posts cannot be looked up is kept; one that was never sent, or went out, is deleted", async () => {
	const hl = fakePublisher("highlevel");
	const unread = setup([account("a", "highlevel")], [hl]);
	await scheduleQueueItem(unread.item, unread.deps);
	const { from } = unread.db.client;
	unread.db.client.from = (table: string) => {
		if (table === "publish_receipts") throw new Error("connection lost");
		return from(table);
	};
	const kept = await deleteQueueItem(unread.db.client, toDelete(unread.db), { decidedBy: "u1" }, unread.deps);
	assert.equal(kept.ok, false);
	assert.match(kept.ok ? "" : kept.error, /could not be taken back, so it may still go out/);
	assert.equal(unread.db.tables.pipeline_queue.length, 1);

	const fresh = setup([account("a", "highlevel")], [hl]);
	Object.assign(queueRow(fresh.db), { status: "reviewing", scheduled_for: null });
	assert.deepEqual(await deleteQueueItem(fresh.db.client, toDelete(fresh.db), { decidedBy: "u1" }, fresh.deps), { ok: true });

	const out = setup([account("a", "highlevel")], [hl]);
	await scheduleQueueItem(out.item, out.deps);
	receipts(out.db)[0].scheduled_for = "2020-01-01T00:00:00.000Z";
	hl.cancelAnswer = "failed";
	assert.deepEqual(await deleteQueueItem(out.db.client, toDelete(out.db), { decidedBy: "u1" }, out.deps), { ok: true });
});

test("the registry: SOCIAL_PUBLISHERS narrows, and a row with no publisher reads as HighLevel", () => {
	const all = [fakePublisher("highlevel"), fakePublisher("upload-post")];
	assert.deepEqual(activePublishers({}, all).map((p) => p.id), ["highlevel", "upload-post"]);
	assert.deepEqual(activePublishers({ SOCIAL_PUBLISHERS: "upload-post" }, all).map((p) => p.id), ["upload-post"]);
	assert.deepEqual(activePublishers({ SOCIAL_PUBLISHERS: "none" }, all), []);
	assert.equal(publisherFor(null, {}, all)?.id, "highlevel");
	assert.equal(publisherFor("highlevel", { SOCIAL_PUBLISHERS: "upload-post" }, all), null);
});

test("pure rules: keys, statuses, lead time, and when an accepted post counts as posted", () => {
	assert.equal(queueReceiptKey("q", "c", 2), "q:c:2");
	assert.equal(receiptStatusFor({ state: "accepted" }), "accepted");
	assert.equal(receiptStatusFor({ state: "failed", code: "plan", message: "" }), "failed");
	assert.equal(receiptStatusFor({ state: "unknown" }), "unknown");
	assert.equal(insideLeadTime(null, 0), true);
	assert.equal(insideLeadTime("nonsense", 0), true);
	assert.equal(insideLeadTime(FUTURE, 300_000), false);
	const past = "2020-01-01T00:00:00.000Z";
	assert.equal(receiptIsPosted({ status: "accepted", scheduledFor: past }, false), true, "HighLevel is taken at its word once the time passes");
	assert.equal(receiptIsPosted({ status: "accepted", scheduledFor: past }, true), false, "a publisher that reports status has to say so");
	assert.equal(receiptIsPosted({ status: "accepted", scheduledFor: FUTURE }, false), false);
	assert.equal(receiptIsPosted({ status: "published", scheduledFor: FUTURE }, true), true);
});
