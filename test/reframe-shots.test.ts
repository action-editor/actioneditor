/**
 * Reframe by shot: the window cuts when the camera does, each shot frames one
 * subject, and a file that knows who is talking is framed on that person.
 *
 *   pnpm exec tsx test/reframe-shots.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	FAR_FACE_SHARE,
	MAX_PUNCH_IN,
	edgeSlivers,
	findCuts,
	frameDifference,
	movementOutsideCentre,
	planShots,
	punchInFor,
	summarizeShots,
	type ShotFace,
} from "../packages/actioneditor-core/src/ai/reframe-shots";
import { subsampleReframeKeyframes } from "../lib/editor/automation";
import { chooseFraming, describeFraming } from "../lib/bulk-generate/reframe-framing";
import { carrySpeakerLabels, talkingFace, talkingHints } from "../lib/source/vision/reframe-subjects";
import { groupStills } from "../lib/source/vision/box-motion";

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
	// The person on the right walks 300 px, more than a quarter of the window, so the window goes with them.
	const samples = samplesOf(300, (f) => (f < 150 ? [face(1300 + f * 2)] : [face(300)]));
	const plan = planShots({ totalFrames: 300, frameRate: 30, samples, cutFrames: [150], ...CROP });
	assert.ok((plan.subjects[140]?.x ?? 0) - (plan.subjects[10]?.x ?? 0) > 200);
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

test("the shot stays with the person in front when their face is missed more often than a small one behind", () => {
	const main = face(500, 300, 240);
	const behind = face(1500, 420, 130);
	const framed = (facesAt: (frame: number) => ShotFace[]) => {
		const plan = planShots({ totalFrames: 300, frameRate: 30, samples: samplesOf(300, facesAt), cutFrames: [], ...CROP });
		const at = plan.subjects[150];
		return { mode: plan.shots[0].mode, middle: at ? at.x + at.width / 2 : null };
	};
	// They look down at a phone most of the time: found on one sample in five, all through the shot.
	assert.deepEqual(framed((f) => (f % 25 === 0 ? [main, behind] : [behind])), { mode: "face", middle: 620 });
	// Somebody walks past close to the camera: large, and there for a moment only.
	assert.deepEqual(framed((f) => (f >= 100 && f < 145 ? [face(300 + f, 100, 400), behind] : [behind])), { mode: "face", middle: 1565 });
	// A large find the detector was not sure of, now and then: a slip.
	assert.deepEqual(framed((f) => (f % 25 === 0 ? [{ ...main, confidence: 0.55 }, behind] : [behind])), { mode: "face", middle: 1565 });
	// Nobody in front: the small face is the shot's person, as it was.
	assert.deepEqual(framed(() => [behind]), { mode: "face", middle: 1565 });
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

test("a wide shot whose speaker is labelled on only some stills is still framed on the speaker", () => {
	// The pattern of a real interview (1280×720): a close-up of the speaker, then a wide shot of two people
	// where the who-is-talking pass labelled her small face on some stills and not on others.
	const labelled = new Set([147.5, 148, 148.5, 149, 150.5, 152.5, 156.5, 158, 158.5, 160, 160.5, 161, 161.5, 162, 162.5, 163, 163.5, 168, 168.5, 169.5, 170]);
	const faces: Array<{ tSec: number; box: { x: number; y: number; width: number; height: number }; speaker?: number }> = [];
	for (let t = 117; t <= 177; t += 0.5) {
		if (t < 123.5 || t >= 172) faces.push({ tSec: t, box: { x: 450, y: 100, width: 176, height: 240 } });
		else if (t < 147.5) faces.push({ tSec: t, box: { x: 710, y: 90, width: 160, height: 226 }, speaker: 0 });
		else {
			faces.push({ tSec: t, box: { x: 337, y: 174, width: 37, height: 53 } });
			faces.push({ tSec: t, box: { x: 892, y: 171, width: 41, height: 61 }, ...(labelled.has(t) ? { speaker: 0 } : {}) });
			faces.push({ tSec: t, box: { x: 973, y: 26, width: 40, height: 48 } });
		}
	}
	const turns = [
		{ voice: 1, start: 110.5, end: 122.5 },
		{ voice: 0, start: 123.2, end: 170.7 },
		{ voice: 2, start: 171.9, end: 182 },
	];
	const startSec = 123.14;
	const hints = talkingHints({ faces, turns }, { width: 1280, height: 720 }, { startSec, endSec: 170.32, videoWidth: 1280, videoHeight: 720 });
	// Every still of the wide shot names her face, none says "whole" and none says nobody.
	const wide = hints.filter((h) => h.time > 147.5 - startSec);
	assert.equal(wide.length, 45);
	assert.ok(wide.every((h) => h.box && h.box.x === 892 && !h.whole));
	// The one change inside her turn is at the camera's cut.
	const changes = hints.filter((h) => h.cut && h.time > 1);
	assert.deepEqual(changes.map((h) => Math.round(h.time * 10) / 10), [24.4]);

	// The engine finds her in the close-up and nobody in the wide shot; the camera cut is at frame 728.
	const samples = samplesOf(1415, (f) => (f < 728 ? [{ x: 712, y: 92, width: 158, height: 224, confidence: 0.9 }] : []));
	const plan = planShots({ totalFrames: 1415, frameRate: 30, samples, cutFrames: [728], hints, cropWidth: 405, cropHeight: 720 });
	assert.deepEqual(plan.shots.map((s) => [s.startFrame, s.mode, s.source]), [
		[0, "face", "talking"],
		[728, "face", "talking"],
	]);
	assert.equal(plan.subjects[727]?.x, 712);
	for (const f of [728, 900, 1100, 1414]) assert.equal(plan.subjects[f]?.x, 892);
});

test("a subject that stays put gets a window that stays still", () => {
	// A seated person: the head sways 40 px either way, with one stray detection far off.
	const samples = samplesOf(300, (f) => [face(f === 100 ? 200 : 900 + Math.round(40 * Math.sin(f / 7)))]);
	const plan = planShots({ totalFrames: 300, frameRate: 30, samples, cutFrames: [], ...CROP });
	const xs = new Set(plan.subjects.map((b) => b?.x));
	assert.equal(xs.size, 1);
	const held = plan.subjects[0]?.x ?? 0;
	assert.ok(held > 860 && held < 940, `held at ${held}`);
});

test("text read on only some stills of a shot does not make the window hop", async () => {
	// A close-up (1280×720) with a slogan on the person's shirt, read on a few scattered stills.
	const { AutoReframeEngine, DEFAULT_REFRAME_SETTINGS } = await import("../packages/actioneditor-core/src/ai/auto-reframe-engine");
	// biome-ignore lint/suspicious/noExplicitAny: the test fills the engine's caches the way an analysis does
	const engine = new AutoReframeEngine() as any;
	engine.sampleCache = samplesOf(600, () => [{ x: 710, y: 90, width: 160, height: 226, confidence: 0.9 }]);
	engine.cutFrameCache = [];
	engine.signatureCache = engine.sampleCache.map(() => null);
	engine.hintCache = null;
	engine.indexedTextCache = [0.4, 8, 11, 14].map((time) => ({ time, x: 638, y: 475, width: 363, height: 111, confidence: 0.9 }));
	const settings = { ...DEFAULT_REFRAME_SETTINGS, followSubject: true };
	const out = await engine.computeShotKeyframes(1280, 720, { ratio: 9 / 16 }, settings, 600, 30);
	const xs = new Set(out.keyframes.map((k: { cropX: number }) => Math.round(k.cropX)));
	assert.equal(xs.size, 1, `window x values ${[...xs].join(", ")}`);
	const x = [...xs][0] as number;
	// The slogan (638–1001) is inside the 405-wide window for the whole shot.
	assert.ok(x <= 638 && x + 405 >= 1001, `window at ${x}`);
	assert.equal(out.jitterScore, 0);
});

test("a voice's label is carried along one face, both ways, and stops at a cut", () => {
	const at = (t: number, x: number, speaker?: number) => ({ tSec: t, box: { x, y: 100, width: 100, height: 100 }, ...(speaker == null ? {} : { speaker }) });
	const stills = carrySpeakerLabels(groupStills([at(0, 200), at(0.5, 204, 3), at(1, 208), at(1.5, 900), at(2, 900), at(6, 210)]));
	// Before and after the labelled still, on the same face; the face across the cut and the one after a long gap stay unlabelled.
	assert.deepEqual(stills.map((s) => s.rows[0].speaker ?? null), [3, 3, 3, null, null, null]);
	// A face another voice has keeps its own.
	const two = carrySpeakerLabels(groupStills([at(0, 200, 1), at(0.5, 204, 2)]));
	assert.deepEqual(two.map((s) => s.rows[0].speaker), [1, 2]);
});

test("a small talking face is framed in a wide shot and shows whole as a tile at the edge", () => {
	const small = (x: number, y: number) => [{ box: { x, y, width: 41, height: 61 }, speaker: 0 }];
	assert.deepEqual(talkingFace(small(892, 171), 0, 1280, 720), { box: { x: 892, y: 171, width: 41, height: 61 }, whole: false });
	assert.deepEqual(talkingFace(small(1200, 620), 0, 1280, 720), { box: null, whole: true });
	assert.deepEqual(talkingFace(small(600, 20), 0, 1280, 720), { box: null, whole: true });
	assert.deepEqual(talkingFace(small(892, 171), 1, 1280, 720), { box: null, whole: false });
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

test("a cut a few frames from a clip's start or end marks a sliver of another shot", () => {
	// 47 s at 30 a second: a cut on frame 4, one mid-clip, and one 5 frames before the end.
	assert.deepEqual(edgeSlivers([4, 728, 1410], 1415, 30), { leadFrame: 4, tailFrame: 1410 });
	// Cuts well inside the clip are ordinary shots.
	assert.deepEqual(edgeSlivers([300, 728], 1415, 30), { leadFrame: null, tailFrame: null });
	// Two cuts in the opening frames are quick cutting, not a sliver.
	assert.equal(edgeSlivers([3, 9], 1415, 30).leadFrame, null);
	// A clip too short to have a sliver and a shot.
	assert.equal(edgeSlivers([4], 40, 30).leadFrame, null);
});

test("the window moves in on one far person, by one amount for the shot, and never past its limit", async () => {
	assert.equal(punchInFor(235, 720), 1);
	assert.equal(punchInFor(0, 720), 1);
	assert.ok(Math.abs(punchInFor(86.4, 720) - FAR_FACE_SHARE / 0.12) < 1e-9);
	assert.equal(punchInFor(62, 720), MAX_PUNCH_IN);

	// A wide shot (1280×720): a seated speaker with a 41×62 face at the right.
	const { AutoReframeEngine, DEFAULT_REFRAME_SETTINGS } = await import("../packages/actioneditor-core/src/ai/auto-reframe-engine");
	// biome-ignore lint/suspicious/noExplicitAny: the test fills the engine's caches the way an analysis does
	const engine = new AutoReframeEngine() as any;
	engine.sampleCache = samplesOf(600, () => [{ x: 893, y: 171, width: 41, height: 62, confidence: 0.9 }]);
	engine.cutFrameCache = [];
	engine.signatureCache = engine.sampleCache.map(() => null);
	engine.hintCache = null;
	engine.indexedTextCache = null;
	const settings = { ...DEFAULT_REFRAME_SETTINGS, followSubject: true };
	const out = await engine.computeShotKeyframes(1280, 720, { ratio: 9 / 16 }, settings, 600, 30);
	const widths = new Set(out.keyframes.map((k: { cropWidth: number }) => k.cropWidth));
	assert.deepEqual([...widths], [300]);
	const first = out.keyframes[0] as { cropX: number; cropY: number; cropWidth: number; cropHeight: number };
	assert.equal(first.cropHeight, 533);
	// The face's centre (913.5) is in the middle third of the window, and the window is inside the picture.
	const across = (913.5 - first.cropX) / first.cropWidth;
	assert.ok(across >= 1 / 3 - 0.01 && across <= 2 / 3 + 0.01, `face ${across.toFixed(2)} across the window`);
	assert.ok(first.cropY >= 0 && first.cropY + first.cropHeight <= 720);
	assert.ok(first.cropY <= 171 && first.cropY + first.cropHeight >= 233);
	assert.equal(out.shots.closer, 1);
	assert.equal(out.jitterScore, 0);

	// Text the smaller window would cut or have to widen for: the shot keeps the full window.
	engine.indexedTextCache = [1, 5, 9].map((time) => ({ time, x: 640, y: 400, width: 380, height: 60, confidence: 0.9 }));
	const withText = await engine.computeShotKeyframes(1280, 720, { ratio: 9 / 16 }, settings, 600, 30);
	assert.equal(withText.keyframes[0].cropWidth, 405);
	assert.equal(withText.shots.closer, undefined);

	// A close-up is left as it is.
	engine.indexedTextCache = null;
	engine.sampleCache = samplesOf(600, () => [{ x: 710, y: 90, width: 160, height: 226, confidence: 0.9 }]);
	const close = await engine.computeShotKeyframes(1280, 720, { ratio: 9 / 16 }, settings, 600, 30);
	assert.equal(close.keyframes[0].cropWidth, 405);
});

test("a clip that opens on a sliver of another shot is told to hold the picture", async () => {
	const { AutoReframeEngine, DEFAULT_REFRAME_SETTINGS } = await import("../packages/actioneditor-core/src/ai/auto-reframe-engine");
	// biome-ignore lint/suspicious/noExplicitAny: the test fills the engine's caches the way an analysis does
	const engine = new AutoReframeEngine() as any;
	engine.sampleCache = samplesOf(600, () => [{ x: 710, y: 90, width: 160, height: 226, confidence: 0.9 }]);
	engine.cutFrameCache = [4];
	engine.signatureCache = engine.sampleCache.map(() => null);
	engine.hintCache = null;
	engine.indexedTextCache = null;
	const settings = { ...DEFAULT_REFRAME_SETTINGS, followSubject: true };
	const out = await engine.computeShotKeyframes(1280, 720, { ratio: 9 / 16 }, settings, 600, 30);
	assert.equal(out.shots.shots, 1);
	assert.deepEqual(out.holdPicture, { until: 4 / 30 });
	engine.cutFrameCache = [300];
	const plain = await engine.computeShotKeyframes(1280, 720, { ratio: 9 / 16 }, settings, 600, 30);
	assert.equal(plain.holdPicture, undefined);
});

test("the framing note says when a shot moved in closer", () => {
	const note = describeFraming({
		ratio: "9:16",
		layout: "followed",
		shots: { shots: 2, face: 2, people: 0, whole: 0, center: 0, talking: 2, wholeShare: 0, closer: 1 },
	} as never);
	assert.match(note, /1 moved in closer on someone far from the camera\./);
});

test("a clip told to hold its picture shows the frame next to the sliver, at either end", async () => {
	const { VideoEngine } = await import("../packages/actioneditor-core/src/video/video-engine");
	// biome-ignore lint/suspicious/noExplicitAny: reads the engine's own source-time rule
	const engine = new VideoEngine() as any;
	const clip = {
		id: "held-clip",
		mediaId: "m",
		trackId: "t",
		startTime: 2,
		duration: 10,
		inPoint: 100,
		outPoint: 110,
		effects: [],
		audioEffects: [],
		transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
		volume: 1,
		keyframes: [],
		holdPicture: { until: 4 / 30, from: 9.8 },
	};
	const at = (time: number) => engine.createClipRenderInfo(clip, time).sourceTime as number;
	// Timeline 2.0 s is the clip's first frame: the picture is the one 4 frames in.
	assert.ok(Math.abs(at(2) - (100 + 4 / 30)) < 1e-9);
	assert.ok(Math.abs(at(2 + 2 / 30) - (100 + 4 / 30)) < 1e-9);
	// Past the sliver the picture runs as usual.
	assert.ok(Math.abs(at(5) - 103) < 1e-9);
	// And the last frames hold the picture before the tail sliver.
	assert.ok(Math.abs(at(11.95) - 109.8) < 1e-9);
	const plain = { ...clip, id: "plain-clip", holdPicture: undefined };
	assert.ok(Math.abs((engine.createClipRenderInfo(plain, 2).sourceTime as number) - 100) < 1e-9);
});
