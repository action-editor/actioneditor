import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { coarseStepSec } from "../lib/vision/clip-fallback";
import {
	buildClipTimeline,
	KEYFRAME_MIN_GAP_SEC,
	keyframeFloorSec,
	keyframeTimes,
	MOMENT_CHUNK,
	sceneChangesFromLog,
	sceneWindows,
	coarseStepSec as workerStep,
} from "../workers/ai-image-video/src/vision-clip-timeline.mjs";
import {
	captionFromDescribeText,
	DESCRIBE_MAX_TOKENS,
	DESCRIBE_RETRY_TEMPERATURE,
	DESCRIBE_SCHEMA,
	parseDescribeStructured,
} from "../workers/ai-image-video/src/vision-job.mjs";

type Frame = { t: number; description: string; imageUrl?: string; structured?: { caption: string; [field: string]: string } };

/**
 * The box's walk over stills that are their own times, with a recording
 * describer and onMoments (`moments: "fail"` throws on the first batch and
 * rejects on the rest). test/clip-timeline.test.ts runs the same cases on
 * the tab's walk.
 */
async function walk(opts: {
	times: number[];
	existing?: Frame[];
	describe: (t: number) => unknown;
	moments?: "record" | "fail";
}) {
	const described: number[] = [];
	const batches: number[][] = [];
	const progress: string[] = [];
	let timeline: Awaited<ReturnType<typeof buildClipTimeline>> | null = null;
	let error: string | null = null;
	try {
		timeline = await buildClipTimeline({
			durationSec: 40,
			times: opts.times,
			existing: opts.existing,
			onMoments: opts.moments
				? (frames: Frame[]) => {
						batches.push(frames.map((frame) => frame.t));
						if (opts.moments !== "fail") return;
						if (batches.length === 1) throw new Error("moments store is down");
						return Promise.reject(new Error("still down"));
					}
				: undefined,
			onProgress: (info: { done: number; total: number; message: string }) => {
				progress.push(`${info.done}/${info.total} ${info.message}`);
			},
			extractFrame: async (t: number) => t,
			describeJpeg: async (t: number) => {
				described.push(t);
				return opts.describe(t);
			},
			sceneLog: async () => "",
		});
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
	}
	return { timeline, error, described, batches, progress };
}

test("the worker ladder matches the clip-idea ladder", () => {
	for (const duration of [8, 12, 20, 45, 90, 180, 600, 3000]) {
		assert.equal(workerStep(duration), coarseStepSec(duration));
	}
});

test("scene log parser keeps a real cut and drops a tiny score", () => {
	const changes = sceneChangesFromLog(
		[
			"pts_time:12.0 lavfi.scene_score=0.05",
			"pts_time:22.5",
			"lavfi.scene_score=0.62",
		].join("\n"),
	);
	assert.deepEqual(changes, [{ t: 22.5, score: 0.62 }]);
});

test("timeline describes each coarse time and only scene-scores a refine window", async () => {
	const described = [];
	const coarse = await buildClipTimeline({
		durationSec: 20,
		times: [0, 3, 6],
		keepImages: true,
		extractFrame: async () => new Uint8Array([1]),
		describeJpeg: async () => {
			described.push("coarse");
			return "Gameplay on screen";
		},
		uploadJpeg: async () => "https://example.test/frame.jpg",
		sceneLog: async () => {
			throw new Error("scene log should not run for the coarse pass");
		},
	});
	assert.equal(described.length, 3);
	const first = coarse.frames[0] as {
		t: number;
		description: string;
		imageUrl?: string;
	};
	assert.equal(first.imageUrl, "https://example.test/frame.jpg");
	assert.equal(first.description, "Gameplay on screen");

	let sceneCalls = 0;
	const refined = await buildClipTimeline({
		durationSec: 1500,
		times: [],
		windows: [{ fromSec: 60, toSec: 120 }],
		keepImages: false,
		extractFrame: async () => {
			throw new Error("refine pass does not grab frames");
		},
		describeJpeg: async () => {
			throw new Error("refine pass does not call the model");
		},
		sceneLog: async (fromSec: number, toSec: number) => {
			sceneCalls += 1;
			assert.equal(fromSec, 60);
			assert.equal(toSec, 120);
			return "pts_time:110\nlavfi.scene_score=0.7\n";
		},
	});
	assert.equal(sceneCalls, 1);
	assert.equal(refined.frames.length, 0);
	assert.deepEqual(refined.sceneChanges, [{ t: 110, score: 0.7 }]);
});

