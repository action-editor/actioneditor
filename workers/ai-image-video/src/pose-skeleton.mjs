/**
 * Body skeleton on one still: RTMPose-m (17 COCO points) on the person boxes
 * of YOLOX-m HumanArt. Both are OpenMMLab weights under Apache-2.0, the same
 * files rtmlib's `Body(mode="balanced")` downloads, run here on
 * onnxruntime-node so every image family reads posture the same way with no
 * Python beside it. CPU only (about 0.4 s a still); do not take the card.
 *
 * The posture reading it feeds is the one the stand-up end still is checked
 * with (pose-change.mjs). YOLOS reads a person box and the furniture under
 * it, which calls a tall seated crop upright and is not on a generation box
 * at all; a skeleton says where the hips, knees and ankles are.
 *
 * The pre- and post-processing follow rtmlib 0.0.16 (yolox.py, rtmpose.py):
 * the detector takes the picture letterboxed to 640 on a 114 ground, BGR,
 * unscaled; the pose model takes each box padded by 1.25 and widened to 3:4,
 * warped to 192x256, BGR, with the ImageNet mean and deviation in the order
 * rtmlib applies them.
 */

import { existsSync, statSync } from "node:fs";
import { decodeImageBytes, resizeRgb } from "./still-image.mjs";

export const POSE_DIR = "/opt/pose";
/** sha256 3dea6513…72f5f23, from yolox_m_8xb8-300e_humanart-c2c7a14a.zip. */
export const POSE_DET_FILE = "yolox-m-humanart.onnx";
/** sha256 5c0a4bf6…5683e3c, from rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504.zip. */
export const POSE_KPT_FILE = "rtmpose-m-body7.onnx";

export function poseDetPath() {
	return process.env.POSE_DET_ONNX || `${POSE_DIR}/${POSE_DET_FILE}`;
}

export function poseKptPath() {
	return process.env.POSE_KPT_ONNX || `${POSE_DIR}/${POSE_KPT_FILE}`;
}

function bigEnough(path, min) {
	try {
		return existsSync(path) && statSync(path).size >= min;
	} catch {
		return false;
	}
}

/** Both files are on disk at their real size (a saved error page is not a model). */
export function poseReady() {
	return bigEnough(poseDetPath(), 90_000_000) && bigEnough(poseKptPath(), 50_000_000);
}

export const POSE_KEYPOINTS = [
	"nose", "leftEye", "rightEye", "leftEar", "rightEar",
	"leftShoulder", "rightShoulder", "leftElbow", "rightElbow", "leftWrist", "rightWrist",
	"leftHip", "rightHip", "leftKnee", "rightKnee", "leftAnkle", "rightAnkle",
];

const DET_SIDE = 640;
const DET_SCORE = 0.3;
const KPT_W = 192;
const KPT_H = 256;
const KPT_MEAN = [123.675, 116.28, 103.53];
const KPT_STD = [58.395, 57.12, 57.375];
const BOX_PADDING = 1.25;
const SIMCC_SPLIT = 2;

let sessions = null;

async function loadSessions() {
	if (sessions) return sessions;
	const ort = await import("onnxruntime-node");
	const opts = { executionProviders: ["cpu"] };
	sessions = {
		ort,
		det: await ort.InferenceSession.create(poseDetPath(), opts),
		kpt: await ort.InferenceSession.create(poseKptPath(), opts),
	};
	return sessions;
}

/** For tests and for a box that has to give the memory back. */
export function releasePoseSessions() {
	sessions = null;
}

/** The detector's input: the picture scaled into the top-left of a 640 square of 114. */
export function detectorInput(frame) {
	const ratio = Math.min(DET_SIDE / frame.height, DET_SIDE / frame.width);
	const w = Math.max(1, Math.floor(frame.width * ratio));
	const h = Math.max(1, Math.floor(frame.height * ratio));
	const scaled = resizeRgb(frame, w, h);
	const n = DET_SIDE * DET_SIDE;
	const tensor = new Float32Array(3 * n).fill(114);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const s = (y * w + x) * 3;
			const d = y * DET_SIDE + x;
			tensor[d] = scaled[s + 2];
			tensor[n + d] = scaled[s + 1];
			tensor[2 * n + d] = scaled[s];
		}
	}
	return { tensor, ratio };
}

