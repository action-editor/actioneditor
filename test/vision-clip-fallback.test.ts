import assert from "node:assert/strict";
import { test } from "node:test";
import {
	capRefineWindow,
	clipSourceGate,
	coarseSampleTimes,
	coarseStepSec,
	followUpOneSecondWindow,
	ideasFromSceneLines,
	sceneLinesForSpan,
	timesInsideSpans,
	mergeVisionFrames,
	parseSceneScoreLog,
	refineDescribeTimes,
	resolveIdeaBounds,
	sceneDetectArgs,
	visionTimesForChanges,
} from "../lib/vision/clip-fallback";

test("spoken spans are sampled only where no scene line exists", () => {
	const times = timesInsideSpans(
		[
			{ start_sec: 10, end_sec: 22 },
			{ start_sec: 40, end_sec: 48 },
		],
		[{ t: 18, description: "product on the counter" }],
	);
	assert.deepEqual(times, [40, 45]);
});

test("scene lines for a clip stay inside that span", () => {
	const lines = sceneLinesForSpan(
		[
			{ t: 2, description: "logo" },
			{ t: 18, description: "product on the counter" },
			{ t: 40, description: "street" },
		],
		18,
		36,
	);
	assert.equal(lines, "18s: product on the counter");
});

test("speechless transcripts take the vision gate and a real transcript does not", () => {
	assert.equal(
		clipSourceGate({ status: "skipped", text: "", wordCount: 0 }),
		"vision",
	);
	assert.equal(
		clipSourceGate({ status: "done", text: "you", wordCount: 1 }),
		"vision",
	);
	assert.equal(
		clipSourceGate({ status: "done", text: "you you", wordCount: 2 }),
		"vision",
	);
	assert.equal(
		clipSourceGate({ status: "done", text: "[typing]", wordCount: 1 }),
		"vision",
	);
	assert.equal(
		clipSourceGate({ status: "done", text: "[blank_audio] you", wordCount: 2 }),
		"vision",
	);
	assert.equal(
		clipSourceGate({ status: "processing", text: "", wordCount: 0 }),
		"wait",
	);
	assert.equal(
		clipSourceGate({ status: undefined, text: "", wordCount: 0 }),
		"missing",
	);
	assert.equal(
		clipSourceGate({
			status: "none",
			text: "",
			wordCount: 0,
			visionFrameCount: 2,
		}),
		"vision",
	);
	assert.equal(
		clipSourceGate({
			status: "processing",
			text: "",
			wordCount: 0,
			visionFrameCount: 4,
		}),
		"wait",
	);
	const spoken = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
	assert.equal(
		clipSourceGate({ status: "done", text: spoken, wordCount: 40 }),
		"use",
	);
});

test("coarse samples follow the duration ladder and stay coarser than 1s on short clips", () => {
	assert.equal(coarseStepSec(50 * 60), 60);
	assert.equal(coarseStepSec(10 * 60), 30);
	assert.equal(coarseStepSec(3 * 60), 15);
	assert.equal(coarseStepSec(90), 10);
	assert.equal(coarseStepSec(45), 5);
	assert.equal(coarseStepSec(20), 3);
	assert.equal(coarseStepSec(12), 3);
	assert.equal(coarseStepSec(8), 1);
	const short = coarseSampleTimes(20);
	assert.ok(short.length >= 4 && short.length <= 10);
	assert.ok(short.every((t, i) => i === 0 || t - short[i - 1] >= 3));
	assert.equal(coarseSampleTimes(50 * 60).length, 50);
});

test("a 1-second read of the whole file is rejected and a minute window is kept", () => {
	const whole = capRefineWindow({ everySec: 1, fromSec: 0, toSec: 3000 }, 3000);
	assert.equal(whole.accepted, false);
	if (!whole.accepted) assert.equal(whole.reason, "whole_file");
	const minute = capRefineWindow(
		{ everySec: 5, fromSec: 1320, toSec: 1380 },
		3000,
	);
	assert.equal(minute.accepted, true);
	if (minute.accepted) {
		assert.ok(minute.times.length <= 24);
		assert.equal(minute.times[0], 1320);
		assert.equal(minute.times[minute.times.length - 1], 1380);
	}
	const follow = followUpOneSecondWindow(110, 5, 3000);
	assert.equal(follow.accepted, true);
	if (follow.accepted) {
		assert.ok(follow.toSec - follow.fromSec <= 5);
		assert.equal(follow.everySec, 1);
	}
});

