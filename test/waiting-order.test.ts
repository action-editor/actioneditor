/**
 * The order of the posts waiting for a time in the bar, and deleting a post
 * from the bar.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { moveBefore, moveBy, waitingOrderToWrite } from "../lib/pipeline/waiting-order";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a dragged post lands where the row it was dropped on is", () => {
	const ids = ["a", "b", "c", "d"];
	assert.deepEqual(moveBefore(ids, "d", "b"), ["a", "d", "b", "c"], "dragged up: before the row");
	assert.deepEqual(moveBefore(ids, "a", "c"), ["b", "c", "a", "d"], "dragged down: after the row");
	assert.deepEqual(moveBefore(ids, "a", "d"), ["b", "c", "d", "a"]);
	assert.deepEqual(moveBefore(ids, "b", "b"), ids);
	assert.deepEqual(moveBefore(ids, "x", "b"), ids);
	assert.deepEqual(moveBefore(ids, "a", "x"), ids);
	assert.deepEqual(ids, ["a", "b", "c", "d"], "the list given is not changed");
});

test("Move up and Move down swap with the neighbour and stop at the ends", () => {
	const ids = ["a", "b", "c"];
	assert.deepEqual(moveBy(ids, "b", -1), ["b", "a", "c"]);
	assert.deepEqual(moveBy(ids, "b", 1), ["a", "c", "b"]);
	assert.deepEqual(moveBy(ids, "a", -1), ids);
	assert.deepEqual(moveBy(ids, "c", 1), ids);
	assert.deepEqual(moveBy(ids, "x", 1), ids);
});

test("the saved order covers every waiting row once, whatever the caller's list held", () => {
	const waiting = ["a", "b", "c", "d"];
	assert.deepEqual(waitingOrderToWrite(["c", "a"], waiting), ["c", "a", "b", "d"], "rows it left out keep their order after");
	assert.deepEqual(waitingOrderToWrite(["c", "gone", "c", "a"], waiting), ["c", "a", "b", "d"], "a row no longer waiting, or named twice, is dropped");
	assert.deepEqual(waitingOrderToWrite([], waiting), waiting);
});

test("saving the order gives no post a time, and auto-schedule follows it", () => {
	const route = read("app/api/pipeline-queue/reorder/route.ts");
	const block = route.slice(route.indexOf("if (body.positionsOnly === true) {"), route.indexOf("// A paused post waits until it is resumed"));
	assert.match(block, /\.update\(\{ queue_position: i, updated_at: stamp \}\)/);
	assert.doesNotMatch(block, /scheduled_for: |status: "scheduled"|syncScheduleToGhl/);
	assert.match(block, /return Response\.json\(\{ ok: true, order \}\);/);
	assert.ok(route.indexOf("resolvePipelineQueueActor(supabase, pipelineId, userId, \"editor\")") < route.indexOf("body.positionsOnly"), "the caller's role is checked first");
	const tool = read("lib/mcp/tools/schedule.ts");
	assert.match(tool, /\.order\("queue_position", \{ ascending: true, nullsFirst: false \}\)\s*\.order\("created_at", \{ ascending: true \}\)/);
});

test("the bar deletes a post only after it is asked twice, and offers the order controls to editors", () => {
	const list = read("app/(workspace)/workspace/upcoming-list.tsx");
	assert.match(list, /onClick=\{\(\) => \{\s*setDeleteHeld\(null\);\s*setConfirmDeleteId\(confirmDeleteId === p\.id \? null : p\.id\);\s*\}\}/, "Delete opens the question");
	assert.match(list, /data-confirm-delete>[\s\S]*?onClick=\{\(\) => void deletePost\(p\.id, Boolean\(held\)\)\}/, "the question's Delete does it");
	assert.match(list, /fetch\(`\/api\/pipeline-queue\?id=\$\{encodeURIComponent\(id\)\}\$\{anyway \? "&anyway=1" : ""\}`, \{\s*method: "DELETE"/);
	assert.match(list, /canOrder: \(w\.role \?\? "owner"\) !== "viewer"/);
	assert.match(list, /positionsOnly: true/);
});
