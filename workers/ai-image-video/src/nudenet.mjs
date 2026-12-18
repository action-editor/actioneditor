/**
 * The nudity check on CPU: Marqo/nsfw-image-detection-384 (Apache-2.0), from
 * ICIJ's ONNX conversion of it (ICIJ/nsfw-image-detection-384-onnx, Apache-2.0),
 * unmodified. A whole-frame NSFW / SFW classifier: one score per still, no
 * body-part labels, no boxes, no faces. Do not use CUDA.
 * Preprocessing and policy match lib/nudenet-policy.ts (keep in lockstep).
 * This file is what Clore images COPY and the worker runtime pack ships.
 * The `nudenet` names (file, functions, feature flag) are kept so callers and
 * stored settings did not change with the model.
 */

import { existsSync, statSync } from "node:fs";
import { decodeImageBytes, resizeRgb } from "./still-image.mjs";

/** Mirrors NSFW_MODEL in lib/nudenet-policy.ts. */
export const NSFW_MODEL = Object.freeze({
	repo: "ICIJ/nsfw-image-detection-384-onnx",
	revision: "4f63fac119fb24a9d98393e57549b1427530ca52",
	// UNVERIFIED: the file's name inside the Hugging Face repo was not reachable when this was written.
	hfPath: "marqo-nsfw-384.onnx",
	bytes: 22_450_955,
	sha256: "50256dde930a4ceeb8953246ba7345158e02cc0a201a173402ab3e6e3a76f40a",
});

export const NUDENET_SIDE = 384;
export const NSFW_MAX_ASPECT = 2;
export const NSFW_LOGIT_INDEX = 0;
/** Fail floor. UNCALIBRATED, as in lib/nudenet-policy.ts. */
export const DEFAULT_NUDENET_CONFIDENCE = 0.9;
/** nsfw:true from here; strict fails it. UNCALIBRATED. */
export const NSFW_MARK_CONFIDENCE = 0.7;

export const NSFW_MODEL_PATH = "/opt/nsfw/marqo-nsfw-384.onnx";

export function nudenetModelPath() {
	return process.env.NUDENET_ONNX || NSFW_MODEL_PATH;
}

export function nudenetReady() {
	const path = nudenetModelPath();
	try {
		// A mirror that answers with an HTML page leaves a small file; that is not a model.
		return existsSync(path) && statSync(path).size >= 20_000_000;
	} catch {
		return false;
	}
}

export function nsfwResizeSize(width, height) {
	const s = NUDENET_SIDE;
	const max = s * NSFW_MAX_ASPECT;
	if (width >= height) return { width: Math.min(max, Math.max(s, Math.round((width * s) / height))), height: s };
	return { width: s, height: Math.min(max, Math.max(s, Math.round((height * s) / width))) };
}

export function nsfwCropOffsets(width, height) {
	const extra = Math.max(width, height) - NUDENET_SIDE;
	return extra > 0 ? [0, extra] : [0];
}

export function nudenetInputTensor(pixels, width, height, channels = 3, offset = 0) {
	const s = NUDENET_SIDE;
	const n = s * s;
	const out = new Float32Array(3 * n);
	const ox = width > height ? offset : 0;
	const oy = width > height ? 0 : offset;
	for (let y = 0; y < s; y++) {
		for (let x = 0; x < s; x++) {
			const base = ((y + oy) * width + (x + ox)) * channels;
			const i = y * s + x;
			out[i] = pixels[base] / 127.5 - 1;
			out[n + i] = pixels[base + 1] / 127.5 - 1;
			out[2 * n + i] = pixels[base + 2] / 127.5 - 1;
		}
	}
	return out;
}

export function nsfwProbability(logits) {
	const a = Number(logits[NSFW_LOGIT_INDEX]);
	const b = Number(logits[1 - NSFW_LOGIT_INDEX]);
	const m = Math.max(a, b);
	const ea = Math.exp(a - m);
	return ea / (ea + Math.exp(b - m));
}

export function mapNsfwScore(score, opts = {}) {
	const fail = opts.confidence ?? DEFAULT_NUDENET_CONFIDENCE;
	const mark = Math.min(opts.mark ?? NSFW_MARK_CONFIDENCE, fail);
	const s = Number.isFinite(score) ? score : 0;
	const nsfw = s >= mark;
	const failed = s >= fail || (opts.strict === true && nsfw);
	return {
		pass: !failed,
		nsfw,
		kind: failed ? "nudity" : null,
		issues: failed ? [`NSFW (${s.toFixed(2)})`] : [],
		score: s,
		detections: [{ label: "NSFW", score: s }],
		hasFace: false,
	};
}

let sessionPromise = null;

async function getSession() {
	if (sessionPromise) return sessionPromise;
	sessionPromise = (async () => {
		const ort = await import("onnxruntime-node");
		return await ort.InferenceSession.create(nudenetModelPath(), {
			executionProviders: ["cpu"],
		});
	})().catch((e) => {
		sessionPromise = null;
		throw e;
	});
	return sessionPromise;
}

/** The NSFW score of one decoded RGB still ({ data, width, height }): the highest of its crops. */
export async function nsfwScoreRgb(frame) {
	const size = nsfwResizeSize(frame.width, frame.height);
	const rgb = resizeRgb(frame, size.width, size.height);
	const session = await getSession();
	const ort = await import("onnxruntime-node");
	let best = 0;
	for (const offset of nsfwCropOffsets(size.width, size.height)) {
		const tensor = nudenetInputTensor(rgb, size.width, size.height, 3, offset);
		const out = await session.run({
			[session.inputNames[0]]: new ort.Tensor("float32", tensor, [1, 3, NUDENET_SIDE, NUDENET_SIDE]),
		});
		const logits = out[session.outputNames[0]];
		best = Math.max(best, nsfwProbability(logits.data ?? logits));
	}
	return best;
}

/** One encoded still (JPEG, PNG, WebP) → the verdict. `confidence` is the fail floor. */
export async function detectNudenetJpeg(jpegBytes, confidence = DEFAULT_NUDENET_CONFIDENCE, opts = {}) {
	if (!nudenetReady()) {
		return {
			pass: true,
			nsfw: false,
			kind: null,
			issues: [],
			score: 0,
			detections: [],
			hasFace: false,
			skipped: "nudenet-missing",
		};
	}
	const frame = await decodeImageBytes(jpegBytes);
	const score = await nsfwScoreRgb(frame);
	return mapNsfwScore(score, { ...opts, confidence });
}