/** The pose model's view of one box: its centre and the 3:4 window around it. */
export function poseWindow(box) {
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	let w = box.width * BOX_PADDING;
	let h = box.height * BOX_PADDING;
	const aspect = KPT_W / KPT_H;
	if (w > h * aspect) h = w / aspect;
	else w = h * aspect;
	return { cx, cy, w, h };
}

/** That window sampled to 192x256 (bilinear, black outside the picture), normalised. */
export function poseInput(frame, window) {
	const { data, width, height } = frame;
	const n = KPT_W * KPT_H;
	const tensor = new Float32Array(3 * n);
	const sx = window.w / KPT_W;
	const sy = window.h / KPT_H;
	const left = window.cx - window.w / 2;
	const top = window.cy - window.h / 2;
	for (let oy = 0; oy < KPT_H; oy++) {
		const fy = top + oy * sy;
		const y0 = Math.floor(fy);
		const wy = fy - y0;
		for (let ox = 0; ox < KPT_W; ox++) {
			const fx = left + ox * sx;
			const x0 = Math.floor(fx);
			const wx = fx - x0;
			let r = 0;
			let g = 0;
			let b = 0;
			for (let dy = 0; dy < 2; dy++) {
				const yy = y0 + dy;
				if (yy < 0 || yy >= height) continue;
				const ky = dy ? wy : 1 - wy;
				for (let dx = 0; dx < 2; dx++) {
					const xx = x0 + dx;
					if (xx < 0 || xx >= width) continue;
					const k = ky * (dx ? wx : 1 - wx);
					const s = (yy * width + xx) * 3;
					r += data[s] * k;
					g += data[s + 1] * k;
					b += data[s + 2] * k;
				}
			}
			const d = oy * KPT_W + ox;
			tensor[d] = (b - KPT_MEAN[0]) / KPT_STD[0];
			tensor[n + d] = (g - KPT_MEAN[1]) / KPT_STD[1];
			tensor[2 * n + d] = (r - KPT_MEAN[2]) / KPT_STD[2];
		}
	}
	return tensor;
}

/** SimCC rows to points in the picture; the score is the mean of the two peaks, as rtmlib scores it. */
export function decodeSimcc(simccX, simccY, count, window) {
	const xBins = simccX.length / count;
	const yBins = simccY.length / count;
	const points = [];
	for (let k = 0; k < count; k++) {
		let bestX = 0;
		let maxX = -Infinity;
		for (let i = 0; i < xBins; i++) {
			const v = simccX[k * xBins + i];
			if (v > maxX) {
				maxX = v;
				bestX = i;
			}
		}
		let bestY = 0;
		let maxY = -Infinity;
		for (let i = 0; i < yBins; i++) {
			const v = simccY[k * yBins + i];
			if (v > maxY) {
				maxY = v;
				bestY = i;
			}
		}
		points.push({
			name: POSE_KEYPOINTS[k] ?? `point${k}`,
			x: (bestX / SIMCC_SPLIT / KPT_W) * window.w + window.cx - window.w / 2,
			y: (bestY / SIMCC_SPLIT / KPT_H) * window.h + window.cy - window.h / 2,
			score: 0.5 * (maxX + maxY),
		});
	}
	return points;
}

/**
 * Every person in the picture, largest first, with 17 points each.
 *
 * @param {Uint8Array | Buffer | { data: Uint8Array, width: number, height: number }} image
 * @returns {Promise<{ width: number, height: number, people: Array<{ box: { x: number, y: number, width: number, height: number }, score: number, keypoints: Array<{ name: string, x: number, y: number, score: number }> }> } | null>}
 */