test("one speechless file can yield several clips and each can ask for a capped refine", () => {
	const frames = [
		{ t: 0, description: "Menu screen" },
		{ t: 60, description: "Menu screen" },
		{ t: 120, description: "Gameplay with the product on screen" },
		{ t: 180, description: "Gameplay with the product on screen" },
		{ t: 1320, description: "Pack rip, card face visible" },
		{ t: 1380, description: "Card face held up" },
	];
	const ideas = ideasFromSceneLines(frames, {
		minDurationSec: 8,
		maxDurationSec: 90,
		maxSegments: 4,
		durationSec: 1500,
	});
	assert.ok(ideas.length >= 2);
	assert.ok(ideas[0].end_sec <= ideas[1].start_sec);
	assert.ok(ideas[0].refine?.start);
	assert.equal(ideas[0].refine?.start?.everySec, 5);
	const span =
		(ideas[0].refine?.start?.toSec ?? 0) -
		(ideas[0].refine?.start?.fromSec ?? 0);
	assert.ok(span <= 90);
	assert.equal(
		ideasFromSceneLines(
			[
				{ t: 0, description: "Same shot" },
				{ t: 30, description: "Same shot" },
				{ t: 60, description: "Same shot" },
			],
			{ durationSec: 60 },
		).length,
		0,
	);
});

test("a tight coarse grid does not ask for another pass, and a finer frame snaps the cut", () => {
	const tight = ideasFromSceneLines(
		[
			{ t: 0, description: "Lobby" },
			{ t: 3, description: "Lobby" },
			{ t: 6, description: "Match starts" },
			{ t: 15, description: "Match starts" },
		],
		{ minDurationSec: 8, maxDurationSec: 90, durationSec: 20 },
	);
	assert.equal(tight.length, 1);
	assert.equal(tight[0].refine, undefined);

	const coarse = ideasFromSceneLines(
		[
			{ t: 0, description: "Menu" },
			{ t: 60, description: "Menu" },
			{ t: 120, description: "Gameplay" },
			{ t: 180, description: "Gameplay ends" },
		],
		{ minDurationSec: 8, maxDurationSec: 90, durationSec: 200 },
	);
	const withFiner = mergeVisionFrames(
		coarse.length
			? [
					{ t: 0, description: "Menu" },
					{ t: 60, description: "Menu" },
					{ t: 100, description: "Menu" },
					{ t: 110, description: "Gameplay" },
					{ t: 120, description: "Gameplay" },
					{ t: 180, description: "Gameplay ends" },
				]
			: [],
		[],
	);
	const snapped = resolveIdeaBounds(coarse[0], withFiner);
	assert.equal(snapped.start_sec, 110);
	assert.equal(snapped.refine?.start, undefined);
});

test("scene score keeps the new shot and drops unchanged grid times", () => {
	const log = [
		"pts_time:12.0 lavfi.scene_score=0.05",
		"pts_time:22.5",
		"lavfi.scene_score=0.62",
	].join("\n");
	const changes = parseSceneScoreLog(log);
	assert.deepEqual(changes, [{ t: 22.5, score: 0.62 }]);
	const capped = capRefineWindow({ everySec: 5, fromSec: 0, toSec: 60 }, 600);
	assert.deepEqual(visionTimesForChanges(capped, changes), [22.5]);
});

test("a scene change is described and a quiet window is not", () => {
	const times = refineDescribeTimes(
		{ everySec: 5, fromSec: 60, toSec: 120 },
		[{ t: 110, score: 0.8 }],
		1500,
	);
	assert.ok(times.includes(110));
	assert.ok(times.some((t) => t >= 105 && t < 110));
	assert.ok(times.every((t) => t >= 105 && t <= 110));
	assert.deepEqual(
		refineDescribeTimes({ everySec: 5, fromSec: 60, toSec: 120 }, [], 1500),
		[],
	);
	assert.ok(sceneDetectArgs("in.mp4", 60, 120).includes("-copyts"));
});

test("merging a fine read keeps the coarse image url", () => {
	const merged = mergeVisionFrames(
		[
			{
				t: 10,
				description: "Wide shot",
				image_url: "https://example.test/a.jpg",
			},
		],
		[{ t: 10, description: "Wide shot of the house" }],
	);
	assert.equal(merged[0].image_url, "https://example.test/a.jpg");
	assert.equal(merged[0].description, "Wide shot of the house");
});

test(
	"a real transcript still returns a word-timed clip",
	{ timeout: 8000 },
	async () => {
		const words = [];
		let t = 0;
		for (let p = 0; p < 8; p++) {
			for (let i = 0; i < 40; i++) {
				const start = t;
				const end = t + 0.22;
				words.push({
					text: i === 39 ? `point${p}.` : `word${p}_${i}`,
					start,
					end,
				});
				t = end + (i === 39 ? 0.65 : 0.04);
			}
		}
		const { detectSegmentsLLM } = await import(
			"../lib/clip/segment-detection-llm"
		);
		const clips = await detectSegmentsLLM(words, {
			minDurationSec: 10,
			maxDurationSec: 90,
			maxSegments: 1,
			runQualityPipeline: false,
			refineBoundaries: false,
		});
		assert.equal(clips.length, 1);
		assert.equal(clips[0].detection_method, "heuristic");
		assert.ok(clips[0].word_count >= 15);
		assert.ok(clips[0].start_sec >= words[0].start);
		assert.ok(clips[0].end_sec <= words[words.length - 1].end + 0.05);
		assert.match(clips[0].text, /word\d+_/);
	},
);
