/**
 * lib/clip/timeline.ts mirrors the box's scene timeline
 * (workers/ai-image-video/src/vision-clip-timeline.mjs) so the tab answers a
 * clipTimeline the same way; this test holds the two in lockstep.
 */

import { visionStrideSec } from "../lib/source/vision/density";
import { segmentWindows } from "../lib/source/vision/segments";
import { ocrStepSec as boxOcrStep, visionStrideSec as boxStride } from "../workers/ai-image-video/src/vision-density.mjs";
import { segmentWindows as boxSegmentWindows } from "../workers/ai-image-video/src/segment-embed.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildClipTimeline,
	type ClipTimeline,
	everySecTimes,
	type FrameDescription,
	finiteTimes,
	finiteWindows,
	KEYFRAME_MIN_GAP_SEC,
	keyframeFloorSec,
	keyframeTimes,
	MAX_TIMELINE_TIMES,
	MAX_TIMELINE_WINDOWS,
	MOMENT_CHUNK,
	meanFrameDifference,
	sceneScore,
	sceneWindows,
	type TimelineFrame,
	timelineSampleTimes,
	timelineTimes,
} from "../lib/clip/timeline";
import { captionFromDescribe, structuredFromDescribe } from "../packages/actioneditor-editor/services/browser-clip-timeline";
import {
	buildClipTimeline as boxBuild,
	coarseSampleTimes as boxCoarse,
	everySecTimes as boxEvery,
	KEYFRAME_MIN_GAP_SEC as BOX_KEYFRAME_MIN_GAP_SEC,
	keyframeFloorSec as boxFloorSec,
	keyframeTimes as boxKeyframes,
	MOMENT_CHUNK as BOX_MOMENT_CHUNK,
	sceneWindows as boxSceneWindows,
} from "../workers/ai-image-video/src/vision-clip-timeline.mjs";
import { captionFromDescribeText, parseDescribeStructured } from "../workers/ai-image-video/src/vision-job.mjs";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

/**
 * The tab's walk and the box's over the same stills (a still is its time),
 * describer and onMoments; the two must agree on the timeline, the error,
 * what was described, the batches and the progress. The tab's run comes back.
 * `moments: "fail"` throws on the first batch and rejects on the rest.
 */
