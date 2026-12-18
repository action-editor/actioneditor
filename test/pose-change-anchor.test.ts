/**
 * Shot-change detection for Wan I2V.
 *
 * Grounded in two real takes that came back wrong (mcp_jobs 81260ff1 "she
 * stands up and walks forward" and 5d31a4eb "She stands up"): both started from
 * an overhead still of a woman lying on a bed, both finished still lying on the
 * bed, and both ran with endAnchor off, so Wan only ever had the recumbent
 * frame. The gate here has to fire on those two and stay off for the ordinary
 * walking hop the `endAnchor: off` default was measured on.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildRoomToStandStart,
	redrawUnfinishedStandUp,
	restoreStandUpEnd,
	readStandUpClip,
	greyLeftAround,
	photoBorderSides,
	buildShotChangeStill,
	DEFAULT_WALK_PROMPT,
	postureNote,
	SHOT_CHANGE_DRAWS,
	shotChangeStillBeats,
} from "../workers/ai-image-video/src/comfy-jobs.mjs";
import {
	classifySkeletonPosture,
	decodeSimcc,
	detectorInput,
	hasRoomToStand,
	legCoverage,
	legsLookBare,
	POSE_KEYPOINTS,
	poseWindow,
} from "../workers/ai-image-video/src/pose-skeleton.mjs";
import {
	acceptShotChangeStill,
	CLEAR_UPRIGHT_RATIO,
	classifyPosture,
	LOCOMOTION_RE,
	needsShotChange,
	POSE_CHANGE_RE,
	posePromptIntent,
	postureImproved,
	roomToStandPrompt,
	roomAroundPhotoPrompt,
	standRoomLayout,
	photoKeptScore,
	SIT_UP_RE,
	standUpEndFacePrompt,
	pullBackFilter,
	photoPasteFilter,
	standUpTrack,
	PHOTO_KEPT_MIN,
	STAND_UP_MOTION,
	SHOT_CHANGE_NEGATIVE,
	shotChangeAnchorPrompt,
	UPRIGHT_RATIO,
} from "../workers/ai-image-video/src/pose-change.mjs";

// Fixtures carry frameWidth/frameHeight because that is what the CPU detector
// returns, even though the classifier reads only the boxes.
/** The failing still: 512×768 overhead, she fills the frame, she is on a bed. */
const ON_BED = {
	frameWidth: 512,
	frameHeight: 768,
	person: { x: 40, y: 0, width: 432, height: 768 },
	supports: [
		{ label: "bed", score: 0.9, box: { x: 0, y: 0, width: 512, height: 768 } },
	],
};
/** An ordinary standing avatar still: tall box, furniture is scenery. */
const STANDING = {
	frameWidth: 512,
	frameHeight: 768,
	person: { x: 180, y: 60, width: 150, height: 700 },
	supports: [
		{
			label: "couch",
			score: 0.8,
			box: { x: 0, y: 600, width: 200, height: 168 },
		},
	],
};

test("the two prompts that failed are read as pose changes", () => {
	for (const p of ["She stands up", "she stands up and walks forward"]) {
		assert.ok(POSE_CHANGE_RE.test(p), `${p} must read as a pose change`);
	}
	assert.equal(
		posePromptIntent("she stands up and walks forward").locomotion,
		true,
	);
	// "She stands up" alone asks for no travel, which is why the walking-only
	// gate below cannot be the one that catches it.
	assert.equal(posePromptIntent("She stands up").locomotion, false);
});

test("a static mention of standing is not a transition", () => {
	// Bare "stands" describes a pose. Treating it as a transition would generate
	// an end still on hops that merely say where someone is.
	for (const p of [
		"she stands in the kitchen talking to camera",
		"a man standing on a stoop, natural hand gestures",
		"stays facing the camera, full body visible",
	]) {
		assert.equal(POSE_CHANGE_RE.test(p), false, `${p} must not trigger`);
	}
});

test("the default walk prompt is travel, not a pose change", () => {
	const intent = posePromptIntent(DEFAULT_WALK_PROMPT);
	assert.equal(intent.locomotion, true);
	assert.equal(intent.poseChange, false);
});

test("an overhead frame of someone on a bed is not called upright", () => {
	// The trap: a portrait frame of a recumbent subject gives a TALL person box,
	// so aspect ratio alone says upright. Furniture overlap is what survives the
	// camera angle, and this box would pass the ratio test on its own.
	const onBed = classifyPosture(ON_BED);
	assert.ok(onBed, "the fixture has a person box");
	assert.ok(
		onBed.uprightRatio >= UPRIGHT_RATIO,
		"this box is tall enough that aspect alone would misread it",
	);
	assert.equal(onBed.posture, "supported");
	assert.equal(onBed.supportLabel, "bed");

	const standing = classifyPosture(STANDING);
	assert.equal(standing?.posture, "upright");
});

test("both failing takes would now generate an end still", () => {
	const posture = classifyPosture(ON_BED);
	assert.equal(
		needsShotChange({ motionPrompt: "She stands up", posture }),
		true,
	);
	assert.equal(
		needsShotChange({
			motionPrompt: "she stands up and walks forward",
			posture,
		}),
		true,
	);
	// Travel asked of someone on a bed has the same problem — no floor in frame —
	// even with no pose verb at all.
	assert.equal(
		needsShotChange({ motionPrompt: "she walks forward", posture }),
		true,
	);
});

test("a walk from a standing still stays on the measured default", () => {
	const posture = classifyPosture(STANDING);
	assert.equal(
		needsShotChange({ motionPrompt: DEFAULT_WALK_PROMPT, posture }),
		false,
	);
	assert.equal(
		needsShotChange({ motionPrompt: "She walks from left to right", posture }),
		false,
	);
	// Already on her feet: standing up is a no-op, and an end frame would only
	// fight whatever motion was asked for.
	assert.equal(
		needsShotChange({ motionPrompt: "She stands up", posture }),
		false,
	);
});

test("a pose-change verb fires without a posture reading; a walk does not", () => {
	// a4d888d7: vision-index was unknown on clore-110499, posture was null, and
	// this gate staying off meant Wan only ever saw the overhead bed still.
	// "She stands up" names a shot the start frame cannot contain — that does
	// not depend on YOLOS being loaded. Walking hops still need a reading,
	// because an unverified positional anchor is what cut travel from 0.69 to 0.17.
	assert.equal(
		needsShotChange({ motionPrompt: "She stands up", posture: null }),
		true,
	);
	assert.equal(
		needsShotChange({
			motionPrompt: "she stands up and walks forward",
			posture: null,
		}),
		true,
	);
	assert.equal(
		needsShotChange({ motionPrompt: DEFAULT_WALK_PROMPT, posture: null }),
		false,
	);
	assert.equal(classifyPosture({ person: null }), null);
	assert.equal(
		classifyPosture({ person: { x: 0, y: 0, width: 0, height: 0 } }),
		null,
	);
});

test("an overhead fill without a bed box is not called upright", () => {
	// YOLOS often misses a white sheet as `bed`. The person box on the failing
	// stills is tall because the crop *is* the body (~1.78), not because she is
	// standing. That miss used to read as upright and skip the still.
	const noBed = classifyPosture({
		frameWidth: 512,
		frameHeight: 768,
		person: { x: 40, y: 0, width: 432, height: 768 },
		supports: [],
	});
	assert.ok(noBed);
	assert.ok(noBed.uprightRatio >= UPRIGHT_RATIO);
	assert.ok(noBed.uprightRatio < CLEAR_UPRIGHT_RATIO);
	assert.equal(noBed.posture, "unknown");
	assert.equal(
		needsShotChange({ motionPrompt: "She stands up", posture: noBed }),
		true,
	);
});