export async function detectSkeletons(image) {
	if (!poseReady()) return null;
	const frame = image?.data ? image : await decodeImageBytes(image);
	const { ort, det, kpt } = await loadSessions();
	const input = detectorInput(frame);
	const found = await det.run({
		[det.inputNames[0]]: new ort.Tensor("float32", input.tensor, [1, 3, DET_SIDE, DET_SIDE]),
	});
	const dets = found.dets?.data ?? found[det.outputNames[0]].data;
	const boxes = [];
	for (let i = 0; i + 4 < dets.length; i += 5) {
		const score = dets[i + 4];
		if (!(score > DET_SCORE)) continue;
		const x1 = Math.max(0, dets[i] / input.ratio);
		const y1 = Math.max(0, dets[i + 1] / input.ratio);
		const x2 = Math.min(frame.width, dets[i + 2] / input.ratio);
		const y2 = Math.min(frame.height, dets[i + 3] / input.ratio);
		if (x2 - x1 < 4 || y2 - y1 < 4) continue;
		boxes.push({ box: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }, score });
	}
	boxes.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
	const people = [];
	for (const one of boxes.slice(0, 6)) {
		const window = poseWindow(one.box);
		const out = await kpt.run({
			[kpt.inputNames[0]]: new ort.Tensor("float32", poseInput(frame, window), [1, 3, KPT_H, KPT_W]),
		});
		const simccX = out.simcc_x ?? out[kpt.outputNames[0]];
		const simccY = out.simcc_y ?? out[kpt.outputNames[1]];
		people.push({
			...one,
			keypoints: decodeSimcc(simccX.data, simccY.data, simccX.dims[1], window),
		});
	}
	return { width: frame.width, height: frame.height, people };
}

/** A point counts when the model is at least this sure of it. */
export const POSE_POINT_MIN = 0.5;

function mid(person, a, b, min = POSE_POINT_MIN) {
	const seen = [a, b]
		.map((name) => person.keypoints.find((p) => p.name === name))
		.filter((p) => p && p.score >= min);
	if (!seen.length) return null;
	return {
		x: seen.reduce((sum, p) => sum + p.x, 0) / seen.length,
		y: seen.reduce((sum, p) => sum + p.y, 0) / seen.length,
	};
}

/**
 * Standing, sitting, lying or unreadable, from where the joints are.
 *
 * Standing is a column: shoulders over hips over knees over ankles, with a
 * thigh and a shin each at least 0.45 of the torso tall and the leg at least
 * 1.1 torsos from hip to ankle (the standing still of job 8a0ecc0e reads
 * 0.71, 0.74 and 1.45; a woman seated at a table 0.58 and a leg of 1.01, with
 * ankles the model is unsure of). A torso lying across the frame is lying; a
 * short thigh under an upright torso is sitting. Legs out of frame, or joints
 * the model is unsure of, are "unknown", which never passes for standing.
 *
 * The shape matches pose-change.mjs's Posture so the same gate reads either
 * reader; `clear` is what the box-shape reader says with its 2.0 aspect.
 *
 * @param {{ box: { width: number, height: number }, keypoints: Array<{ name: string, x: number, y: number, score: number }> } | null | undefined} person
 * @param {number} [frameHeight] the picture's height, to tell a cropped leg from a bent one
 * @returns {import("./pose-change.mjs").Posture | null}
 */
export function classifySkeletonPosture(person, frameHeight = 0) {
	if (!person?.keypoints?.length) return null;
	/** @type {(posture: import("./pose-change.mjs").Posture) => import("./pose-change.mjs").Posture} */
	const as = (posture) => posture;
	const uprightRatio = person.box?.width > 0 ? person.box.height / person.box.width : 0;
	const base = { uprightRatio, supportOverlap: 0, supportLabel: null, source: "skeleton" };
	const shoulders = mid(person, "leftShoulder", "rightShoulder");
	const hips = mid(person, "leftHip", "rightHip");
	const knees = mid(person, "leftKnee", "rightKnee");
	const ankles = mid(person, "leftAnkle", "rightAnkle");
	if (!shoulders || !hips) return as({ ...base, posture: "unknown" });
	const torsoX = Math.abs(hips.x - shoulders.x);
	const torsoY = hips.y - shoulders.y;
	if (torsoX > Math.abs(torsoY)) {
		return as({ ...base, posture: "supported", supportOverlap: 1, supportLabel: "lying" });
	}
	if (torsoY <= 0) return as({ ...base, posture: "unknown" });
	const torsoUpright = torsoX <= 0.6 * torsoY;
	if (knees && ankles && torsoUpright) {
		const thigh = (knees.y - hips.y) / torsoY;
		const shin = (ankles.y - knees.y) / torsoY;
		const leg = (ankles.y - hips.y) / torsoY;
		if (thigh >= 0.45 && shin >= 0.45 && leg >= 1.1) {
			return as({ ...base, posture: "upright", clear: true, legRatio: Math.round(leg * 100) / 100 });
		}
	}
	// A knee at the bottom edge is where the frame cuts the legs, not where they bend.
	const cut = frameHeight > 0 && knees && knees.y >= frameHeight * 0.95;
	if (knees && !cut && (knees.y - hips.y) / torsoY < 0.45) {
		return as({ ...base, posture: "supported", supportOverlap: 1, supportLabel: "seated" });
	}
	return as({ ...base, posture: "unknown" });
}

