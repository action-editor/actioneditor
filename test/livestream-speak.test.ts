/**
 * Speak-queue FIFO, bargeIn, lookahead metadata.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createSpeakQueue } from "../workers/ai-image-video/src/stream-speak.mjs";

test("FIFO live turns; lookahead is stored not used to reorder", () => {
	const q = createSpeakQueue();
	const a = q.enqueue({ text: "first", delivery: "live", lookaheadSec: 1.2 });
	const b = q.enqueue({ text: "second", delivery: "live", lookaheadSec: 0.1 });
	assert.equal(q.nextLive()?.id, a.id);
	assert.equal(a.lookaheadSec, 1.2);
	q.markPlaying(a.id);
	assert.equal(q.nextLive()?.id, b.id);
});

test("bargeIn cancels pending/rendering/ready, not playing", () => {
	const q = createSpeakQueue();
	const playing = q.enqueue({ text: "now", delivery: "live" });
	q.markPlaying(playing.id);
	q.enqueue({ text: "wait", delivery: "live" });
	const barge = q.enqueue({ text: "barge", delivery: "live", bargeIn: true });
	const listed = q.list();
	assert.equal(listed.find((t) => t.id === playing.id)?.status, "playing");
	assert.equal(listed.filter((t) => t.status === "cancelled").length, 1);
	assert.equal(barge.status, "pending");
});

test("playlist delivery starts as rendering", () => {
	const q = createSpeakQueue();
	const t = q.enqueue({ text: "bake me", delivery: "playlist" });
	assert.equal(t.status, "rendering");
	q.markReady(t.id, "queue-1");
	assert.equal(q.list()[0]?.queueItemId, "queue-1");
	assert.equal(q.list()[0]?.status, "ready");
});

test("cancel one or all not-yet-playing", () => {
	const q = createSpeakQueue();
	const a = q.enqueue({ text: "a", delivery: "live" });
	q.enqueue({ text: "b", delivery: "live" });
	assert.equal(q.cancel(a.id).cancelled, 1);
	assert.equal(q.cancel().cancelled, 1);
});
