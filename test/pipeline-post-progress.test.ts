/**
 * "Post now" keeps a record of what it has sent, so a run that takes over
 * after a crash does not post to the same account twice.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { planPostNowResume, readPostNowProgress } from "../lib/pipeline/post-progress";

describe("readPostNowProgress", () => {
	it("is null when nothing was recorded", () => {
		assert.equal(readPostNowProgress(null), null);
		assert.equal(readPostNowProgress({ results: [] }), null);
		assert.equal(readPostNowProgress({ post_now_progress: { done: [], inFlight: null } }), null);
		assert.equal(readPostNowProgress({ post_now_progress: "x" }), null);
	});

	it("reads sent accounts and the one in flight, dropping malformed entries", () => {
		const progress = readPostNowProgress({
			results: [],
			post_now_progress: {
				done: [{ accountId: "a", ghlPostId: "p1" }, { accountId: "b" }, { ghlPostId: "p3" }, null, "c"],
				inFlight: "d",
			},
		});
		assert.deepEqual(progress, {
			done: [{ accountId: "a", ghlPostId: "p1" }, { accountId: "b" }],
			inFlight: "d",
		});
	});
});

describe("planPostNowResume", () => {
	it("skips nothing without a record", () => {
		const plan = planPostNowResume(["a", "b"], null);
		assert.equal(plan.alreadySent.size, 0);
		assert.equal(plan.unknown, null);
	});

	it("does not send again to an account an earlier run reached", () => {
		const plan = planPostNowResume(["a", "b", "c"], { done: [{ accountId: "a", ghlPostId: "p1" }], inFlight: null });
		assert.deepEqual([...plan.alreadySent.keys()], ["a"]);
		assert.equal(plan.alreadySent.get("a")?.ghlPostId, "p1");
		assert.equal(plan.unknown, null);
	});

	it("reports the account that was mid-request when the run died", () => {
		const plan = planPostNowResume(["a", "b", "c"], { done: [{ accountId: "a" }], inFlight: "b" });
		assert.deepEqual([...plan.alreadySent.keys()], ["a"]);
		assert.equal(plan.unknown, "b");
	});

	it("an account recorded as sent is not also unknown", () => {
		const plan = planPostNowResume(["a"], { done: [{ accountId: "a" }], inFlight: "a" });
		assert.equal(plan.unknown, null);
		assert.equal(plan.alreadySent.has("a"), true);
	});

	it("ignores accounts that are no longer selected", () => {
		const plan = planPostNowResume(["c"], { done: [{ accountId: "a" }], inFlight: "b" });
		assert.equal(plan.alreadySent.size, 0);
		assert.equal(plan.unknown, null);
	});
});

describe("postPipelineQueueItem wiring", () => {
	const src = readFileSync(new URL("../lib/pipeline/post.ts", import.meta.url), "utf8");

	it("records the account and the receipt before the request to the publisher and the outcome after", () => {
		const intent = src.indexOf("await saveProgress(accountId)");
		const receipt = src.indexOf("await openReceipt(");
		const request = src.indexOf(".publish(");
		const outcome = src.indexOf("sent.push(");
		assert.ok(intent > 0, "the account is recorded before sending");
		assert.ok(receipt > intent, "the post history row is opened before sending");
		assert.ok(request > receipt, "the request comes after the record");
		assert.ok(outcome > request, "the outcome is recorded after the answer");
	});

	it("reads the earlier run's record and skips what it sent", () => {
		assert.match(src, /planPostNowResume\(accountIds, readPostNowProgress\(item\.post_result\)\)/);
		assert.match(src, /resume\.alreadySent\.get\(accountId\)/);
		assert.match(src, /POST_NOW_UNKNOWN_ERROR/);
	});

	it("the finished run stores results without the progress record", () => {
		assert.match(src, /post_result: \{ results \},/);
	});
});
