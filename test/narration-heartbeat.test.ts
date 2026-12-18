/**
 * A narration step that waits minutes on the voice keeps writing progress
 * (lib/video-template/heartbeat.ts), so the stale-job watchdog does not read
 * the silence as a dead browser.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { elapsedLabel, withHeartbeat } from "../lib/video-template/heartbeat";

test("the heartbeat fires while the work runs and stops when it settles", async () => {
	const beats: number[] = [];
	const result = await withHeartbeat(
		new Promise<string>((resolve) => setTimeout(() => resolve("done"), 130)),
		40,
		(ms) => beats.push(ms),
	);
	assert.equal(result, "done");
	assert.ok(beats.length >= 2 && beats.length <= 4, `beats: ${beats.join(",")}`);
	assert.ok(beats.every((ms, i) => i === 0 || ms > beats[i - 1]));
	const after = beats.length;
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(beats.length, after);
});

test("a failing wait still stops the heartbeat and rethrows", async () => {
	let beats = 0;
	await assert.rejects(
		withHeartbeat(
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no voice")), 50)),
			20,
			() => {
				beats += 1;
			},
		),
		/no voice/,
	);
	const after = beats;
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(beats, after);
});

test("a reporter that throws does not break the work", async () => {
	const result = await withHeartbeat(
		new Promise<number>((resolve) => setTimeout(() => resolve(7), 60)),
		20,
		() => {
			throw new Error("reporter broke");
		},
	);
	assert.equal(result, 7);
});

test("elapsed labels read as seconds, then minutes", () => {
	assert.equal(elapsedLabel(0), "0 s");
	assert.equal(elapsedLabel(40_400), "40 s");
	assert.equal(elapsedLabel(125_000), "2 min 05 s");
});
