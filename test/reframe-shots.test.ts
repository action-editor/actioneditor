/**
 * Reframe by shot: the window cuts when the camera does, each shot frames one
 * subject, and a file that knows who is talking is framed on that person.
 *
 *   pnpm exec tsx test/reframe-shots.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	findCuts,
	frameDifference,
	movementOutsideCentre,
	planShots,
	summarizeShots,
	type ShotFace,
} from "../packages/actioneditor-core/src/ai/reframe-shots";
import { subsampleReframeKeyframes } from "../lib/editor/automation";
import { chooseFraming, describeFraming } from "../lib/bulk-generate/reframe-framing";
import { talkingHints } from "../lib/source/vision/reframe-subjects";

const face = (x: number, y = 300, size = 200): ShotFace => ({ x, y, width: size, height: size, confidence: 0.9 });
/** A 1920×1080 source cut to 9:16: the window is 607.5 wide. */
const CROP = { cropWidth: 607.5, cropHeight: 1080 };
const samplesOf = (frames: number, facesAt: (frame: number) => ShotFace[]) => {
	const out: Array<{ frame: number; faces: ShotFace[] }> = [];
	for (let f = 0; f < frames; f += 5) out.push({ frame: f, faces: facesAt(f) });
	return out;
};

test("a cut is a jump far above the motion around it", () => {
	const quiet = Array.from({ length: 20 }, () => 0.01);
	assert.deepEqual(findCuts(quiet), []);
	const withCut = [...quiet];
	withCut[7] = 0.3;
	assert.deepEqual(findCuts(withCut), [7]);
	// Fast motion throughout: no sample stands out, so none is a cut.
	assert.deepEqual(findCuts(Array.from({ length: 20 }, () => 0.09)), []);
	// Two cuts a few samples apart are both found.
	const two = [...quiet];
	two[4] = 0.25;
	two[9] = 0.4;
	assert.deepEqual(findCuts(two), [4, 9]);
});

test("frame difference is the mean brightness change", () => {
	assert.equal(frameDifference(new Uint8Array([0, 0]), new Uint8Array([255, 255])), 1);
	assert.equal(frameDifference(new Uint8Array([10, 10]), new Uint8Array([10, 10])), 0);
});

test("one person in a shot is followed, and the window jumps at a cut", () => {
	// Shot 1 (frames 0-149): a close-up on the right. Shot 2 (150-299): a close-up on the left.
	const samples = samplesOf(300, (f) => (f < 150 ? [face(1300 + f * 0.2)] : [face(300)]));
	const plan = planShots({ totalFrames: 300, frameRate: 30, samples, cutFrames: [150], ...CROP });
	assert.equal(plan.shots.length, 2);
	assert.deepEqual(plan.shots.map((s) => s.mode), ["face", "face"]);
	assert.equal(plan.shots[1].startFrame, 150);
	// No slide across the cut: the frame before is still on the right, the frame on it is on the left.
	assert.ok((plan.subjects[149]?.x ?? 0) > 1300);
	assert.equal(plan.subjects[150]?.x, 300);
	// Inside a shot the subject moves with the person.
	assert.ok((plan.subjects[100]?.x ?? 0) > (plan.subjects[10]?.x ?? 0));
});

test("two people who do not fit and no word on who is talking: the whole picture, for that shot only", () => {
	const samples = samplesOf(300, (f) => (f < 150 ? [face(1300)] : [face(300), face(1400)]));
	const plan = planShots({ totalFrames: 300, frameRate: 30, samples, cutFrames: [150], ...CROP });
	assert.deepEqual(plan.shots.map((s) => s.mode), ["face", "whole"]);
	assert.equal(plan.subjects[200], null);
	const summary = summarizeShots(plan.shots);
	assert.equal(summary.wholeShare, 0.5);
	assert.equal(summary.talking, 0);
});

test("two people close enough to share the window are both held", () => {
	const samples = samplesOf(150, () => [face(700, 300, 160), face(1000, 300, 160)]);
	const plan = planShots({ totalFrames: 150, frameRate: 30, samples, cutFrames: [], ...CROP });
	assert.equal(plan.shots[0].mode, "people");
	const box = plan.subjects[75];
	assert.equal(box?.x, 700);
	assert.equal(box?.width, 460);
});

test("a face seen once does not make a second person", () => {
	const samples = samplesOf(150, (f) => (f === 50 ? [face(1300), face(200)] : [face(1300)]));
	const plan = planShots({ totalFrames: 150, frameRate: 30, samples, cutFrames: [], ...CROP });
	assert.equal(plan.shots[0].mode, "face");
});

