/**
 * In-memory livestream active-list view: skip/seek/loop/reorder.
 * never mutate nowPlaying path.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createStreamQueue } from "../workers/ai-image-video/src/stream-queue.mjs";

test("skip/loop advances without rewriting the playing path", () => {
	const q = createStreamQueue();
	q.setLoop(true);
	q.setItems([
		{ id: "a", path: "/data/stream/items/a.mp4" },
		{ id: "b", path: "/data/stream/items/b.mp4" },
	]);
	q.markPlaying("a", "/data/stream/items/a.mp4");
	const frozen = q.currentPath();
	assert.equal(q.nextReady()?.id, "b");
	q.reorder(["b", "a"]);
	assert.equal(q.currentPath(), frozen, "reorder must not mutate nowPlaying path");
	assert.equal(q.nowPlayingId(), "a");
	q.clearPlaying();
	assert.equal(q.nextReady()?.id, "b");
});

test("loop wraps; without loop the last item idles", () => {
	const q = createStreamQueue();
	q.setItems([{ id: "only", path: "/x" }]);
	q.setLoop(true);
	q.markPlaying("only", "/x");
	assert.equal(q.nextReady()?.id, "only");
	q.setLoop(false);
	assert.equal(q.nextReady(), null);
});

test("seek picks an item and time without changing its path", () => {
	const q = createStreamQueue();
	q.setItems([
		{ id: "a", path: "/a" },
		{ id: "b", path: "/b" },
	]);
	q.markPlaying("a", "/a");
	const hit = q.seek({ itemId: "b", timeSec: 12 });
	assert.equal(hit.item?.id, "b");
	assert.equal(hit.timeSec, 12);
	assert.equal(q.currentPath(), "/a");
});

test("setItems drops nowPlaying → skip; cut always skips", () => {
	const q = createStreamQueue();
	q.setItems([{ id: "a" }, { id: "b" }]);
	q.markPlaying("a", "/a");
	assert.equal(q.setItems([{ id: "b" }]).skip, true);
	q.markPlaying("b", "/b");
	assert.equal(q.setItems([{ id: "b" }, { id: "c" }], { cut: true }).skip, true);
});

test("reorder 409s when the membership set differs", () => {
	const q = createStreamQueue();
	q.setItems([{ id: "a" }, { id: "b" }]);
	assert.throws(() => q.reorder(["a"]), /set differs/);
});