function patchMean(frame, cx, cy, half) {
	const { data, width, height } = frame;
	const x0 = Math.max(0, Math.round(cx - half));
	const x1 = Math.min(width - 1, Math.round(cx + half));
	const y0 = Math.max(0, Math.round(cy - half));
	const y1 = Math.min(height - 1, Math.round(cy + half));
	let r = 0;
	let g = 0;
	let b = 0;
	let n = 0;
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const s = (y * width + x) * 3;
			r += data[s];
			g += data[s + 1];
			b += data[s + 2];
			n++;
		}
	}
	if (!n) return null;
	return [r / n, g / n, b / n];
}

/** How far two colours are apart once brightness is taken out (0 is the same hue and saturation). */
export function chromaDistance(a, b) {
	const sa = a[0] + a[1] + a[2] || 1;
	const sb = b[0] + b[1] + b[2] || 1;
	return Math.hypot(a[0] / sa - b[0] / sb, a[1] / sa - b[1] / sb);
}

/** Under this the thighs are the colour of the face (jeans read 0.2–0.36, a red dress 0.5–0.67, bare skin 0.006–0.05). */
export const BARE_CHROMA_MAX = 0.06;
/** Skin on the legs is within this range of the face's brightness; black trousers are far darker. */
export const BARE_LUMA_RANGE = [0.4, 2];

