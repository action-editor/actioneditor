/**
 * The nudity check's model and policy: Marqo/nsfw-image-detection-384, a
 * ViT-Tiny that reads a whole frame as NSFW or SFW (Apache-2.0), run from
 * ICIJ's ONNX conversion of it (ICIJ/nsfw-image-detection-384-onnx, also
 * Apache-2.0). It replaced NudeNet 320n (AGPL-3.0), a region detector: there
 * are no body-part labels or boxes any more, only one score per frame, and the
 * policy is two thresholds on it. It finds no faces either: `hasFace` is filled
 * by the caller from the face detector (YuNet) where a face is required.
 *
 * Keep workers/ai-image-video/src/nudenet.mjs in lockstep — that file is what the boxes,
 * the vision image and the worker runtime pack actually run.
 *
 * Input (timm eval config of the Marqo model, checked against the ONNX file):
 * `pixel_values` float32 [1, 3, 384, 384], RGB, (v / 255 - 0.5) / 0.5.
 * Output: `logits` [1, 2] in the order [NSFW, SFW]; the score is softmax[0].
 * timm resizes the short side to 384 (bicubic) and centre-crops; a frame here
 * is read as two 384 crops, at both ends of its long side, and the higher score
 * wins, so nothing at the edge of a 16:9 frame falls outside the model's view.
 */

/** Where the weights come from: the model mirror keeps this layout, <repo>/resolve/<revision>/<path>. */
export const NSFW_MODEL = {
	repo: "ICIJ/nsfw-image-detection-384-onnx",
	revision: "4f63fac119fb24a9d98393e57549b1427530ca52",
	// UNVERIFIED: the file's name inside the Hugging Face repo was not reachable when this was written.
	hfPath: "marqo-nsfw-384.onnx",
	bytes: 22_450_955,
	sha256: "50256dde930a4ceeb8953246ba7345158e02cc0a201a173402ab3e6e3a76f40a",
} as const;

/** The model's square input side. */
export const NUDENET_SIDE = 384;
/** A frame longer than this (long side / short side) is squeezed to it before the two crops. */
export const NSFW_MAX_ASPECT = 2;
/** Index of NSFW in the model's logits ([NSFW, SFW]). */
export const NSFW_LOGIT_INDEX = 0;

/**
 * A frame fails (pass:false, kind "nudity") at or above this NSFW score.
 * UNCALIBRATED: chosen for the swap, not measured on labelled frames.
 */
export const DEFAULT_NUDENET_CONFIDENCE = 0.9;
/**
 * At or above this the frame is marked nsfw:true but passes (the old
 * lingerie / implied bucket); the strict level fails it. UNCALIBRATED. A flat
 * skin-coloured test frame scored ~0.54, so this must stay well above 0.5.
 */
export const NSFW_MARK_CONFIDENCE = 0.7;

/**
 * How hard the nudity check bites. `default` is the policy above, the
 * cloud's rule and the most permissive the cloud allows. `strict` also
 * discards everything the policy would keep as nsfw:true (a score between
 * NSFW_MARK_CONFIDENCE and the fail floor). `off` skips the check and
 * exists only for images made on the user's own device.
 */
export type NudenetLevel = "off" | "default" | "strict";
export const NUDENET_LEVELS: readonly NudenetLevel[] = ["off", "default", "strict"];
/** The levels an account may pick for cloud-made images: up to the cloud default. */
export const NUDENET_CLOUD_LEVELS: readonly Exclude<NudenetLevel, "off">[] = ["default", "strict"];

/** A stored level, or `default`; `off` only where the caller allows it (local images). */
export function normalizeNudenetLevel(raw: unknown, opts: { allowOff: boolean }): NudenetLevel {
	if (raw === "strict") return "strict";
	if (raw === "off" && opts.allowOff) return "off";
	return "default";
}

/** The size a frame is resized to before cropping: short side 384, long side at most NSFW_MAX_ASPECT times that. */
export function nsfwResizeSize(width: number, height: number): { width: number; height: number } {
	const s = NUDENET_SIDE;
	const max = s * NSFW_MAX_ASPECT;
	if (width >= height) return { width: Math.min(max, Math.max(s, Math.round((width * s) / height))), height: s };
	return { width: s, height: Math.min(max, Math.max(s, Math.round((height * s) / width))) };
}

/** Offsets of the 384 crops along the long side of a resized frame: one for a square, both ends otherwise. */
export function nsfwCropOffsets(width: number, height: number): number[] {
	const extra = Math.max(width, height) - NUDENET_SIDE;
	return extra > 0 ? [0, extra] : [0];
}

/**
 * One 384 crop of interleaved RGBA (or RGB) pixels of a resized frame
 * (width × height, one side 384) → the NCHW float tensor the model takes.
 */
export function nudenetInputTensor(
	pixels: ArrayLike<number>,
	width: number,
	height: number,
	channels: 3 | 4 = 4,
	offset = 0,
): Float32Array {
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

/** The model's [NSFW, SFW] logits → the NSFW probability (softmax). */
export function nsfwProbability(logits: ArrayLike<number>): number {
	const a = Number(logits[NSFW_LOGIT_INDEX]);
	const b = Number(logits[1 - NSFW_LOGIT_INDEX]);
	const m = Math.max(a, b);
	const ea = Math.exp(a - m);
	return ea / (ea + Math.exp(b - m));
}

export interface NudenetDetection {
	label: string;
	score: number;
}

export interface NudenetVerdict {
	pass: boolean;
	nsfw: boolean;
	kind: "nudity" | null;
	issues: string[];
	/** The frame's NSFW score, 0 to 1 (the highest of its crops). */
	score: number;
	/** `[{ label: "NSFW", score }]`: the frame-level score, in the shape the reports already read. */
	detections: NudenetDetection[];
	/** Always false from the model (it finds no faces); callers that need it fill it from the face detector. */
	hasFace: boolean;
}

/** A frame's NSFW score → the verdict. Strict fails what the default only marks nsfw. */
export function mapNsfwScore(
	score: number,
	opts: { strict?: boolean; confidence?: number; mark?: number } = {},
): NudenetVerdict {
	const fail = opts.confidence ?? DEFAULT_NUDENET_CONFIDENCE;
	const mark = Math.min(opts.mark ?? NSFW_MARK_CONFIDENCE, fail);
	const s = Number.isFinite(score) ? score : 0;
	const nsfw = s >= mark;
	const failed = s >= fail || (opts.strict === true && nsfw);
	const detections = [{ label: "NSFW", score: s }];
	return {
		pass: !failed,
		nsfw,
		kind: failed ? "nudity" : null,
		issues: failed ? [`NSFW (${s.toFixed(2)})`] : [],
		score: s,
		detections,
		hasFace: false,
	};
}