test("a frame keeps the whole describe answer: description is its caption, structured the fields; a plain string still works", async () => {
	const run = await walk({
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

	// describeOneStillStructured's parse; describeOneStill keeps only the caption.
	const text = 'Here: {"caption":"A  chef\\nplates pasta.","setting":"kitchen","action":"plating","mood":"calm"}';
	assert.deepEqual(parseDescribeStructured(text), {
		caption: "A chef plates pasta.",
		setting: "kitchen",
		action: "plating",
		mood: "calm",
		camera: "",
	});
	assert.equal(captionFromDescribeText(text), "A chef plates pasta.");
	assert.deepEqual(parseDescribeStructured('{"setting":"a street at night"}'), {
		caption: "",
		setting: "a street at night",
		action: "",
		mood: "",
		camera: "",
	});
	assert.equal(parseDescribeStructured('{"caption":"","setting":"","action":"","mood":"","camera":""}'), null, "every field empty is nothing");
	assert.equal(parseDescribeStructured("no json here"), null);
	assert.equal(captionFromDescribeText("no json here"), "");
});

test("existing frames are kept and their times not described again; progress counts them as done", async () => {
	const run = await walk({
		times: [0, 2, 4, 6],
		existing: [
			{ t: 4, description: "the first run's 4s", structured: { caption: "the first run's 4s", setting: "office" } },
			{ t: 2.0004, description: " the first run's 2s " },
			{ t: 4.0001, description: "a second copy of 4s" },
			{ t: 30, description: "a time this run does not ask for" },
			{ t: -1, description: "no time" },
			{ t: 8, description: "  " },
		],
		describe: (t) => `new ${t}`,
	});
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

test("onMoments gets every MOMENT_CHUNK new captions, then the rest, and never an existing frame", async () => {
	assert.equal(MOMENT_CHUNK, 8);
	const times = Array.from({ length: 20 }, (_, i) => i);
	const run = await walk({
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

	const even = await walk({ times: times.slice(0, 16), describe: (t) => `caption ${t}`, moments: "record" });
	assert.deepEqual(
		even.batches.map((batch) => batch.length),
		[8, 8],
		"no empty batch at the end",
	);

	const nothingNew = await walk({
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
	const run = await walk({ times: Array.from({ length: 10 }, (_, i) => i), describe: (t) => `caption ${t}`, moments: "fail" });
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
	const run = await walk({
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

test("keyframes: every cut, nothing closer than 1.5 s, no gap past the floor, no limit on the count", () => {
	assert.equal(KEYFRAME_MIN_GAP_SEC, 1.5);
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
});

test("scene windows cover the file without gaps: 10 minutes each while 8 cover it, else 8 longer ones", () => {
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
		assert.ok(windows.length >= 1 && windows.length <= 8, `${d}: ${windows.length} windows`);
		assert.equal(windows[0].fromSec, 0);
		assert.equal(windows.at(-1)?.toSec, d, `${d}: to the end`);
		windows.forEach((window, i) => {
			assert.ok(window.toSec > window.fromSec);
			if (i > 0) assert.equal(window.fromSec, windows[i - 1].toSec, `${d}: no gap before window ${i}`);
			if (d <= 8 * 600) assert.ok(window.toSec - window.fromSec <= 600, `${d}: 10 minutes at most`);
		});
	}
	assert.equal(sceneWindows(1000, 3, 100).length, 3);
});

test("a frame the describer gave nothing for is reported, not lost in silence", async () => {
	const timeline = await buildClipTimeline({
		durationSec: 3,
		times: [0, 1, 2],
		extractFrame: async () => new Uint8Array([1]),
		describeJpeg: async () => null,
		sceneLog: async () => "",
	} as never);
	assert.deepEqual(timeline.frames, []);
	assert.deepEqual(timeline.missedTimes, [0, 1, 2]);
	const fine = await buildClipTimeline({
		durationSec: 1,
		times: [0],
		extractFrame: async () => new Uint8Array([1]),
		describeJpeg: async () => "A caption",
		sceneLog: async () => "",
	} as never);
	assert.equal(fine.missedTimes, undefined);
});

test("every describe is held to the schema, retried once, and the moments pass reports what it missed", () => {
	const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
	const job = read("workers/ai-image-video/src/vision-job.mjs");
	assert.match(job, /schema: DESCRIBE_SCHEMA,/);
	assert.match(job, /mode === "describe" \? \{ schema: DESCRIBE_SCHEMA \}/);
	assert.match(job, /const first = await ask\(VISION_TEMPERATURE\);/);
	assert.match(job, /const retry = await ask\(DESCRIBE_RETRY_TEMPERATURE\);/);
	assert.match(job, /maxTokens: DESCRIBE_MAX_TOKENS,/);
	assert.match(job, /onScreenText: DESCRIBE_LONG/);
	assert.match(read("workers/ai-image-video/src/vision-moments.mjs"), /missedTimes: timeline\.missedTimes/);
	assert.match(read("workers/ai-image-video/src/llm-runtime.mjs"), /finishReason: json\?\.choices\?\.\[0\]\?\.finish_reason/);
});

test("every describe field has a limit that fits in the token room, and the retry is not the same request", () => {
	const strings: number[] = [];
	for (const [key, field] of Object.entries(DESCRIBE_SCHEMA.properties) as Array<[string, Record<string, unknown>]>) {
		if (field.type === "array") {
			const items = field.items as { type: string; maxLength?: number };
			assert.equal(items.type, "string", key);
			assert.ok(typeof field.maxItems === "number" && field.maxItems > 0, `${key} maxItems`);
			assert.ok(typeof items.maxLength === "number" && items.maxLength > 0, `${key} item maxLength`);
			strings.push((field.maxItems as number) * (items.maxLength as number));
		} else {
			assert.equal(field.type, "string", key);
			assert.ok(typeof field.maxLength === "number" && field.maxLength > 0, `${key} maxLength`);
			strings.push(field.maxLength as number);
		}
	}
	assert.deepEqual([...DESCRIBE_SCHEMA.required].sort(), Object.keys(DESCRIBE_SCHEMA.properties).sort());
	const chars = strings.reduce((a, b) => a + b, 0);
	// Two chars a token (worse than prose) plus room for the keys and quotes.
	assert.ok(chars / 2 + 200 <= DESCRIBE_MAX_TOKENS, `${chars} chars need more than ${DESCRIBE_MAX_TOKENS} tokens`);
	assert.ok(DESCRIBE_RETRY_TEMPERATURE > 0);
	// A full-length answer still parses.
	const full = Object.fromEntries(
		Object.entries(DESCRIBE_SCHEMA.properties).map(([key, field]) => {
			const f = field as { maxLength?: number; maxItems?: number; items?: { maxLength: number } };
			return [key, f.maxItems ? Array.from({ length: f.maxItems }, (_, i) => `${i}`.padEnd(f.items!.maxLength, "x")) : "y".repeat(f.maxLength!)];
		}),
	);
	const parsed = parseDescribeStructured(JSON.stringify(full));
	assert.ok(parsed);
	assert.equal(parsed.onScreenText?.length, 400);
	assert.equal(parsed.people?.length, 6);
});