test("an unverified pose-change still is kept; a readable recumbent one is not", () => {
	const before = classifyPosture(ON_BED);
	assert.deepEqual(acceptShotChangeStill(before, null, { poseChange: true }), {
		ok: true,
		unverified: true,
	});
	assert.deepEqual(acceptShotChangeStill(before, before, { poseChange: true }), {
		ok: false,
		unverified: false,
	});
	assert.deepEqual(
		acceptShotChangeStill(null, classifyPosture(STANDING), { poseChange: true }),
		{ ok: true, unverified: false },
	);
});

test("verification rejects a still that is still lying down", () => {
	const before = classifyPosture(ON_BED)!;
	// Qwen keeping the overhead bed shot is the expected failure mode.
	assert.equal(postureImproved(before, classifyPosture(ON_BED)), false);
	assert.equal(postureImproved(before, null), false);
	assert.equal(postureImproved(before, classifyPosture(STANDING)), true);
});

test("the end-still prompt names a camera instead of the old relational endpoint", () => {
	const prompt = shotChangeAnchorPrompt(
		"a very heavy woman with a large protruding belly",
	);
	// What chainAnchorPrompt got wrong here, in both directions.
	assert.doesNotMatch(
		prompt,
		/where the described motion ends/i,
		"a still model at denoise 1 has no referent for a relation",
	);
	assert.doesNotMatch(
		prompt,
		/same background/i,
		"on a tight overhead crop that is an instruction to keep the wrong shot",
	);
	assert.match(prompt, /camera pulled back/i);
	assert.match(prompt, /floor/i);
	assert.match(prompt, /head to feet/i);
	assert.match(prompt, /standing upright/i);
	// Physique has to ride along as a description, because the compose body lock
	// is skipped for this still.
	assert.match(prompt, /large protruding belly/);
	assert.match(prompt, /spherical stomach/);
	assert.match(prompt, /thicker thighs/);
	assert.match(prompt, /do not slim/i);
	const fatter = prompt.match(/much fatter body/gi) ?? [];
	assert.ok(
		fatter.length >= 6,
		"physique stack is bookended so the pose instruction cannot bury it",
	);
	assert.match(prompt, /^[\s(]*much fatter body/i);
	assert.match(prompt, /not slimmer\.\s*$/i);
});

test("the endpoint does not vary with the motion prompt", () => {
	// Both failing takes want the same end frame — on her feet. Shaping it around
	// the movement is what a still model at denoise 1 cannot do, and is the thing
	// the endAnchor measurements ruled out. Travel stays Wan's job.
	// The hazard of dropping the leading motion argument is a stale call site
	// silently passing the motion prompt as the physique description, which would
	// paste "She stands up" in where "a very heavy woman" belongs.
	const jobs = readFileSync(
		join(process.cwd(), "workers/ai-image-video/src/comfy-jobs.mjs"),
		"utf8",
	);
	assert.match(jobs, /shotChangeAnchorPrompt\(appearance\)/);
	assert.doesNotMatch(jobs, /shotChangeAnchorPrompt\(motionPrompt/);

	const bare = shotChangeAnchorPrompt();
	assert.match(bare, /standing upright/i);
	assert.doesNotMatch(bare, /undefined/, "a missing appearance must not leak");
	assert.doesNotMatch(
		bare,
		/do not slim the body/i,
		"no physique clause to hold",
	);
});

test("the negative frees the silhouette but still holds the body size", () => {
	// The shipped negative for this workflow says "changed silhouette", which is
	// right for a compose and exactly wrong when the pose must change.
	assert.doesNotMatch(SHOT_CHANGE_NEGATIVE, /changed silhouette/i);
	assert.match(SHOT_CHANGE_NEGATIVE, /different body size than Picture 1/);
	assert.match(SHOT_CHANGE_NEGATIVE, /lying down/i);
	assert.match(SHOT_CHANGE_NEGATIVE, /top-down view/i);
	assert.match(SHOT_CHANGE_NEGATIVE, /slimmer body/i);
	// At CFG 4 this phrase pulls extreme builds toward an average adult.
	assert.doesNotMatch(SHOT_CHANGE_NEGATIVE, /idealized proportions/i);
});

test("locomotion needs a travel verb, not the word forward", () => {
	assert.equal(
		LOCOMOTION_RE.test("stays facing forward, hat brim in front"),
		false,
	);
	assert.equal(LOCOMOTION_RE.test("she walks forward"), true);
	assert.equal(LOCOMOTION_RE.test("crosses the room"), true);
});

// --- buildShotChangeStill, with the Comfy and vision calls faked ------------

const START = new Uint8Array([1, 1, 1]);
const STOOD_UP = new Uint8Array([2, 2, 2]);

function harness({ generated = STOOD_UP, after = STANDING } = {}) {
	type LockedCall = {
		name: string;
		inputs: Record<string, unknown>;
		timeoutMs?: number;
	};
	const calls: { workflows: LockedCall[]; written: string[] } = {
		workflows: [],
		written: [],
	};
	return {
		calls,
		deps: {
			imageRef: "https://example.com/last-frame.jpg",
			motionPrompt: "She stands up",
			appearance: "a very heavy woman",
			jobId: "job-1",
			fetchBytes: async () => START,
			runLockedWorkflow: async (job: LockedCall) => {
				calls.workflows.push(job);
				return { bytes: generated };
			},
			writeComfyInput: async (name: string) => {
				calls.written.push(name);
				return `/input/${name}`;
			},
			detectPosture: async (bytes: Uint8Array | null) =>
				bytes?.[0] === START[0] ? ON_BED : after,
			// No skeleton reader unless a test hands one in: the real one fetches models.
			readSkeleton: (async () => null) as (bytes: Uint8Array) => Promise<Posture | null>,
		},
	};
}

test("a verified standing still is written and returned", async () => {
	const { calls, deps } = harness();
	const out = await buildShotChangeStill(deps);
	assert.ok(out, "the still should be accepted");
	assert.equal(out?.name, "shot-change-job-1.png");
	assert.deepEqual(calls.written, ["shot-change-job-1.png"]);
	assert.equal(calls.workflows.length, 1);

	const inputs = calls.workflows[0].inputs;
	assert.equal(calls.workflows[0].name, "flux2_klein_edit");
	// "Copy that exact silhouette" is an instruction to keep the pose we are
	// changing, so this is the one anchor that must skip the compose body lock.
	assert.equal(inputs.skipComposeBodyLock, true);
	// Lightning 4-step at CFG 1 applies no guidance, which is why the camera
	// instruction needs the strong sampler to land at all.
	assert.equal(inputs.steps, 20);
	assert.equal(inputs.cfg, 4);
	assert.equal(inputs.negative, SHOT_CHANGE_NEGATIVE);
});

test("a still that came back recumbent is discarded, not handed to Wan", async () => {
	const { calls, deps } = harness({ after: ON_BED });
	const out = await buildShotChangeStill(deps);
	assert.equal(out?.name, undefined, "a failed edit must not become an end frame");
	assert.equal(out?.skip, "still-recumbent");
	assert.equal(calls.workflows.length, SHOT_CHANGE_DRAWS, "it is drawn again before giving up");
	assert.equal(calls.workflows[0].inputs.seed, undefined);
	assert.equal(typeof calls.workflows[1].inputs.seed, "number", "a redraw takes a new seed");
	assert.deepEqual(
		calls.written,
		[],
		"nothing is written when verification fails",
	);
});

test("a walking hop from a standing still never reaches Comfy", async () => {
	const { calls, deps } = harness();
	const out = await buildShotChangeStill({
		...deps,
		motionPrompt: DEFAULT_WALK_PROMPT,
		detectPosture: async () => STANDING,
	});
	assert.equal(out?.name, undefined);
	assert.equal(out?.skip, "already-upright");
	assert.equal(
		calls.workflows.length,
		0,
		"no still is generated for an ordinary walk",
	);
});

test("a stand-up still nothing can check is drawn and then dropped", async () => {
	// Job 8a0ecc0e: on a box with no posture reader klein drew her standing
	// without her jeans and slimmer, and the unchecked still became the end frame.
	const { calls, deps } = harness();
	const out = await buildShotChangeStill({
		...deps,
		detectPosture: async () => null,
	});
	assert.equal(out?.name, undefined);
	assert.equal(out?.skip, "unverified");
	assert.equal(calls.workflows.length, 1);
	assert.deepEqual(calls.written, [], "an unchecked still is never handed to Wan");
});

test("the standing still's prompt says she is dressed, in positive words", () => {
	const prompt = shotChangeAnchorPrompt("");
	assert.match(prompt, /Fully dressed in the outfit from the photo/);
	assert.match(prompt, /trousers, skirt or shorts covering the hips and legs/);
});

// --- the skeleton reader (pose-skeleton.mjs) ---------------------------------

type Posture = import("../workers/ai-image-video/src/pose-change.mjs").Posture;

type Point = [number, number, number];
/** The joints RTMPose-m read on the 3090 (clore-51a8035ff845, 2026-11-17), as [x, y, score]. */
function person(box: { width: number; height: number }, joints: Record<string, Point>) {
	return {
		box,
		keypoints: POSE_KEYPOINTS.map((name) => {
			const [x, y, score] = joints[name] ?? [0, 0, 0];
			return { name, x, y, score };
		}),
	};
}

// klein's standing still of job 8a0ecc0e (832x1248).
const SKELETON_STANDING = person(
	{ width: 420, height: 1138 },
	{
		nose: [418, 154, 0.99], leftEye: [441, 132, 0.95], rightEye: [395, 132, 0.95],
		leftShoulder: [533, 288, 0.92], rightShoulder: [293, 291, 0.94],
		leftHip: [494, 620, 0.8], rightHip: [345, 623, 0.81],
		leftKnee: [491, 857, 0.94], rightKnee: [360, 857, 0.97],
		leftAnkle: [497, 1106, 1.04], rightAnkle: [357, 1100, 1.06],
	},
);
// Alana seated on the couch (512x768): the model is unsure of everything below the shoulders.
const SKELETON_COUCH = person(
	{ width: 440, height: 668 },
	{
		nose: [264, 108, 0.94], leftShoulder: [311, 205, 0.65], rightShoulder: [123, 186, 0.74],
		leftHip: [324, 442, 0.32], rightHip: [168, 483, 0.36],
		leftKnee: [433, 487, 0.34], rightKnee: [392, 665, 0.24],
		leftAnkle: [431, 513, 0.15], rightAnkle: [409, 695, 0.18],
	},
);
// A woman seated on a street bench in a 1248x720 two-shot. The knees were read at y 706-709,
// the frame's edge; they are raised here so the fixture is a bend and not a crop.
const SKELETON_BENCH = person(
	{ width: 300, height: 450 },
	{
		nose: [767, 204, 0.95], leftShoulder: [932, 294, 0.75], rightShoulder: [735, 303, 0.75],
		leftHip: [911, 581, 0.59], rightHip: [748, 592, 0.62],
		leftKnee: [914, 656, 0.66], rightKnee: [755, 659, 0.63],
		leftAnkle: [936, 693, 0.34], rightAnkle: [741, 695, 0.28],
	},
);

test("a skeleton reads standing by the column of joints, and nothing else as standing", () => {
	const standing = classifySkeletonPosture(SKELETON_STANDING, 1248);
	assert.equal(standing?.posture, "upright");
	assert.equal(standing?.clear, true);
	assert.equal(standing?.legRatio, 1.45);
	// Joints the model is unsure of are no reading, never a standing one.
	assert.equal(classifySkeletonPosture(SKELETON_COUCH, 768)?.posture, "unknown");
	const bench = classifySkeletonPosture(SKELETON_BENCH, 720);
	assert.equal(bench?.posture, "supported");
	assert.equal(bench?.supportLabel, "seated");
	// The same knees at the bottom edge are a crop, not a bend.
	const cut = person(SKELETON_BENCH.box, Object.fromEntries(SKELETON_BENCH.keypoints.map((k) => [k.name, [k.x, /Knee/.test(k.name) ? 706 : k.y, k.score] as Point])));
	assert.equal(classifySkeletonPosture(cut, 720)?.posture, "unknown");
	// A torso across the frame is lying.
	const lying = person({ width: 900, height: 300 }, {
		leftShoulder: [200, 300, 0.9], rightShoulder: [210, 380, 0.9],
		leftHip: [520, 310, 0.9], rightHip: [520, 390, 0.9],
	});
	assert.equal(classifySkeletonPosture(lying, 720)?.supportLabel, "lying");
	assert.equal(classifySkeletonPosture(null), null);
});

test("a skeleton that reads standing needs no tall box to count as already upright", () => {
	const posture = classifySkeletonPosture(SKELETON_STANDING, 1248);
	assert.equal(needsShotChange({ motionPrompt: "She stands up", posture }), false);
	assert.equal(needsShotChange({ motionPrompt: "She stands up", posture: classifySkeletonPosture(SKELETON_COUCH, 768) }), true);
});

function paint(width: number, height: number, ground: Point, patches: Array<{ x: number; y: number; half: number; rgb: Point }>) {
	const data = new Uint8Array(width * height * 3);
	for (let i = 0; i < width * height; i++) data.set(ground, i * 3);
	for (const p of patches) {
		for (let y = Math.max(0, p.y - p.half); y < Math.min(height, p.y + p.half); y++) {
			for (let x = Math.max(0, p.x - p.half); x < Math.min(width, p.x + p.half); x++) data.set(p.rgb, (y * width + x) * 3);
		}
	}
	return { data, width, height };
}

test("upper legs the colour of the face are bare; jeans, a red dress and black trousers are not", () => {
	const skin: Point = [200, 150, 130];
	const face = { x: 418, y: 160, half: 60, rgb: skin };
	const thighs = (rgb: Point) => paint(832, 1248, [90, 110, 90], [face, { x: 420, y: 740, half: 130, rgb }]);
	assert.equal(legsLookBare(thighs([180, 135, 117]), SKELETON_STANDING)?.bare, true, "skin in shade");
	assert.equal(legsLookBare(thighs([40, 70, 120]), SKELETON_STANDING)?.bare, false, "jeans");
	assert.equal(legsLookBare(thighs([120, 0, 2]), SKELETON_STANDING)?.bare, false, "a red dress");
	assert.equal(legsLookBare(thighs([20, 15, 13]), SKELETON_STANDING)?.bare, false, "black trousers of a warm cast");
	// No face points, no verdict.
	assert.equal(legsLookBare(thighs(skin), SKELETON_COUCH), null);
});

test("a standing still with bare legs is refused unless the start photo had them too", () => {
	const standing: Posture = { posture: "upright", uprightRatio: 2.7, supportOverlap: 0, supportLabel: null };
	const ON_BED_READ = classifyPosture(ON_BED) as Posture;
	assert.deepEqual(acceptShotChangeStill(ON_BED_READ, { ...standing, bareLegs: true }, { poseChange: true }), {
		ok: false,
		unverified: false,
		undressed: true,
	});
	assert.equal(acceptShotChangeStill({ ...ON_BED_READ, bareLegs: true }, { ...standing, bareLegs: true }, { poseChange: true }).ok, true, "shorts in, shorts out");
	assert.equal(acceptShotChangeStill(ON_BED_READ, { ...standing, bareLegs: false }, { poseChange: true }).ok, true);
});

test("a bare standing still is redrawn, and the dressed redraw becomes the end frame", async () => {
	const { calls, deps } = harness();
	let draws = 0;
	const out = await buildShotChangeStill({
		...deps,
		detectPosture: async () => null,
		readSkeleton: async (bytes: Uint8Array) => {
			if (bytes[0] === START[0]) return { posture: "unknown", uprightRatio: 1.5, supportOverlap: 0, supportLabel: null };
			draws++;
			return { posture: "upright", clear: true, uprightRatio: 2.7, supportOverlap: 0, supportLabel: null, bareLegs: draws === 1 };
		},
	});
	assert.equal(calls.workflows.length, 2);
	assert.equal(out?.name, "shot-change-job-1.png");
	assert.equal(out?.unverified, false);

	const bare = harness();
	const dropped = await buildShotChangeStill({
		...bare.deps,
		detectPosture: async () => null,
		readSkeleton: async (bytes: Uint8Array) =>
			bytes[0] === START[0]
				? null
				: { posture: "upright", clear: true, uprightRatio: 2.7, supportOverlap: 0, supportLabel: null, bareLegs: true },
	});
	assert.equal(dropped?.skip, "still-undressed");
	assert.equal(bare.calls.workflows.length, SHOT_CHANGE_DRAWS);
	assert.deepEqual(bare.calls.written, []);
});

test("the pose model's input and output follow rtmlib", () => {
	// 512x768 into 640: ratio 0.8333, picture at the top-left, 114 beyond it, BGR.
	const frame = paint(512, 768, [10, 20, 30], []);
	const input = detectorInput(frame);
	assert.ok(Math.abs(input.ratio - 640 / 768) < 1e-9);
	const n = 640 * 640;
	assert.deepEqual([input.tensor[0], input.tensor[n], input.tensor[2 * n]], [30, 20, 10]);
	assert.equal(input.tensor[639], 114);
	// A box padded by 1.25 and widened to 3:4.
	const window = poseWindow({ x: 100, y: 100, width: 100, height: 400 });
	assert.deepEqual(window, { cx: 150, cy: 300, w: 375, h: 500 });
	// One point: bins 192 and 256 of 384 and 512 are the middle of the window.
	const x = new Float32Array(384);
	const y = new Float32Array(512);
	x[192] = 0.8;
	y[256] = 0.6;
	const [point] = decodeSimcc(x, y, 1, window);
	assert.deepEqual([point.x, point.y, Math.round(point.score * 100) / 100], [150, 300, 0.7]);
});

// --- shorts for jeans, and the choice between draws ---------------------------

test("leg coverage tells jeans from shorts from bare legs", () => {
	const skin: Point = [200, 150, 130];
	const face = { x: 418, y: 160, half: 60, rgb: skin };
	const denim: Point = [40, 70, 120];
	// Legs run from the hips (y 620) through the knees (857) to the ankles (1100).
	const bareLegs = () => paint(832, 1248, [90, 110, 90], [face, { x: 420, y: 880, half: 300, rgb: skin }]);
	// The garment is laid as rows from above the hips down to `clothedTo`.
	const dress = (clothedTo: number) => {
		const frame = bareLegs();
		for (let y = 560; y < clothedTo; y++) for (let x = 250; x < 600; x++) frame.data.set(denim, (y * 832 + x) * 3);
		return frame;
	};
	assert.equal(legCoverage(dress(1150), SKELETON_STANDING), 1, "jeans to the ankle");
	const shorts = legCoverage(dress(740), SKELETON_STANDING) ?? -1;
	assert.ok(shorts > 0.1 && shorts < 0.45, `shorts read ${shorts}`);
	assert.equal(legCoverage(dress(0), SKELETON_STANDING), 0, "bare legs");
	assert.equal(legCoverage(dress(1150), SKELETON_COUCH), null, "no leg joints, no reading");
});

test("of two standing stills the more clothed wins, then the wider", () => {
	const still = (legCover: number, build: number): Posture => ({ posture: "upright", uprightRatio: 2.7, supportOverlap: 0, supportLabel: null, legCover, build });
	assert.equal(shotChangeStillBeats(still(1, 1.2), still(0.28, 1.4)), true, "jeans beat shorts whatever the build");
	assert.equal(shotChangeStillBeats(still(0.28, 1.4), still(1, 1.2)), false);
	assert.equal(shotChangeStillBeats(still(0.95, 1.4), still(1, 1.26)), true, "both clothed: the wider");
	assert.equal(shotChangeStillBeats(still(0.3, 1.2), still(0.28, 1.3)), false, "both in shorts: the wider");
	assert.deepEqual(postureNote({ ...still(0.28, 1.26), source: "skeleton", bareLegs: false }), {
		posture: "upright",
		reader: "skeleton",
		bareLegs: false,
		legCover: 0.28,
		build: 1.26,
	});
	assert.equal(postureNote(null), null);
});

test("standing stills are drawn until one is clothed to the ankle, and the best is kept", async () => {
	// Job d45ef6b6: the first draw wore shorts where the photo has jeans.
	const { calls, deps } = harness();
	const reads = [
		{ legCover: 0.28, build: 1.26 },
		{ legCover: 0.3, build: 1.2 },
		{ legCover: 1, build: 1.3 },
	];
	let n = 0;
	const out = await buildShotChangeStill({
		...deps,
		runLockedWorkflow: async (job: { name: string; inputs: Record<string, unknown> }) => {
			calls.workflows.push(job);
			return { bytes: new Uint8Array([10 + calls.workflows.length]) };
		},
		detectPosture: async () => null,
		readSkeleton: async (bytes: Uint8Array) =>
			bytes[0] === START[0]
				? null
				: ({ posture: "upright", clear: true, uprightRatio: 2.7, supportOverlap: 0, supportLabel: null, bareLegs: false, ...reads[n++] } as Posture),
	});
	assert.equal(calls.workflows.length, 3);
	assert.equal(out?.draws, 3);
	assert.equal(out?.after?.legCover, 1);
	assert.deepEqual([...(out?.bytes ?? [])], [13], "the third draw's bytes are the end frame");
});

// --- a start with room to stand (buildRoomToStandStart) -----------------------

test("room to stand is read from how low the head sits", () => {
	assert.equal(hasRoomToStand({ noseY: 0.42 }), true, "job df00ba75's wide still");
	assert.equal(hasRoomToStand({ noseY: 0.18 }), false, "job 207e1a78: her head left the frame");
	assert.equal(hasRoomToStand({ noseY: null }), false);
	assert.equal(hasRoomToStand(null), false);
});

test("the wide start prompt keeps the pose and says nothing in the negative", () => {
	const prompt = roomToStandPrompt("");
	assert.match(prompt, /still seated exactly as in the photo/);
	assert.match(prompt, /same pose/);
	assert.match(prompt, /upper third/);
	// "Room to stand up" drew her standing three times on job 6690781d.
	assert.doesNotMatch(prompt, /\bstand/i);
	assert.match(roomToStandPrompt("", "lying"), /still lying exactly as in the photo/);
	assert.doesNotMatch(roomToStandPrompt("", "lying"), /feet on the floor/);
	assert.match(prompt, /same body size and weight/);
	assert.doesNotMatch(prompt, /\b(no|not|never|without|don't|do not)\b/i);
	assert.match(roomToStandPrompt("a very heavy woman"), /a very heavy woman/);
	assert.doesNotMatch(STAND_UP_MOTION, /\b(no|not|never|without|don't|do not)\b/i);
	// The added motion must not itself read as a walk.
	assert.equal(posePromptIntent(STAND_UP_MOTION).locomotion, false);
});

function roomHarness(framings: Array<{ noseY: number | null; posture: string } | null>) {
	const { calls, deps } = harness();
	let n = 0;
	return {
		calls,
		deps: {
			...deps,
			detectPosture: async () => null,
			readSkeleton: async () => ({ posture: "unknown", uprightRatio: 1.5, supportOverlap: 0, supportLabel: null }) as Posture,
			runLockedWorkflow: async (job: { name: string; inputs: Record<string, unknown> }) => {
				calls.workflows.push(job);
				return { bytes: new Uint8Array([20 + calls.workflows.length]) };
			},
			readFraming: async () => framings[n++] ?? null,
			// The wide shot drawn from the photo, unless a test hands in a way to set the photo into a picture.
			makeCanvas: null as null | ((bytes: Uint8Array, layout: { width: number }) => Promise<Uint8Array>),
			pastePhoto: null as null | ((wide: Uint8Array, photo: Uint8Array, place: { x: number; y: number; w: number; h: number }) => Promise<Uint8Array | null>),
		},
	};
}

test("a tight seated start gets a wide still with room, checked before it is used", async () => {
	// The start has no room, the first draw has none either, the second does.
	const { calls, deps } = roomHarness([
		{ noseY: 0.14, posture: "unknown" },
		{ noseY: 0.2, posture: "supported" },
		{ noseY: 0.42, posture: "supported" },
	]);
	const out = await buildRoomToStandStart(deps);
	assert.equal(out.name, "stand-room-job-1.png");
	assert.equal(out.draws, 2);
	assert.deepEqual(calls.written, ["stand-room-job-1.png"]);
	assert.equal(calls.workflows[0].name, "flux2_klein_edit");
	assert.equal(calls.workflows[0].inputs.prompt, roomToStandPrompt("a very heavy woman", "seated"));
	assert.equal(calls.workflows[0].inputs.negative, undefined);
	assert.equal(typeof calls.workflows[1].inputs.seed, "number");
});

test("a start that already has room is used as it is, and a wide still of her standing is refused", async () => {
	const roomy = roomHarness([{ noseY: 0.45, posture: "supported" }]);
	const kept = await buildRoomToStandStart(roomy.deps);
	assert.equal(kept.hasRoom, true);
	assert.equal(roomy.calls.workflows.length, 0);

	const stood = roomHarness([
		{ noseY: 0.1, posture: "unknown" },
		{ noseY: 0.4, posture: "upright" },
		{ noseY: 0.4, posture: "upright" },
		{ noseY: 0.4, posture: "upright" },
	]);
	const refused = await buildRoomToStandStart(stood.deps);
	assert.equal(refused.skip, "wide-no-room");
	assert.equal(stood.calls.workflows.length, SHOT_CHANGE_DRAWS);
	assert.deepEqual(stood.calls.written, []);
});

test("no wide still is drawn without the words, for someone standing, or with no reader", async () => {
	const walk = roomHarness([]);
	assert.equal((await buildRoomToStandStart({ ...walk.deps, motionPrompt: DEFAULT_WALK_PROMPT })).skip, "no-intent");
	const up = roomHarness([]);
	assert.equal(
		(
			await buildRoomToStandStart({
				...up.deps,
				readSkeleton: async () => ({ posture: "upright", clear: true, uprightRatio: 2.7, supportOverlap: 0, supportLabel: null }) as Posture,
			})
		).skip,
		"already-upright",
	);
	const blind = roomHarness([null]);
	assert.equal((await buildRoomToStandStart(blind.deps)).skip, "no-reader");
	assert.equal(walk.calls.workflows.length + up.calls.workflows.length + blind.calls.workflows.length, 0);
});

test("the scene job takes the wide start first and falls back to the standing still", () => {
	const jobs = readFileSync(join(process.cwd(), "workers/ai-image-video/src/comfy-jobs.mjs"), "utf8");
	const wide = jobs.indexOf("standRoom = await buildRoomToStandStart(");
	const still = jobs.indexOf("const shot = await buildShotChangeStill(");
	assert.ok(wide > 0 && still > wide);
	assert.match(jobs, /motionPrompt = `\$\{motionPrompt\} \$\{STAND_UP_MOTION\}`\.trim\(\);/);
	assert.match(jobs, /if \(args\.durationSec == null\) durationSec = WAN_MOTION_MAX_SEC;/);
});

// --- the room drawn around the photo, the opening pull-back, the end check ----

test("the photo is set small into a picture of its own shape, nose near 0.38 of the height", () => {
	const layout = standRoomLayout(512, 768, 0.09);
	assert.ok(layout);
	assert.equal(layout.width, 832);
	assert.equal(layout.height, 1248);
	assert.equal(layout.w, 350);
	assert.equal(layout.x, 241);
	// The legs keep a quarter of the picture under the photo.
	assert.ok(layout.y + layout.h <= 1248 * 0.76 + 1);
	assert.ok(layout.noseY >= 0.3 && layout.noseY <= 0.4, `nose at ${layout.noseY}`);
	assert.ok(Math.abs(layout.rect.w - 0.42) < 0.01);
	assert.equal(standRoomLayout(0, 768), null);
	const wide = standRoomLayout(1280, 720, 0.3);
	// A wide photo takes 0.6 of the width (at 0.42 klein hung it as a picture in an empty room), with floor left below it.
	assert.ok(wide && wide.width > wide.height);
	assert.ok(Math.abs(wide.rect.w - 0.6) < 0.01, `wide share ${wide.rect.w}`);
	assert.ok(wide.y > 0 && wide.y + wide.h <= wide.height * 0.76 + 1);
	const sixteenNine = standRoomLayout(1344, 768, 0.3);
	assert.deepEqual([sixteenNine?.x, sixteenNine?.y, sixteenNine?.w, sixteenNine?.h], [272, 130, 816, 466]);
});

test("the draw-around prompt says nothing in the negative and never says stand", () => {
	const prompt = roomAroundPhotoPrompt("seated");
	assert.match(prompt, /photo in the middle stays exactly as it is/);
	assert.match(prompt, /feet resting on the floor/);
	assert.doesNotMatch(prompt, /\bstand/i);
	assert.doesNotMatch(prompt, /\b(no|not|never|without|don't|do not)\b/i);
	assert.doesNotMatch(roomAroundPhotoPrompt("lying"), /resting on the floor/);
});

test("likeness to the photo ignores brightness and falls for another picture", () => {
	const a = new Uint8Array(32 * 48 * 3);
	for (let i = 0; i < a.length; i++) a[i] = (i * 37) % 200;
	const brighter = a.map((v) => Math.min(255, Math.round(v * 1.1 + 20)));
	const other = new Uint8Array(a.length);
	for (let i = 0; i < other.length; i++) other[i] = (i * 101 + 13) % 251;
	assert.equal(photoKeptScore(a, a), 1);
	assert.ok(photoKeptScore(a, brighter) > 0.99);
	assert.ok(photoKeptScore(a, other) < PHOTO_KEPT_MIN);
	assert.equal(photoKeptScore(a, new Uint8Array(a.length)), 0, "a flat picture is like nothing");
});

test("the pull-back opens on the photo's place and leaves the rest of the clip alone", () => {
	const rect = { x: 0.29, y: 0.34, w: 0.42, h: 0.42 };
	const filter = pullBackFilter(rect, { width: 544, height: 832, fps: 16 });
	assert.ok(filter);
	// 0.25 s held and 1.25 s moving at 16 frames a second.
	assert.match(filter, /trim=end_frame=24,/);
	assert.match(filter, /trim=start_frame=24,/);
	assert.match(filter, /scale=2176:3328/);
	assert.match(filter, /s=544x832:fps=16/);
	assert.match(filter, /concat=n=2:v=1:a=0\[v\]$/);
	assert.equal(pullBackFilter(rect, { width: 544, height: 832, fps: 16, frames: 20 }), null, "too short to open on");
	// With the photo as a second input it lies over its own place for the hold and is gone 3 frames later.
	const withPhoto = pullBackFilter(rect, { width: 544, height: 832, fps: 16, photo: true }) ?? "";
	assert.match(withPhoto, /\[1:v\]trim=end_frame=24,/);
	assert.match(withPhoto, /pad=2176:3328:631:1132:color=black@0/);
	assert.match(withPhoto, /fade=t=out:s=4:n=3:alpha=1\[photo\]/);
	assert.match(withPhoto, /\[opened\]\[tail\]concat=n=2:v=1:a=0\[v\]$/);
	assert.doesNotMatch(filter, /\[1:v\]/);
	assert.equal(pullBackFilter({ ...rect, w: 0.97 }, { width: 544, height: 832, fps: 16 }), null);
	assert.equal(pullBackFilter(rect, { width: Number.NaN, height: 832, fps: 16 }), null);
});

function aroundHarness(likeness: number[]) {
	const h = roomHarness([
		{ noseY: 0.09, posture: "unknown" },
		...likeness.map(() => ({ noseY: 0.38, posture: "supported" })),
	]);
	// A photo of four flat quarters, and two wide pictures: one with the photo in its place, one without.
	const photo = new Uint8Array(64 * 96 * 3);
	const shade = (x: number, y: number, w: number, hgt: number) => (x < w / 2 ? 40 : 200) + (y < hgt / 2 ? 0 : 50);
	for (let y = 0; y < 96; y++) for (let x = 0; x < 64; x++) photo.fill(shade(x, y, 64, 96), (y * 64 + x) * 3, (y * 64 + x) * 3 + 3);
	const rect = standRoomLayout(64, 96, 0.09)?.rect ?? { x: 0, y: 0, w: 1, h: 1 };
	const W = 200;
	const H = 300;
	// A drawn room around the photo: the photo's four quarters run on outward to the edges, with no border at its place.
	const withPhoto = new Uint8Array(W * H * 3);
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			const u = (x / W - rect.x) / rect.w;
			const v = (y / H - rect.y) / rect.h;
			withPhoto.fill(shade(u, v, 1, 1), (y * W + x) * 3, (y * W + x) * 3 + 3);
		}
	}
	const stranger = new Uint8Array(W * H * 3);
	for (let i = 0; i < stranger.length; i++) stranger[i] = (i * 101 + 13) % 251;
	let draw = 0;
	return {
		calls: h.calls,
		deps: {
			...h.deps,
			makeCanvas: async () => new Uint8Array([9]),
			// The photo decodes to itself; a draw decodes to the photo or to another picture by its score.
			decodeImage: async (bytes: Uint8Array) =>
				bytes === START
					? { data: photo, width: 64, height: 96 }
					: { data: likeness[draw++] >= PHOTO_KEPT_MIN ? withPhoto : stranger, width: W, height: H },
		},
	};
}

test("the room is drawn around the photo, and a draw that redrew the photo is refused", async () => {
	const { calls, deps } = aroundHarness([0, 1]);
	const out = await buildRoomToStandStart(deps);
	assert.equal(out.draws, 2);
	assert.equal(out.drawn, "around");
	assert.ok(out.rect && Math.abs(out.rect.w - 0.42) < 0.01);
	assert.deepEqual(calls.written, ["stand-canvas-job-1.png", "stand-room-job-1.png"]);
	assert.equal(calls.workflows[0].inputs.image1, "stand-canvas-job-1.png");
	assert.equal(calls.workflows[0].inputs.prompt, roomAroundPhotoPrompt("seated"));
});

test("the last draw is the wide shot drawn from the photo, with no place to open on", async () => {
	const { calls, deps } = aroundHarness([0, 0, 0]);
	const out = await buildRoomToStandStart(deps);
	assert.equal(out.draws, SHOT_CHANGE_DRAWS);
	assert.equal(out.drawn, "from");
	assert.equal(out.rect, undefined);
	assert.equal(calls.workflows[2].inputs.image1, "https://example.com/last-frame.jpg");
	assert.equal(calls.workflows[2].inputs.prompt, roomToStandPrompt("a very heavy woman", "seated"));
});

test("a stand-up that ends on the seat is drawn once more, and kept only when it ends standing", async () => {
	const first = { bytes: new Uint8Array([1]) };
	const second = { bytes: new Uint8Array([2]) };
	const run = (ends: Record<number, string | null>, extra: Record<string, unknown> = {}) => {
		let draws = 0;
		return redrawUnfinishedStandUp({
			first,
			draw: async () => {
				draws++;
				return second;
			},
			seed: 7,
			readEnd: async (bytes: Uint8Array | Buffer) => ends[bytes[0]] ?? null,
			...extra,
		}).then((out) => ({ ...out, draws }));
	};
	const stood = await run({ 1: "upright" });
	assert.equal(stood.take, first);
	assert.equal(stood.draws, 0);
	assert.deepEqual(stood.end, { posture: "upright", redrawn: false });

	const fixed = await run({ 1: "supported", 2: "upright" });
	assert.equal(fixed.take, second);
	assert.equal(fixed.end?.kept, "second");
	assert.equal(fixed.end?.posture, "upright");

	const stuck = await run({ 1: "supported", 2: "supported" });
	assert.equal(stuck.take, first);
	assert.equal(stuck.end?.kept, "first");

	assert.equal((await run({ 1: "unknown" })).draws, 0, "an unplaced last frame is left alone");
	assert.equal((await run({ 1: "supported" }, { pinned: true })).draws, 0, "a pinned seed is the caller's take");
	const blind = await run({ 1: null });
	assert.equal(blind.end, null);
	assert.equal(blind.draws, 0);
});

test("the scene job checks the end of a stand-up before it opens on the photo", () => {
	const jobs = readFileSync(join(process.cwd(), "workers/ai-image-video/src/comfy-jobs.mjs"), "utf8");
	const check = jobs.indexOf("const ended = await redrawUnfinishedStandUp(");
	const open = jobs.indexOf("await pullBackFromPhoto(take.bytes, standRoom.rect, fps, standRoom.photo)");
	assert.ok(check > 0 && open > check);
});

test("a seated draw around the photo is kept when the reader takes her for standing, and grey left around it is refused", async () => {
	// Job f74145fd: both draws around the photo read "upright" and were refused.
	const misread = aroundHarness([1]);
	let n = 0;
	const framings = [
		{ noseY: 0.09, posture: "unknown" },
		{ noseY: 0.37, posture: "upright" },
	];
	const out = await buildRoomToStandStart({ ...misread.deps, readFraming: async () => framings[n++] ?? null });
	assert.equal(out.draws, 1);
	assert.equal(out.drawn, "around");

	const rect = { x: 0.29, y: 0.34, w: 0.42, h: 0.42 };
	const grey = new Uint8Array(32 * 48 * 3).fill(128);
	assert.equal(greyLeftAround(grey, 32, 48, rect), true);
	const room = new Uint8Array(32 * 48 * 3);
	for (let i = 0; i < room.length; i++) room[i] = (i * 101 + 13) % 251;
	assert.equal(greyLeftAround(room, 32, 48, rect), false);
});

// --- a stand-up read across the whole clip (standUpTrack, readStandUpClip) ------

type TrackRow = number[] | null;
const TRACK_KEYS = ["nose", "leftShoulder", "rightShoulder", "leftHip", "rightHip", "leftWrist", "rightWrist"] as const;
/** The skeleton reader's own readings of four draft clips on clore-51a8035ff845, four frames a second. */
function realTrack(job: string) {
	const all = JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/stand-up-tracks.json"), "utf8")) as Record<string, TrackRow[]>;
	return all[job].map((row) => {
		if (!row) return null;
		const sample: Record<string, unknown> = { t: row[0] };
		TRACK_KEYS.forEach((key, i) => {
			sample[key] = { x: row[1 + i * 3], y: row[2 + i * 3], score: row[3 + i * 3] };
		});
		return sample as { t: number };
	});
}

test("a clip that stood is told from one that stayed on the seat by how far the head rose", () => {
	// ba6acb45: she only shifted on the couch in 2 seconds.
	const seated = standUpTrack(realTrack("ba6acb45"));
	assert.equal(seated?.stood, false);
	assert.ok((seated?.rise ?? 1) < 0.1, `rise ${seated?.rise}`);
	for (const job of ["b5a9dbdd", "e6868da8", "93b2fd9d"]) {
		const track = standUpTrack(realTrack(job));
		assert.equal(track?.stood, true, job);
		assert.ok((track?.rise ?? 0) >= 0.5, `${job} rise ${track?.rise}`);
	}
	assert.equal(standUpTrack([]), null);
	assert.equal(standUpTrack(realTrack("b5a9dbdd").slice(0, 3)), null, "three frames are too few");
});

test("the clip ends before her arms go out, and is left whole when they stay down or never come down", () => {
	// e6868da8: up at about 2.25 s, arms out from 2.5 s to the end. One settled sample is too
	// few to end on (job 876b715c was cut there and ended while she was still straightening).
	const spread = standUpTrack(realTrack("e6868da8"));
	assert.equal(spread?.armsOutSec, 2.5);
	assert.equal(spread?.cutSec, null);
	// The same clip with her arms held down half a second longer has a place to end.
	const held = realTrack("e6868da8").map((row, i) => {
		const r = row as unknown as Record<string, { x: number; y: number; score: number }> | null;
		if (!r || (i !== 10 && i !== 11)) return row;
		const still = realTrack("e6868da8")[9] as unknown as Record<string, { x: number; y: number; score: number }>;
		return { ...r, leftWrist: still.leftWrist, rightWrist: still.rightWrist } as unknown as { t: number };
	});
	const calm = standUpTrack(held);
	assert.equal(calm?.armsOutSec, 3);
	assert.equal(calm?.cutSec, 2.88);
	// b5a9dbdd: arms at her sides to the end.
	assert.equal(standUpTrack(realTrack("b5a9dbdd"))?.cutSec, null);
	// 93b2fd9d: one arm out from the moment she is up, so there is no frame to end on.
	const out = standUpTrack(realTrack("93b2fd9d"));
	assert.equal(out?.cutSec, null);
	assert.ok(out?.armsOutSec != null, "and the job knows to draw it again");
});

test("the clip reader samples four frames a second and gives up early with no reader", async () => {
	const track = realTrack("e6868da8");
	let frames = 0;
	const read = await readStandUpClip(new Uint8Array([1]), 5, {
		extractFrame: async (_bytes: Uint8Array, opts: { at: number }) => new Uint8Array([Math.round(opts.at * 4)]),
		readSample: async (frame: Uint8Array) => {
			frames++;
			return track[frame[0]] ?? null;
		},
	});
	assert.equal(frames, 19);
	assert.deepEqual(read, { posture: "upright", rise: 0.75, cutSec: null, armsOutSec: 2.5 });
	let blind = 0;
	const none = await readStandUpClip(new Uint8Array([1]), 5, {
		extractFrame: async () => new Uint8Array([0]),
		readSample: async () => {
			blind++;
			return null;
		},
	});
	assert.equal(none, null);
	assert.equal(blind, 4);
});

test("the redraw keeps the reading of the take it kept, and the job trims a silent clip there", async () => {
	const first = { bytes: new Uint8Array([1]) };
	const second = { bytes: new Uint8Array([2]) };
	const out = await redrawUnfinishedStandUp({
		first,
		draw: async () => second,
		seed: 7,
		readEnd: async (bytes: Uint8Array | Buffer) =>
			bytes[0] === 1 ? { posture: "supported", rise: 0.02, cutSec: null } : { posture: "upright", rise: 0.7, cutSec: 2.4, armsOutSec: 2.5 },
	});
	assert.equal(out.take, second);
	assert.equal(out.end?.rise, 0.7);
	assert.equal(out.end?.cutSec, 2.4);
	assert.equal(out.end?.first, "supported");
	const jobs = readFileSync(join(process.cwd(), "workers/ai-image-video/src/comfy-jobs.mjs"), "utf8");
	assert.match(jobs, /if \(cut > 0 && cut < durationSec - 0\.4 && !hasSpeech && args\.durationSec == null\) \{/);
	assert.ok(jobs.indexOf("await trimMp4(take.bytes, cut)") < jobs.indexOf("await pullBackFromPhoto(take.bytes, standRoom.rect, fps, standRoom.photo)"));
});

test("a tight seated clip whose hips the reader is unsure of still reads as not stood", () => {
	// ba6acb45 as the job's own frame extraction read it on the box: hips at 0.22 to 0.34.
	const rows = [0.14, 0.15, 0.15, 0.16, 0.17, 0.17, 0.17].map((noseY, i) => ({
		t: i * 0.25,
		nose: { x: 0.5, y: noseY, score: 0.88 },
		leftShoulder: { x: 0.6, y: 0.27, score: 0.6 },
		rightShoulder: { x: 0.24, y: 0.25, score: 0.7 },
		leftHip: { x: 0.6, y: 0.6, score: 0.25 },
		rightHip: { x: 0.4, y: 0.64, score: 0.3 },
		leftWrist: { x: 0.88, y: 0.51, score: 0.4 },
		rightWrist: { x: 0.2, y: 0.62, score: 0.66 },
	}));
	const track = standUpTrack(rows);
	assert.equal(track?.stood, false);
	assert.ok((track?.rise ?? 1) < 0.1);
});

test("the photo goes back over the middle of the wide still, colour-matched and feathered", async () => {
	const { calls, deps } = aroundHarness([1]);
	const places: Array<{ x: number; y: number; w: number; h: number }> = [];
	const back = new Uint8Array([77]);
	const out = await buildRoomToStandStart({
		...deps,
		pastePhoto: async (_wide: Uint8Array, photo: Uint8Array, place: { x: number; y: number; w: number; h: number }) => {
			assert.equal(photo, START, "the photo as it was given");
			places.push(place);
			return back;
		},
	});
	assert.equal(out.pasted, true);
	assert.equal(out.bytes, back, "the still Wan starts from carries the photo");
	assert.equal(out.photo, START);
	// The fake wide still is 200 by 300 and the photo takes 0.42 of its width.
	assert.equal(places.length, 1);
	assert.equal(places[0].w, 84);
	assert.deepEqual(calls.written, ["stand-canvas-job-1.png", "stand-room-job-1.png"]);

	const photoRgb = new Uint8Array([100, 50, 20, 140, 90, 60]);
	const middleRgb = new Uint8Array([120, 60, 30, 180, 120, 90]);
	const filter = photoPasteFilter({ x: 240, y: 400, w: 350, h: 526 }, photoRgb, middleRgb) ?? "";
	assert.match(filter, /^\[1:v\]scale=350:526:flags=lanczos,lutrgb=r='clip\(\(val-120\.00\)\*1\.250\+150\.00,0,255\)'/);
	// The edge blends over 0.22 of the photo's width.
	assert.match(filter, /\/77,0,1\)/);
	assert.match(filter, /overlay=240:400:format=auto$/);
	assert.equal(photoPasteFilter({ x: 0, y: 0, w: 8, h: 8 }, photoRgb, middleRgb), null);
	// A flat photo gives no gain to work from and keeps its colour.
	assert.match(photoPasteFilter({ x: 0, y: 0, w: 100, h: 100 }, new Uint8Array(6).fill(9), middleRgb) ?? "", /r='val':g='val':b='val'/);
});

test("arms that go out with nowhere to end before them get one more draw, and the calmer take is kept", async () => {
	const first = { bytes: new Uint8Array([1]) };
	const second = { bytes: new Uint8Array([2]) };
	const run = async (a: Record<string, unknown>, b: Record<string, unknown>) => {
		let draws = 0;
		const out = await redrawUnfinishedStandUp({
			first,
			draw: async () => {
				draws++;
				return second;
			},
			seed: 7,
			readEnd: async (bytes: Uint8Array | Buffer) => (bytes[0] === 1 ? a : b) as { posture: string },
		});
		return { ...out, draws };
	};
	const armsOut = { posture: "upright", rise: 0.6, cutSec: null, armsOutSec: 2.5 };
	const calm = { posture: "upright", rise: 0.6, cutSec: null, armsOutSec: null };
	const endable = { posture: "upright", rise: 0.6, cutSec: 2.9, armsOutSec: 3 };
	const better = await run(armsOut, calm);
	assert.equal(better.take, second);
	assert.equal(better.end?.first, "arms-out");
	assert.equal(better.end?.kept, "second");
	const same = await run(armsOut, armsOut);
	assert.equal(same.take, first);
	assert.equal(same.end?.second, "arms-out");
	const worse = await run(armsOut, { posture: "supported", rise: 0 });
	assert.equal(worse.take, first, "arms out still beats not standing");
	assert.equal((await run(endable, calm)).draws, 0, "a clip with a place to end is not drawn again");
	assert.equal((await run(calm, calm)).draws, 0);
});

test("sitting up is not a stand-up", () => {
	// Both routes a pose change opens end with her on her feet (job 30bad91d stood her up).
	assert.equal(posePromptIntent("She sits up on the couch.").poseChange, false);
	assert.equal(posePromptIntent("She is sitting up in bed.").poseChange, false);
	assert.equal(posePromptIntent("She stands up from the couch.").poseChange, true);
	assert.equal(posePromptIntent("She gets up off the bed.").poseChange, true);
});

test("a stand-up is drawn once more towards its last frame with her own face put back", async () => {
	assert.doesNotMatch(standUpEndFacePrompt(), /\b(no|not|never|without|don't)\b/i);
	assert.match(standUpEndFacePrompt(), /Picture 1 stays as it is/);
	assert.match(standUpEndFacePrompt(), /face, hair, clothes and build of the person in Picture 2/);

	const banded = (shift: number) => {
		const d = new Uint8Array(32 * 48 * 3);
		for (let y = 0; y < 48; y++) for (let x = 0; x < 32; x++) d.fill(((y + shift) % 48 < 24 ? 40 : 200) + (x < 16 ? 0 : 40), (y * 32 + x) * 3, (y * 32 + x) * 3 + 3);
		return { data: d, width: 32, height: 48 };
	};
	const FIRST = { bytes: new Uint8Array([1]) };
	const SECOND = { bytes: new Uint8Array([2]) };
	const run = async ({ edited = 0, second = "upright" }: { edited?: number; second?: string }) => {
		const written: string[] = [];
		const draws: Array<Record<string, unknown> | undefined> = [];
		let composed: Record<string, unknown> | null = null;
		const out = await restoreStandUpEnd({
			take: FIRST,
			photoBytes: new Uint8Array([9]),
			durationSec: 5,
			seed: 11,
			jobId: "job-1",
			draw: async (_seed: number, extra?: Record<string, unknown>) => {
				draws.push(extra);
				return SECOND;
			},
			runLockedWorkflow: async (job: { inputs: Record<string, unknown> }) => {
				composed = job.inputs;
				return { bytes: new Uint8Array([7]) };
			},
			writeComfyInput: async (name: string) => {
				written.push(name);
				return name;
			},
			extractFrame: async (_b: Uint8Array, opts: { at: string }) => {
				// By time, a point past the real end came back as the first frame (job fd2fdc07).
				assert.equal(opts.at, "end");
				return new Uint8Array([5]);
			},
			// The last frame, and klein's touched-up copy of it: the same picture, or one shifted out of place.
			decodeImage: async (bytes: Uint8Array) => (bytes[0] === 5 ? banded(0) : banded(edited)),
			readEnd: async () => ({ posture: second, rise: 0.6, cutSec: null, armsOutSec: null }),
		});
		return { out, written, draws, composed: composed as Record<string, unknown> | null };
	};
	const good = await run({});
	assert.equal(good.out.take, SECOND);
	assert.equal(good.out.end?.restored, true);
	assert.deepEqual(good.written, ["stand-last-job-1.jpg", "stand-who-job-1.png", "stand-end-job-1.png"]);
	assert.equal(good.composed?.image1, "stand-last-job-1.jpg");
	assert.equal(good.composed?.image2, "stand-who-job-1.png");
	assert.deepEqual(good.draws, [{ endImage: "stand-end-job-1.png" }]);
	// klein redrew the frame: Wan is not sent towards it.
	const redrawn = await run({ edited: 24 });
	assert.equal(redrawn.out.take, FIRST);
	assert.equal(redrawn.out.end?.skip, "end-still-redrawn");
	assert.equal(redrawn.draws.length, 0);
	// The second clip did not stand: the first stays.
	const seated = await run({ second: "supported" });
	assert.equal(seated.out.take, FIRST);
	assert.equal(seated.out.end?.restored, false);
	assert.equal(seated.out.end?.second, "supported");
});

test("sitting up gets Wan's full motion length", () => {
	assert.ok(SIT_UP_RE.test("She sits up on the couch."));
	assert.ok(SIT_UP_RE.test("sitting up in bed"));
	assert.equal(SIT_UP_RE.test("She sits upright at the table."), false);
	assert.equal(SIT_UP_RE.test("She sits on the couch."), false);
	const jobs = readFileSync(join(process.cwd(), "workers/ai-image-video/src/comfy-jobs.mjs"), "utf8");
	assert.match(jobs, /!standUpStart && !hasSpeech && args\.durationSec == null && SIT_UP_RE\.test\(motionPrompt\)/);
	assert.match(jobs, /ended\.end\?\.posture === "upright" && standRoom\?\.photo/);
});

test("a photo left as a hard-edged rectangle in a different room is told from a room drawn outward", () => {
	const width = 416;
	const height = 624;
	const rect = { x: 0.29, y: 0.3, w: 0.42, h: 0.42 };
	const paint = (inside: (x: number, y: number) => [number, number, number] | null) => {
		const data = new Uint8Array(width * height * 3);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				// A room that runs on: a slow change of light with some texture.
				const base = 120 + 40 * Math.sin(x / 60) + 30 * Math.cos(y / 45) + ((x * 7 + y * 13) % 9);
				const px = inside(x, y) ?? [base, base * 0.9, base * 0.8];
				data.set(px.map((v) => Math.max(0, Math.min(255, Math.round(v)))), (y * width + x) * 3);
			}
		}
		return { data, width, height };
	};
	const inRect = (x: number, y: number) =>
		x >= rect.x * width && x < (rect.x + rect.w) * width && y >= rect.y * height && y < (rect.y + rect.h) * height;
	// The same room continues through the photo's place.
	assert.equal(photoBorderSides(paint(() => null), rect), 0);
	// Job f37b0e59: a different, brighter picture inside a hard rectangle.
	assert.equal(photoBorderSides(paint((x, y) => (inRect(x, y) ? [230, 220, 200] : null)), rect), 4);
	// One straight edge that happens to fall on the line (a window frame) is not a border.
	assert.equal(
		photoBorderSides(paint((x, y) => (x >= (rect.x + rect.w) * width && inRect(x - 200, y) ? [240, 240, 240] : null)), rect) < 2,
		true,
	);
	const jobs = readFileSync(join(process.cwd(), "workers/ai-image-video/src/comfy-jobs.mjs"), "utf8");
	assert.match(jobs, /photoBorderSides\(wide, layout\.rect\) >= 2\) kept = 0/);
});