test("with who-is-talking hints a two-person shot is framed on the speaker, and cuts when the voice changes", () => {
	const samples = samplesOf(300, () => [face(300), face(1400)]);
	const plan = planShots({
		totalFrames: 300,
		frameRate: 30,
		samples,
		cutFrames: [],
		...CROP,
		hints: [
			{ time: 0, box: { x: 310, y: 300, width: 200, height: 200 } },
			{ time: 5, box: { x: 1390, y: 300, width: 200, height: 200 }, cut: true },
		],
	});
	assert.equal(plan.shots.length, 2);
	assert.deepEqual(plan.shots.map((s) => [s.mode, s.source]), [
		["face", "talking"],
		["face", "talking"],
	]);
	// The detected person the hint points at is the one followed.
	assert.equal(plan.subjects[10]?.x, 300);
	assert.equal(plan.subjects[200]?.x, 1400);
	assert.equal(summarizeShots(plan.shots).talking, 2);
});

test("a change of voice just before a picture cut is that cut, not a second one", () => {
	const samples = samplesOf(300, (f) => (f < 150 ? [face(1300)] : [face(300)]));
	const plan = planShots({
		totalFrames: 300,
		frameRate: 30,
		samples,
		cutFrames: [150],
		...CROP,
		hints: [
			{ time: 0, box: { x: 1300, y: 300, width: 200, height: 200 } },
			{ time: 4.6, box: { x: 300, y: 300, width: 200, height: 200 }, cut: true },
			{ time: 6, box: { x: 300, y: 300, width: 200, height: 200 } },
		],
	});
	assert.deepEqual(plan.shots.map((s) => s.startFrame), [0, 150]);
	// The early hint names the next shot's speaker; the first shot still follows its own person.
	assert.ok((plan.subjects[140]?.x ?? 0) >= 1300);
	assert.equal(plan.subjects[160]?.x, 300);
});

test("a speaker who is only a thumbnail shows the whole picture", () => {
	const samples = samplesOf(150, () => [face(1700, 900, 60)]);
	const plan = planShots({
		totalFrames: 150,
		frameRate: 30,
		samples,
		cutFrames: [],
		...CROP,
		hints: [{ time: 0, box: null, whole: true }],
	});
	assert.deepEqual([plan.shots[0].mode, plan.shots[0].source], ["whole", "talking"]);
});

test("nobody found: the centre", () => {
	const plan = planShots({ totalFrames: 90, frameRate: 30, samples: samplesOf(90, () => []), cutFrames: [], ...CROP });
	assert.equal(plan.shots[0].mode, "center");
	assert.equal(plan.subjects[40], null);
});

test("thinning keyframes keeps the frame before a cut and the frame on it", () => {
	const keyframes = Array.from({ length: 90 }, (_, i) => ({
		time: i / 30,
		cropX: i < 45 ? 1200 : 200,
		cropY: 0,
		cropWidth: 607,
		cropHeight: 1080,
		scale: 1,
		...(i === 45 ? { cut: true } : {}),
	}));
	const thin = subsampleReframeKeyframes(keyframes, 2);
	const before = thin.findIndex((k) => k.cut) - 1;
	assert.ok(before >= 0);
	assert.equal(thin[before].time, 44 / 30);
	assert.equal(thin[before].cropX, 1200);
	assert.equal(thin[before + 1].cropX, 200);
	assert.ok(thin.length < 20, `kept ${thin.length} keyframes`);
	assert.equal(thin[thin.length - 1].time, 89 / 30);
});

test("the framing note says which rule showed the whole picture", () => {
	const base = { ratio: "9:16", reframeEnabled: true, forceZoomedOut: false, jitterThreshold: 0.8, textClippedLimit: 0.1 };
	const ok = { keyframes: [], outputWidth: 1080, outputHeight: 1920, success: true };
	assert.equal(chooseFraming({ ...base, reframeEnabled: false, result: null }).framing.layout, "source");
	assert.deepEqual(
		[chooseFraming({ ...base, forceZoomedOut: true, result: null }).framing.reason],
		["forced"],
	);
	const failed = chooseFraming({ ...base, result: null, analysisError: "Failed to load video for reframing" });
	assert.equal(failed.useZoomedOut, true);
	assert.equal(failed.framing.reason, "analysis-failed");
	assert.match(describeFraming(failed.framing), /could not be analysed \(Failed to load video for reframing\)/);
	const jitter = chooseFraming({ ...base, result: { ...ok, jittery: true, jitterScore: 0.93 } });
	assert.equal(jitter.framing.reason, "jitter");
	assert.match(describeFraming(jitter.framing), /jitter 0\.93/);
	const text = chooseFraming({ ...base, result: { ...ok, textSource: "index", textClippedRatio: 0.4 } });
	assert.equal(text.framing.reason, "text-clipped");
	const followed = chooseFraming({
		...base,
		result: {
			...ok,
			jitterScore: 0.1,
			faceDetector: "mediapipe",
			faceShare: 0.9,
			shots: { shots: 3, face: 2, people: 0, whole: 1, center: 0, talking: 0, wholeShare: 0.3 },
		},
	});
	assert.equal(followed.useZoomedOut, false);
	assert.equal(followed.framing.layout, "followed");
	const line = describeFraming(followed.framing);
	assert.match(line, /3 shots: 2 on one person, 1 showing the whole picture/);
	assert.match(line, /no who-is-talking data/);
	assert.match(line, /90% of the frames looked at \(mediapipe\)/);
});