async function bothWalks(opts: {
	durationSec?: number;
	times: number[];
	existing?: TimelineFrame[];
	describe: (t: number) => string | FrameDescription | null;
	moments?: "record" | "fail";
}) {
	const walk = async (side: "tab" | "box") => {
		const described: number[] = [];
		const batches: number[][] = [];
		const progress: string[] = [];
		const onMoments = opts.moments
			? (frames: TimelineFrame[]) => {
					batches.push(frames.map((frame) => frame.t));
					if (opts.moments !== "fail") return;
					if (batches.length === 1) throw new Error("moments store is down");
					return Promise.reject(new Error("still down"));
				}
			: undefined;
		const describe = async (t: number) => {
			described.push(t);
			return opts.describe(t);
		};
		const common = {
			durationSec: opts.durationSec ?? 40,
			times: opts.times,
			existing: opts.existing,
			onMoments,
			onProgress: (info: { done: number; total: number; message: string }) => {
				progress.push(`${info.done}/${info.total} ${info.message}`);
			},
			extractFrame: async (t: number) => t,
		};
		let timeline: ClipTimeline | null = null;
		let error: string | null = null;
		try {
			timeline =
				side === "tab"
					? await buildClipTimeline<number>({ ...common, describeFrame: describe, sceneChanges: async () => [] })
					: await boxBuild({ ...common, describeJpeg: describe, sceneLog: async () => "" });
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
		return { timeline, error, described, batches, progress };
	};
	const tab = await walk("tab");
	assert.deepEqual(await walk("box"), tab, "the box walks the same way");
	return tab;
}

test("the coarse stills match the box, capped at 120", () => {
	for (const dur of [0, 4, 9.9, 10, 24, 30, 61, 121, 301, 901, 20_000]) {
		assert.deepEqual(timelineSampleTimes(dur), boxCoarse(dur), `duration ${dur}`);
	}
	assert.equal(timelineSampleTimes(20_000).length, MAX_TIMELINE_TIMES);
	const box = read("workers/ai-image-video/src/vision-clip-timeline.mjs");
	assert.match(box, /const MAX_TIMES = 120;/);
	assert.match(box, /if \(windows\.length >= 8\) break;/);
	assert.equal(MAX_TIMELINE_WINDOWS, 8);
});

test("asked times and windows are cleaned as on the box", () => {
	assert.deepEqual(finiteTimes([3, "1.5", -1, Number.NaN, 1.5, 0]), [0, 1.5, 3]);
	assert.deepEqual(finiteWindows([{ fromSec: 2, toSec: 1 }, { fromSec: "1", toSec: 4 }, null, { fromSec: 0, toSec: Number.NaN }]), [{ fromSec: 1, toSec: 4 }]);
	assert.deepEqual(timelineTimes({ times: [5, 2], durationSec: 24 }), [2, 5], "asked times win");
	assert.deepEqual(timelineTimes({ windows: [{ fromSec: 1, toSec: 4 }], durationSec: 24 }), [], "windows alone describe nothing");
	assert.deepEqual(timelineTimes({ durationSec: 24 }), boxCoarse(24), "else the coarse list");
});

test("'every N seconds' samples from 0 to the end at that spacing, 120 at most, the same as on the box", () => {
	assert.deepEqual(everySecTimes(5, 24), [0, 5, 10, 15, 20]);
	assert.deepEqual(everySecTimes("2.5", 10), [0, 2.5, 5, 7.5, 10]);
	assert.deepEqual(everySecTimes(0, 24), [], "a zero spacing is no spacing");
	assert.deepEqual(everySecTimes(-1, 24), []);
	assert.deepEqual(everySecTimes("x", 24), []);
	assert.equal(everySecTimes(1, 20_000).length, MAX_TIMELINE_TIMES);
	for (const [step, dur] of [[5, 24], [1, 3.2], [0.5, 2], [7, 0], [1, 500]] as const) {
		assert.deepEqual(everySecTimes(step, dur), boxEvery(step, dur), `every ${step}s of ${dur}`);
	}
	assert.deepEqual(timelineTimes({ everySec: 5, durationSec: 24 }), [0, 5, 10, 15, 20], "a spacing replaces the coarse list");
	assert.deepEqual(timelineTimes({ times: [2], everySec: 5, durationSec: 24 }), [2], "asked times beat a spacing");
	assert.deepEqual(
		timelineTimes({ everySec: 5, windows: [{ fromSec: 1, toSec: 4 }], durationSec: 24 }),
		[0, 5, 10, 15, 20],
		"a spacing with windows still describes",
	);
	assert.match(read("packages/actioneditor-editor/services/browser-clip-timeline.ts"), /everySec: args\.everySec,/);
	assert.match(read("workers/ai-image-video/src/vision-clip-timeline.mjs"), /everySec: opts\.everySec,/);
	assert.match(read("workers/ai-image-video/src/vision-dispatch.mjs"), /everySec: args\.everySec,/);
	assert.match(read("lib/ai-director/guest-tools.ts"), /everySec: \{\s*type: "number"/);
	// The account's tool rebuilds the job's args: the spacing must ride along, with its schema entry.
	const account = read("lib/mcp/tools/media-understand.ts");
	assert.match(account, /everySec: \{\s*type: "number"/);
	assert.match(account, /times: parseTimelineTimes\(args\.times\),\s*everySec: parseEverySec\(args\.everySec\),/);
});

test("the walk matches the box: captions per time, nothing for an empty caption, cuts per window, images only when kept", async () => {
	const calls = { ours: [] as string[], box: [] as string[] };
	const describe = (log: string[]) => async (jpeg: string) => {
		log.push(`describe ${jpeg}`);
		return jpeg === "frame@3" ? "" : `caption for ${jpeg}`;
	};
	const sceneLog = "[Parsed_showinfo] n:0 pts_time:1.5 ...\n[Parsed_showinfo] lavfi.scene_score=0.45\n[x] pts_time:2 ...\nlavfi.scene_score=0.1\n";
	const ours = await buildClipTimeline<string>({
		durationSec: 24,
		times: [0, 3, 6],
		windows: [{ fromSec: 1, toSec: 4 }],
		keepImages: true,
		extractFrame: async (t) => `frame@${t}`,
		describeFrame: describe(calls.ours),
		uploadFrame: async (_f, t) => `https://x/t${t}.jpg`,
		sceneChanges: async () => [{ t: 1.5, score: 0.45 }],
	});
	const box = await boxBuild({
		durationSec: 24,
		times: [0, 3, 6],
		windows: [{ fromSec: 1, toSec: 4 }],
		keepImages: true,
		extractFrame: async (t: number) => `frame@${t}`,
		describeJpeg: describe(calls.box),
		uploadJpeg: async (_f: string, t: number) => `https://x/t${t}.jpg`,
		sceneLog: async () => sceneLog,
	});
	assert.deepEqual(ours, box);
	assert.deepEqual(calls.ours, calls.box);
	assert.deepEqual(ours.frames.map((f) => f.t), [0, 6]);
	assert.equal(ours.frames[0].imageUrl, "https://x/t0.jpg");
	assert.deepEqual(ours.sceneChanges, [{ t: 1.5, score: 0.45 }]);

	const noImages = await buildClipTimeline<string>({
		durationSec: 24,
		times: [0],
		keepImages: false,
		extractFrame: async (t) => `frame@${t}`,
		describeFrame: async () => "a caption",
		uploadFrame: async () => "https://x/never.jpg",
		sceneChanges: async () => [],
	});
	assert.equal("imageUrl" in noImages.frames[0], false);
});

test("a frame keeps the whole describe answer: description is its caption, structured the fields; a plain string still works", async () => {
	const run = await bothWalks({
		times: [0, 2, 4, 6],
		describe: (t) =>
			t === 0
				? { caption: "  A chef plates pasta. ", setting: "kitchen", action: "plating", mood: "", camera: " close-up " }
				: t === 2
					? "a plain caption"
					: t === 4
						? { caption: " ", setting: "a street" }
						: null,
	});
	const { timeline } = run;
	assert.ok(timeline);
	assert.deepEqual(timeline.frames, [
		{
			t: 0,
			description: "A chef plates pasta.",
			structured: { caption: "A chef plates pasta.", setting: "kitchen", action: "plating", camera: "close-up" },
		},
		{ t: 2, description: "a plain caption" },
	]);
	assert.deepEqual(run.described, [0, 2, 4, 6], "an empty caption is skipped, not retried");
	assert.equal(timeline.existingCount, 0);
	assert.equal("momentsError" in timeline, false);

	// The tab parses a describe answer as the box does.
	for (const text of [
		'Here: {"caption":"A  chef\\nplates pasta.","setting":"kitchen","action":"plating","mood":"calm"}',
		'{"caption":"","setting":"","action":"","mood":"","camera":""}',
		'{"setting":"a street at night"}',
		'{"caption":"a kit","people":["Galileo"," galileo ",""],"logos":[],"products":["Casita"],"onScreenText":" Casita  $60k "}',
		'{"caption":"","onScreenText":"only text"}',
		"no json here",
		"",
	]) {
		assert.deepEqual(structuredFromDescribe(text), parseDescribeStructured(text), text);
		assert.equal(captionFromDescribe(text), captionFromDescribeText(text), text);
	}
	assert.deepEqual(structuredFromDescribe('{"caption":"A  chef\\nplates pasta.","mood":"calm"}'), {
		caption: "A chef plates pasta.",
		setting: "",
		action: "",
		mood: "calm",
		camera: "",
	});
	assert.equal(structuredFromDescribe('{"caption":" "}'), null, "every field empty is nothing");
	assert.deepEqual(
		structuredFromDescribe('{"caption":"a kit","people":["Galileo"," galileo "],"logos":[],"products":["Casita"],"onScreenText":" Casita  $60k "}'),
		{ caption: "a kit", setting: "", action: "", mood: "", camera: "", people: ["Galileo"], products: ["Casita"], onScreenText: "Casita $60k" },
		"names deduplicated case-insensitively, empty lists left out, text one line",
	);
	assert.equal(captionFromDescribe("sorry, no JSON"), "");
});

test("existing frames are kept and their times not described again; progress counts them as done", async () => {
	const existing: TimelineFrame[] = [
		{ t: 4, description: "the first run's 4s", structured: { caption: "the first run's 4s", setting: "office" } },
		{ t: 2.0004, description: " the first run's 2s " },
		{ t: 4.0001, description: "a second copy of 4s" },
		{ t: 30, description: "a time this run does not ask for" },
		{ t: -1, description: "no time" },
		{ t: 8, description: "  " },
	];
	const run = await bothWalks({ times: [0, 2, 4, 6], existing, describe: (t) => `new ${t}` });
	const { timeline } = run;
	assert.ok(timeline);
	assert.deepEqual(run.described, [0, 6], "2 and 4 (to 3 dp) were captioned before");
	assert.deepEqual(timeline.frames, [
		{ t: 0, description: "new 0" },
		{ t: 2, description: "the first run's 2s" },
		{ t: 4, description: "the first run's 4s", structured: { caption: "the first run's 4s", setting: "office" } },
		{ t: 6, description: "new 6" },
		{ t: 30, description: "a time this run does not ask for" },
	]);
	assert.equal(timeline.existingCount, 3);
	assert.deepEqual(run.progress, ["2/4 Resuming: 2 already described", "3/4 Describing 0s", "4/4 Describing 6s"]);
});

test("a saved frame past the clip's end is not one of its frames; with no length every one is kept", async () => {
	const existing: TimelineFrame[] = [
		{ t: 5, description: "the source at 5s" },
		{ t: 10, description: "the clip's last frame" },
		{ t: 12.5, description: "after the clip ends" },
	];
	const run = await bothWalks({ durationSec: 10, times: [0, 5], existing, describe: (t) => `new ${t}` });
	assert.deepEqual(run.described, [0]);
	assert.deepEqual(
		run.timeline?.frames.map((frame) => frame.t),
		[0, 5, 10],
	);
	assert.equal(run.timeline?.existingCount, 2);
	const still = await bothWalks({ durationSec: 0, times: [0], existing, describe: (t) => `new ${t}` });
	assert.equal(still.timeline?.existingCount, 3, "an image (no duration) keeps them all");
});

test("onMoments gets every MOMENT_CHUNK new captions, then the rest, and never an existing frame", async () => {
	assert.equal(MOMENT_CHUNK, 8);
	assert.equal(BOX_MOMENT_CHUNK, MOMENT_CHUNK);
	const times = Array.from({ length: 20 }, (_, i) => i);
	const run = await bothWalks({
		times,
		existing: [
			{ t: 0, description: "old" },
			{ t: 1, description: "old" },
		],
		describe: (t) => (t === 5 ? "" : `caption ${t}`),
		moments: "record",
	});
	assert.deepEqual(
		run.batches.map((batch) => batch.length),
		[8, 8, 1],
	);
	assert.deepEqual(
		run.batches.flat(),
		times.filter((t) => t > 1 && t !== 5),
		"only new captions, in order",
	);
	assert.equal(run.timeline?.frames.length, 19);

	const even = await bothWalks({ times: times.slice(0, 16), describe: (t) => `caption ${t}`, moments: "record" });
	assert.deepEqual(
		even.batches.map((batch) => batch.length),
		[8, 8],
		"no empty batch at the end",
	);

	const nothingNew = await bothWalks({
		times: [0, 1, 2],
		existing: [
			{ t: 0, description: "old" },
			{ t: 1, description: "old" },
		],
		describe: () => "",
		moments: "record",
	});
	assert.deepEqual(nothingNew.described, [2]);
	assert.deepEqual(nothingNew.batches, [], "nothing new, no call");
	assert.equal(nothingNew.timeline?.existingCount, 2);
});

test("a failing onMoments does not stop the walk and comes back as momentsError", async () => {
	const run = await bothWalks({ times: Array.from({ length: 10 }, (_, i) => i), describe: (t) => `caption ${t}`, moments: "fail" });
	assert.equal(run.error, null, "the walk finished");
	assert.deepEqual(
		run.batches.map((batch) => batch.length),
		[8, 2],
		"every batch is still offered",
	);
	assert.equal(run.timeline?.frames.length, 10);
	assert.equal(run.timeline?.momentsError, "moments store is down", "the first failure (a throw; the second rejects)");
});

test("when a describe throws, the captions before it still reach onMoments", async () => {
	const run = await bothWalks({
		times: Array.from({ length: 12 }, (_, i) => i),
		describe: (t) => {
			if (t === 10) throw new Error("the model crashed");
			return `caption ${t}`;
		},
		moments: "record",
	});
	assert.equal(run.error, "the model crashed");
	assert.deepEqual(run.batches, [
		[0, 1, 2, 3, 4, 5, 6, 7],
		[8, 9],
	]);
});

test("keyframes: every cut, nothing closer than 1.5 s, no gap past the floor, no limit on the count, as on the box", () => {
	assert.equal(KEYFRAME_MIN_GAP_SEC, 1.5);
	assert.equal(BOX_KEYFRAME_MIN_GAP_SEC, KEYFRAME_MIN_GAP_SEC);
	assert.deepEqual([0, 120, 600, 1200, 7200, Number.NaN].map(boxFloorSec), [1, 1, 2, 4, 4, 1]);
	assert.deepEqual([0, 120, 600, 1200, 7200, Number.NaN].map(keyframeFloorSec), [1, 1, 2, 4, 4, 1]);
	assert.deepEqual(keyframeTimes({ durationSec: 0 }), [0]);
	assert.deepEqual(keyframeTimes({ durationSec: 4 }), [0, 1, 2, 3]);
	assert.deepEqual(keyframeTimes({ durationSec: 20 }), Array.from({ length: 20 }, (_, i) => i));
	assert.equal(keyframeTimes({ durationSec: 4324.28 }).length, 1082, "the 72-minute file, one every 4 s at most");
	const cuts = [
		{ t: 5.8, score: 0.5 },
		{ t: 12, score: 0.4 },
		{ t: 12.9, score: 0.9 },
		{ t: 16.6, score: 0.3 },
		{ t: 25, score: 1 },
	];
	const withCuts = keyframeTimes({ durationSec: 20, sceneChanges: cuts });
	assert.ok(withCuts.includes(5.8) && withCuts.includes(12.9) && withCuts.includes(16.6));
	assert.ok(!withCuts.includes(12), "12 gives way to the stronger 12.9");
	assert.ok(!withCuts.includes(25), "25 is past the end");
	const widest = (times: number[], end: number) => Math.max(...times.map((t, i) => (i ? t - times[i - 1] : t)), end - (times.at(-1) ?? 0));
	assert.ok(widest(withCuts, 20) <= 1.001);
	assert.deepEqual(keyframeTimes({ durationSec: 1200, sceneChanges: [{ t: 10 }] }).slice(0, 4), [0, 3.333, 6.667, 10]);
	assert.equal(keyframeTimes({ durationSec: 1200, sceneChanges: [{ t: 0.4 }] })[0], 0.4, "a cut at the start stands in for 0");

	// More cuts than the old cap of 120: every one stays, and the gaps between them are still filled.
	const many = Array.from({ length: 200 }, (_, i) => ({ t: i * 10 + 3, score: i / 200 }));
	const dense = keyframeTimes({ durationSec: 7200, sceneChanges: many });
	for (const change of many) assert.ok(dense.includes(change.t));
	assert.ok(widest(dense, 7200) <= 4.001);
	assert.deepEqual(dense, [...dense].sort((a, b) => a - b));

	for (const input of [
		{ durationSec: 0 },
		{ durationSec: 20, sceneChanges: cuts },
		{ durationSec: 20, sceneChanges: cuts, minGapSec: 2 },
		{ durationSec: 4324.28 },
		{ durationSec: 4324.28, sceneChanges: [{ t: 0.4 }, { t: 3599.99, score: 0.7 }] },
		{ durationSec: 7200, sceneChanges: many },
	]) {
		assert.deepEqual(boxKeyframes(input), keyframeTimes(input), JSON.stringify(input).slice(0, 80));
	}
	for (const d of [0, 0.5, 3, 40, 299, 300, 600, 1200, 4324.28, Number.NaN]) {
		assert.equal(boxStride(d), visionStrideSec(d), `stride at ${d}`);
		assert.deepEqual(boxSegmentWindows(d), segmentWindows(d), `windows at ${d}`);
	}
	for (const [d, step] of [[0, 1], [40, 1], [3599, 1], [3600, 2], [4324.28, 2]]) assert.equal(boxOcrStep(d), step, `ocr at ${d}`);
});

test("scene windows cover the file without gaps: 10 minutes each while 8 cover it, else 8 longer ones, as on the box", () => {
	assert.deepEqual(sceneWindows(0), []);
	assert.deepEqual(sceneWindows(-5), []);
	assert.deepEqual(sceneWindows(90), [{ fromSec: 0, toSec: 90 }]);
	assert.deepEqual(sceneWindows(1500), [
		{ fromSec: 0, toSec: 500 },
		{ fromSec: 500, toSec: 1000 },
		{ fromSec: 1000, toSec: 1500 },
	]);
	assert.equal(sceneWindows(36_000).length, 8);
	assert.deepEqual(sceneWindows(36_000)[0], { fromSec: 0, toSec: 4500 }, "a 10-hour file: 8 windows of 75 minutes");
	for (const d of [0.4, 59.94, 600, 601, 1500, 4799.5, 4800, 4801, 36_000, 100_003.7]) {
		const windows = sceneWindows(d);
		assert.ok(windows.length >= 1 && windows.length <= MAX_TIMELINE_WINDOWS, `${d}: ${windows.length} windows`);
		assert.equal(windows[0].fromSec, 0);
		assert.equal(windows.at(-1)?.toSec, d, `${d}: to the end`);
		windows.forEach((window, i) => {
			assert.ok(window.toSec > window.fromSec);
			if (i > 0) assert.equal(window.fromSec, windows[i - 1].toSec, `${d}: no gap before window ${i}`);
			if (d <= MAX_TIMELINE_WINDOWS * 600) assert.ok(window.toSec - window.fromSec <= 600, `${d}: 10 minutes at most`);
		});
		assert.deepEqual(finiteWindows(windows), windows, "the walk takes them as they are");
		assert.deepEqual(boxSceneWindows(d), windows, `${d}: the box's windows`);
	}
	assert.equal(sceneWindows(1000, 3, 100).length, 3);
	assert.deepEqual(boxSceneWindows(1000, 3, 100), sceneWindows(1000, 3, 100));
});

test("the box and the tab describe with the whole answer and pass existing and onMoments to the walk", () => {
	const handler = read("packages/actioneditor-editor/services/browser-clip-timeline.ts");
	assert.match(handler, /const first = structuredFromDescribe\(await ask\(request\)\);/);
	assert.match(handler, /existing: hooks\?\.existing,\s*onMoments: hooks\?\.onMoments,/);
	const box = read("workers/ai-image-video/src/vision-clip-timeline.mjs");
	assert.match(box, /describeJpeg: \(jpeg\) => describeOneStillStructured\(jpeg\),/);
	assert.match(box, /existing: opts\.existing,\s*onMoments: opts\.onMoments,/);
});

test("ffmpeg's scene score: mean absolute difference against the previous one, over 100", () => {
	const a = new Uint8ClampedArray([0, 0, 0, 255, 10, 10, 10, 255]);
	const b = new Uint8ClampedArray([30, 30, 30, 255, 10, 10, 10, 255]);
	assert.equal(meanFrameDifference(a, a), 0);
	assert.equal(meanFrameDifference(a, b), 15, "alpha is skipped");
	assert.equal(sceneScore(15, null), 0.15);
	assert.equal(sceneScore(60, 55), 0.05, "a steady pan is not a cut");
	assert.equal(sceneScore(60, 0), 0.6);
	assert.equal(sceneScore(500, 0), 1);
	const box = read("workers/ai-image-video/src/vision-clip-timeline.mjs");
	assert.match(box, /select='gt\(scene,0\.3\)'/, "the box asks ffmpeg for the same 0.3 floor");
});

test("the tab handler, the route and the editor's Chrome take a scene timeline", () => {
	const handler = read("packages/actioneditor-editor/services/browser-clip-timeline.ts");
	assert.match(handler, /prompt: "Pictures: Picture 1\. JSON only\.",/, "the box's single-still prompt");
	assert.match(handler, /system: VISION_SYSTEM_BY_MODE\.describe,/);
	assert.match(handler, /frameToJpeg\(await source\.frameAt\(t\), TIMELINE_LONG_SIDE\)/);
	assert.match(handler, /keepImages: false,/, "a tab uploads no stills");
	assert.match(handler, /where: "browser"/);
	const understand = read("packages/actioneditor-editor/services/browser-understand.ts");
	assert.match(understand, /if \(args\.clipTimeline === true\) \{[\s\S]*?clipTimelineInTab\(args, onProgress, signal\)/, "the timeline takes the job's cancel");
	const relay = read("lib/mcp/relay.ts");
	assert.doesNotMatch(relay, /clipTimeline === true/, "the relay no longer pins a timeline to the box");
	const chrome = read("lib/fleet/editor-vision-fallback.ts");
	assert.match(chrome, /if \(job\.args\.clipTimeline === true\) return true;/);
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/clip-timeline\.test\.ts/);
});