function median(values) {
	const sorted = [...values].sort((x, y) => x - y);
	const n = sorted.length;
	return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/**
 * Are a person's upper legs bare?
 *
 * klein redrew the woman of job 8a0ecc0e standing without her jeans, and the
 * nudity check passed it (nothing explicit was drawn). Nine patches down the
 * upper thighs, a quarter to just over half way from hip to knee, where
 * trousers, a skirt or shorts sit, are compared with the cheeks beside the
 * nose: the same colour once brightness is taken out, at a like brightness,
 * is skin. The band starts below the hips because a belly can hang over a
 * waistband. Skin-coloured clothing reads as bare; that only costs a still.
 * Null when the points are not there.
 *
 * @returns {{ bare: boolean, distance: number } | null}
 */
export function legsLookBare(frame, person) {
	if (!frame?.data || !person?.keypoints?.length) return null;
	const at = (name) => {
		const p = person.keypoints.find((k) => k.name === name);
		return p && p.score >= POSE_POINT_MIN ? p : null;
	};
	const nose = at("nose");
	const leftEye = at("leftEye");
	const rightEye = at("rightEye");
	const leftHip = at("leftHip");
	const rightHip = at("rightHip");
	const knees = mid(person, "leftKnee", "rightKnee");
	if (!nose || !leftEye || !rightEye || !leftHip || !rightHip || !knees) return null;
	const eyeGap = Math.abs(leftEye.x - rightEye.x);
	const hipGap = Math.abs(leftHip.x - rightHip.x);
	const hipY = (leftHip.y + rightHip.y) / 2;
	if (eyeGap < 4 || hipGap < 8 || knees.y - hipY < 8) return null;
	const cheeks = [
		patchMean(frame, nose.x - eyeGap * 0.7, nose.y + eyeGap * 0.2, eyeGap * 0.2),
		patchMean(frame, nose.x + eyeGap * 0.7, nose.y + eyeGap * 0.2, eyeGap * 0.2),
	].filter(Boolean);
	if (!cheeks.length) return null;
	const skin = [0, 1, 2].map((c) => cheeks.reduce((sum, p) => sum + p[c], 0) / cheeks.length);
	const skinLuma = skin[0] + skin[1] + skin[2] || 1;
	const distances = [];
	const lumas = [];
	for (const down of [0.25, 0.4, 0.55]) {
		const y = hipY + (knees.y - hipY) * down;
		for (const x of [leftHip.x, (leftHip.x + rightHip.x) / 2, rightHip.x]) {
			const patch = patchMean(frame, x, y, hipGap * 0.12);
			if (!patch) continue;
			distances.push(chromaDistance(patch, skin));
			lumas.push((patch[0] + patch[1] + patch[2]) / skinLuma);
		}
	}
	if (distances.length < 5) return null;
	const distance = median(distances);
	const luma = median(lumas);
	return {
		bare: distance < BARE_CHROMA_MAX && luma >= BARE_LUMA_RANGE[0] && luma <= BARE_LUMA_RANGE[1],
		distance: Math.round(distance * 1000) / 1000,
	};
}

/**
 * How much of the legs is clothed, 0 to 1.
 *
 * klein drew the woman of job d45ef6b6 standing in denim shorts where the
 * photo has jeans; the upper thighs were clothed, so the bare-legs check
 * passed it. Sixteen patches down each leg, hip to knee to ankle, are compared
 * with the cheeks the same way: jeans to the ankle read near 1, shorts about
 * a third, bare legs 0. Null when the leg joints or the face are not there.
 *
 * @returns {number | null}
 */
export function legCoverage(frame, person) {
	if (!frame?.data || !person?.keypoints?.length) return null;
	const at = (name) => {
		const p = person.keypoints.find((k) => k.name === name);
		return p && p.score >= POSE_POINT_MIN ? p : null;
	};
	const nose = at("nose");
	const leftEye = at("leftEye");
	const rightEye = at("rightEye");
	if (!nose || !leftEye || !rightEye) return null;
	const eyeGap = Math.abs(leftEye.x - rightEye.x);
	if (eyeGap < 4) return null;
	const cheeks = [
		patchMean(frame, nose.x - eyeGap * 0.7, nose.y + eyeGap * 0.2, eyeGap * 0.2),
		patchMean(frame, nose.x + eyeGap * 0.7, nose.y + eyeGap * 0.2, eyeGap * 0.2),
	].filter(Boolean);
	if (!cheeks.length) return null;
	const skin = [0, 1, 2].map((c) => cheeks.reduce((sum, p) => sum + p[c], 0) / cheeks.length);
	const skinLuma = skin[0] + skin[1] + skin[2] || 1;
	let clothed = 0;
	let seen = 0;
	for (const side of ["left", "right"]) {
		const hip = at(`${side}Hip`);
		const knee = at(`${side}Knee`);
		const ankle = at(`${side}Ankle`);
		if (!hip || !knee || !ankle) continue;
		const half = Math.max(2, Math.hypot(knee.x - hip.x, knee.y - hip.y) * 0.05);
		// From a quarter down the thigh (below a belly) to nine tenths down the shin (above the foot).
		for (const [from, to, steps, start, end] of [
			[hip, knee, 8, 0.25, 0.95],
			[knee, ankle, 8, 0.1, 0.9],
		]) {
			for (let i = 0; i < steps; i++) {
				const t = start + ((end - start) * i) / (steps - 1);
				const patch = patchMean(frame, from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, half);
				if (!patch) continue;
				const luma = (patch[0] + patch[1] + patch[2]) / skinLuma;
				const bare =
					chromaDistance(patch, skin) < BARE_CHROMA_MAX && luma >= BARE_LUMA_RANGE[0] && luma <= BARE_LUMA_RANGE[1];
				seen++;
				if (!bare) clothed++;
			}
		}
	}
	if (seen < 16) return null;
	return Math.round((clothed / seen) * 100) / 100;
}

/**
 * How wide a standing person is for their height: the person box's width over
 * the shoulder-to-hip length. Only good for comparing stills in the same pose
 * (two draws of the standing end still); a seated box is wider for other reasons.
 *
 * @returns {number | null}
 */
export function buildWidth(person) {
	const shoulders = mid(person, "leftShoulder", "rightShoulder");
	const hips = mid(person, "leftHip", "rightHip");
	if (!shoulders || !hips || !(person?.box?.width > 0)) return null;
	const torso = hips.y - shoulders.y;
	if (torso < 8) return null;
	return Math.round((person.box.width / torso) * 100) / 100;
}

/**
 * The largest person's posture on one still, and whether their upper legs are
 * bare. Null when the models are not on this box or nobody is found.
 */
export async function readSkeletonPosture(bytes) {
	if (!poseReady() || !bytes?.byteLength) return null;
	const frame = await decodeImageBytes(bytes);
	const found = await detectSkeletons(frame);
	const person = found?.people?.[0];
	if (!person) return null;
	const posture = classifySkeletonPosture(person, frame.height);
	if (!posture) return null;
	const legs = legsLookBare(frame, person);
	const cover = legCoverage(frame, person);
	const build = posture.posture === "upright" ? buildWidth(person) : null;
	return {
		...posture,
		...(legs ? { bareLegs: legs.bare, legChroma: legs.distance } : {}),
		...(cover != null ? { legCover: cover } : {}),
		...(build != null ? { build } : {}),
	};
}

/** A seated person's nose at least this far down the picture leaves room to stand inside it. */
export const STAND_ROOM_NOSE_MIN = 0.3;

/**
 * Is there room above a seated or lying person for them to stand up inside
 * the frame? Wan animates the frame it is given and never reframes: from a
 * tight seated crop the head leaves the top (job 207e1a78), and from a wide
 * shot with a third of the picture above her she stands up in one move (job
 * df00ba75, nose at 0.42 of the height). The nose is used and not the person
 * box, which YOLOX draws to the picture's edges on a wide seated shot.
 *
 * @param {{ noseY?: number | null } | null | undefined} framing nose height as a fraction of the picture
 */
export function hasRoomToStand(framing) {
	return Number.isFinite(framing?.noseY) && framing.noseY >= STAND_ROOM_NOSE_MIN;
}

/**
 * Where the largest person sits in the picture, and their posture. Null when
 * the models are not on this box or nobody is found.
 */
export async function readSkeletonFraming(bytes) {
	if (!poseReady() || !bytes?.byteLength) return null;
	const frame = await decodeImageBytes(bytes);
	const found = await detectSkeletons(frame);
	const person = found?.people?.[0];
	if (!person) return null;
	const nose = person.keypoints.find((k) => k.name === "nose");
	const round = (v) => Math.round(v * 100) / 100;
	return {
		noseY: nose && nose.score >= POSE_POINT_MIN ? round(nose.y / frame.height) : null,
		top: round(person.box.y / frame.height),
		height: round(person.box.height / frame.height),
		posture: classifySkeletonPosture(person, frame.height)?.posture ?? "unknown",
	};
}

/**
 * One frame of a clip as standUpTrack (pose-change.mjs) reads it: where the
 * nose, shoulders, hips and wrists of the largest person are, as shares of
 * the frame. Null when the models are not on this box or nobody is found.
 */
export async function readSkeletonSample(bytes) {
	if (!poseReady() || !bytes?.byteLength) return null;
	const frame = await decodeImageBytes(bytes);
	const found = await detectSkeletons(frame);
	const person = found?.people?.[0];
	if (!person) return null;
	const at = (name) => {
		const k = person.keypoints.find((q) => q.name === name);
		return k ? { x: k.x / frame.width, y: k.y / frame.height, score: k.score } : null;
	};
	const names = ["nose", "leftShoulder", "rightShoulder", "leftHip", "rightHip", "leftWrist", "rightWrist"];
	const out = {};
	for (const name of names) out[name] = at(name);
	return out;
}
