import assert from "node:assert/strict";
import { test } from "node:test";
import {
	mergeAiContentSettings,
	parseClipUrls,
	parseSelectedMap,
	pinnedStorylineIdFromSettings,
	scenesFromGenerationSegments,
	storylineNameFromPrompt,
} from "../lib/storyline/draft";

test("storyline name prefers the first prompt", () => {
	assert.equal(storylineNameFromPrompt("  Street interview  "), "Street interview");
	assert.equal(storylineNameFromPrompt(""), "Untitled storyline");
	assert.equal(
		storylineNameFromPrompt(null, "2026-08-20T16:00:00.000Z").startsWith("Storyline "),
		true,
	);
});

test("scenesFromGenerationSegments keep prompt, lines, and clip together", () => {
	const scenes = scenesFromGenerationSegments([
		{
			id: "seg-a",
			sort_order: 0,
			motion_prompt: "walk",
			script: "Hi",
			lines: [{ script: "Hi", startSec: 0, avatarId: "ann" }],
			duration_sec: 5,
			output_url: "https://cdn.example/a.mp4",
			generation_id: "gen-1",
			job_id: "job-a",
			status: "done",
			version: 1,
		},
		{
			id: "seg-b",
			sort_order: 1,
			motion_prompt: "reply",
			script: "Hey",
			duration_sec: 4,
			output_url: "https://cdn.example/b.mp4",
			generation_id: "gen-1",
			status: "done",
			version: 2,
		},
	]);
	assert.equal(scenes.length, 2);
	assert.equal(scenes[0].currentSegmentId, "seg-a");
	assert.equal(scenes[0].outputUrl, "https://cdn.example/a.mp4");
	assert.equal(scenes[0].jobId, "job-a");
	assert.equal(scenes[0].lines[0].script, "Hi");
	assert.equal(scenes[1].motionPrompt, "reply");
	assert.equal(scenes[1].lines[0].script, "Hey");
});

test("pipeline settings pin is a pointer, not the storyline body", () => {
	const next = mergeAiContentSettings({ bulkGenerate: { x: 1 } }, { storylineId: "sl-1" });
	assert.deepEqual((next.aiContent as { storylineId: string }).storylineId, "sl-1");
	assert.equal((next.bulkGenerate as { x: number }).x, 1);
	assert.equal(pinnedStorylineIdFromSettings(next), "sl-1");
	assert.equal(parseSelectedMap({ a: "https://img", skip: 1 }).a, "https://img");
	assert.deepEqual(parseClipUrls(["https://a", 3, "https://b"]), [
		"https://a",
		"https://b",
	]);
});