test("index rows become hints in the video's own pixels, clip time", () => {
	// Boxes read at 960×540 for a 1920×1080 video. Voice 0 talks 0-12 s on the left, voice 1 from 12 s on the right.
	const faces = [];
	for (let t = 0; t <= 30; t += 2) {
		faces.push({ tSec: t, box: { x: 150, y: 150, width: 100, height: 100 }, speaker: 0 });
		faces.push({ tSec: t, box: { x: 700, y: 150, width: 100, height: 100 }, speaker: 1 });
	}
	const turns = [
		{ voice: 0, start: 0, end: 12 },
		{ voice: 1, start: 12, end: 30 },
	];
	const hints = talkingHints({ faces, turns }, { width: 960, height: 540 }, { startSec: 5, endSec: 20, videoWidth: 1920, videoHeight: 1080 });
	assert.deepEqual(hints[0], { time: 0, box: { x: 300, y: 300, width: 200, height: 200 } });
	const change = hints.find((h) => h.cut);
	assert.equal(change?.time, 7);
	assert.equal(change?.box?.x, 1400);
	assert.ok(hints.every((h) => h.time >= 0 && h.time < 15));
	// Without turns, or without faces matched to a voice, the file does not know who is talking.
	assert.deepEqual(talkingHints({ faces, turns: [] }, null, { startSec: 5, endSec: 20, videoWidth: 1920, videoHeight: 1080 }), []);
	const unmatched = faces.map((f) => ({ tSec: f.tSec, box: f.box }));
	assert.deepEqual(talkingHints({ faces: unmatched, turns }, null, { startSec: 5, endSec: 20, videoWidth: 1920, videoHeight: 1080 }), []);
});

/** A 32×18 thumbnail: flat grey, with the given columns set to `level`. */
const thumb = (cols: number[], level: number, noise = 0) => {
	const out = new Uint8Array(32 * 18).fill(100);
	for (let p = 0; p < out.length; p++) {
		if (noise) out[p] += (p * 7) % noise;
		if (cols.includes(p % 32)) out[p] = level;
	}
	return out;
};

test("a shot nobody was found in shows the whole picture when what moves is at the sides", () => {
	// Two people at the sides of a wide shot, each moving; the middle (a table) is still.
	const sides = [7, 8, 9, 22, 23, 24];
	const wide = Array.from({ length: 30 }, (_, i) => thumb(sides, i % 2 ? 150 : 110));
	const outside = movementOutsideCentre(wide, 32, 607.5 / 1920);
	assert.ok(outside != null && outside > 0.9, `outside ${outside}`);
	// Movement in the middle: the centre window has it.
	const middle = Array.from({ length: 30 }, (_, i) => thumb([14, 15, 16, 17], i % 2 ? 150 : 110));
	assert.ok((movementOutsideCentre(middle, 32, 607.5 / 1920) ?? 1) < 0.1);
	// A still picture, and one that changes alike everywhere, say nothing.
	assert.equal(movementOutsideCentre(Array.from({ length: 10 }, () => thumb([], 0)), 32, 0.3), null);
	const flicker = Array.from({ length: 10 }, (_, i) => new Uint8Array(32 * 18).fill(i % 2 ? 100 : 104));
	assert.equal(movementOutsideCentre(flicker, 32, 0.3), null);

	const samples = samplesOf(150, () => []);
	const plan = planShots({
		totalFrames: 150,
		frameRate: 30,
		samples,
		cutFrames: [],
		...CROP,
		thumbnails: { columns: 32, frames: wide },
		sourceWidth: 1920,
	});
	assert.equal(plan.shots[0].mode, "whole");
	const still = planShots({
		totalFrames: 150,
		frameRate: 30,
		samples,
		cutFrames: [],
		...CROP,
		thumbnails: { columns: 32, frames: middle },
		sourceWidth: 1920,
	});
	assert.equal(still.shots[0].mode, "center");
});
