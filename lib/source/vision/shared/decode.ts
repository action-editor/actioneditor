/**
 * Vision-index post-processing shared by the browser tier
 * (packages/actioneditor-editor/services/browser-vision-index) and, by parity test,
 * the box worker (workers/ai-image-video/src/vision-index.mjs). The box runs plain
 * Node and ships through the runtime pack, so it keeps its own copy; the
 * test in test/browser-vision-index.test.ts holds the two together on the
 * same synthetic tensors. Pure: no DOM, no ORT.
 */

import { INDEX_COARSEST_SEC, indexStrideSec } from "../density";
import type { VisionBox } from "../math";

/**
 * The box takes stills at indexStrideSec with no limit on the count; the
 * defaults here are that rule. A tab passes its own interval (Settings → AI
 * Models) and a cap scaled to it: 3,600 stills at 0.5 s (half an hour), 1,800
 * at 1 s, so a finer interval keeps a bound on total work, and the cap grows
 * on a long file so a still is never more than 2 s from the last.
 */
export const MAX_STILLS = 900;
export const STRIDE_SEC = 2;

/** The still cap for an interval: 900 at 2 s, 3,600 at 0.5 s, more when the file needs it for one every 2 s. */
export function stillCapFor(intervalSec: number, durationSec = 0): number {
	const interval = intervalSec > 0 ? intervalSec : STRIDE_SEC;
	const scaled = Math.max(1, Math.round((MAX_STILLS * STRIDE_SEC) / interval));
	const dur = Number(durationSec);
	return Math.max(scaled, Number.isFinite(dur) && dur > 0 ? Math.ceil(dur / INDEX_COARSEST_SEC) : 0);
}

export function stillTimes(durationSec: number, intervalSec?: number, cap?: number): number[] {
	const dur = Math.max(0, Number(durationSec) || 0);
	if (dur <= 0) return [0];
	const stride = stillStride(dur, intervalSec, cap);
	const times: number[] = [];
	for (let i = 0; i * stride < dur; i++) {
		times.push(Number((i * stride).toFixed(2)));
	}
	if (times.length === 0) times.push(0);
	return times;
}

/** The stride the stills were taken at, for text spans built from them. */
export function stillStride(durationSec: number, intervalSec?: number, cap?: number): number {
	const dur = Math.max(0, Number(durationSec) || 0);
	const interval = intervalSec && intervalSec > 0 ? intervalSec : indexStrideSec(dur);
	if (dur <= 0 || !cap) return interval;
	const max = Math.max(1, Math.floor(cap));
	const raw = Math.floor(dur / interval) + 1;
	return raw > max ? dur / max : interval;
}

export const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
export const IMAGENET_STD = [0.229, 0.224, 0.225] as const;

/**
 * Xenova/yolos-tiny id2label (DETR COCO ids). Gaps are unused category ids.
 * The ONNX head adds one extra logit after these 91: "no object".
 */
export const YOLOS_ID2LABEL: readonly string[] = [
	"N/A", "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train",
	"truck", "boat", "traffic light", "fire hydrant", "N/A", "stop sign",
	"parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow",
	"elephant", "bear", "zebra", "giraffe", "N/A", "backpack", "umbrella", "N/A",
	"N/A", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard",
	"sports ball", "kite", "baseball bat", "baseball glove", "skateboard",
	"surfboard", "tennis racket", "bottle", "N/A", "wine glass", "cup", "fork",
	"knife", "spoon", "bowl", "banana", "apple", "sandwich", "orange", "broccoli",
	"carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch",
	"potted plant", "bed", "N/A", "dining table", "N/A", "N/A", "toilet", "N/A",
	"tv", "laptop", "mouse", "remote", "keyboard", "cell phone", "microwave",
	"oven", "toaster", "sink", "refrigerator", "N/A", "book", "clock", "vase",
	"scissors", "teddy bear", "hair drier", "toothbrush",
];

/** YOLOS runs on a 512×512 stretch of the frame. */
export const YOLOS_SIDE = 512;

/**
 * YOLOS-tiny emits duplicate boxes and small false hits (hands as "cell phone")
 * between 0.5 and 0.85. Real people and vehicles score above 0.95.
 */
export const YOLOS_MIN_SCORE = 0.9;

export interface TensorLike {
	data: ArrayLike<number>;
	dims?: readonly number[];
}

export interface DetectedObject {
	label: string;
	score: number;
	box: VisionBox;
}

/**
 * YOLOS logits are class scores, not probabilities. A sigmoid of a negative
 * logit stays under 0.5 even when softmax says "person". The last class, when
 * the head is wider than id2label, is "no object" and is not a COCO label.
 */
export function yolosObjectsFromLogits(
	logits: TensorLike | null | undefined,
	boxes: TensorLike | ArrayLike<number> | null | undefined,
	frameW: number,
	frameH: number,
	threshold: number = YOLOS_MIN_SCORE,
): DetectedObject[] {
	const data = logits?.data;
	const dims = logits?.dims;
	const boxData =
		boxes && typeof boxes === "object" && "data" in boxes
			? (boxes as TensorLike).data
			: (boxes as ArrayLike<number> | null | undefined);
	if (!data || !dims || !boxData) return [];
	const numClasses = dims[dims.length - 1];
	const numQ = dims[dims.length - 2] ?? 1;
	if (!numClasses || !numQ) return [];
	const noObject = numClasses > YOLOS_ID2LABEL.length ? numClasses - 1 : -1;
	const hits: DetectedObject[] = [];
	for (let i = 0; i < numQ; i++) {
		const offset = i * numClasses;
		let maxLogit = Number.NEGATIVE_INFINITY;
		for (let c = 0; c < numClasses; c++) {
			const v = data[offset + c];
			if (v > maxLogit) maxLogit = v;
		}
		let sum = 0;
		const exps = new Float64Array(numClasses);
		for (let c = 0; c < numClasses; c++) {
			exps[c] = Math.exp(data[offset + c] - maxLogit);
			sum += exps[c];
		}
		let best = 0;
		let bestI = -1;
		for (let c = 0; c < numClasses; c++) {
			if (c === noObject) continue;
			const p = exps[c] / sum;
			if (p > best) {
				best = p;
				bestI = c;
			}
		}
		if (bestI < 0 || best < threshold) continue;
		const label = YOLOS_ID2LABEL[bestI];
		if (!label || label === "N/A") continue;
		const cx = boxData[i * 4];
		const cy = boxData[i * 4 + 1];
		const bw = boxData[i * 4 + 2];
		const bh = boxData[i * 4 + 3];
		hits.push({
			label,
			score: best,
			box: {
				x: Math.max(0, (cx - bw / 2) * frameW),
				y: Math.max(0, (cy - bh / 2) * frameH),
				width: Math.min(frameW, bw * frameW),
				height: Math.min(frameH, bh * frameH),
			},
		});
	}
	return hits;
}

/** The YOLOS outputs by shape: logits end in 80..92 classes, boxes in 4. */
export function pickYolosOutputs(outputs: Record<string, TensorLike>): { logits: TensorLike; boxes: TensorLike } | null {
	let logits: TensorLike | null = null;
	let boxes: TensorLike | null = null;
	for (const t of Object.values(outputs)) {
		const last = t.dims?.[t.dims.length - 1] ?? 0;
		if (last >= 80 && last <= 92 && !logits) logits = t;
		if (last === 4 && !boxes) boxes = t;
	}
	return logits && boxes ? { logits, boxes } : null;
}

export function largestPerson(objects: DetectedObject[]): VisionBox | null {
	let best: VisionBox | null = null;
	let area = 0;
	for (const o of objects) {
		if (o.label !== "person") continue;
		const a = o.box.width * o.box.height;
		if (a > area) {
			area = a;
			best = o.box;
		}
	}
	return best;
}

// ── YuNet (OpenCV Zoo face_detection_yunet_2023mar) ─────────────────────

export const FACE_DET_SIZE = 640;
export const YUNET_STRIDES = [8, 16, 32] as const;
export const YUNET_MIN_SCORE = 0.6;
const YUNET_NMS_IOU = 0.3;
const MAX_FACES = 8;

/** One stride's outputs: `cls_N`, `obj_N` (a value a cell) and `bbox_N` (four a cell). */
export interface YunetHead {
	cls: ArrayLike<number> | null | undefined;
	obj: ArrayLike<number> | null | undefined;
	bbox: ArrayLike<number> | null | undefined;
}

export interface ScoredBox extends VisionBox {
	score: number;
}

export function iou(a: VisionBox, b: VisionBox): number {
	const x1 = Math.max(a.x, b.x);
	const y1 = Math.max(a.y, b.y);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
	const union = a.width * a.height + b.width * b.height - inter;
	return union > 0 ? inter / union : 0;
}

const unit = (v: number) => Math.min(1, Math.max(0, v));

/**
 * YuNet heads, as OpenCV decodes them. One anchor a grid cell. A face's score
 * is sqrt(cls * obj); its centre is the cell plus an offset, and its size is
 * exp(value), all in strides. `scale` is the letterbox factor from frame
 * pixels to the 640 input.
 */
export function decodeYunet(
	heads: YunetHead[],
	opts: { scale: number; frameW: number; frameH: number; threshold?: number },
): ScoredBox[] {
	const threshold = opts.threshold ?? YUNET_MIN_SCORE;
	const raw: ScoredBox[] = [];
	for (let s = 0; s < YUNET_STRIDES.length; s++) {
		const head = heads[s];
		if (!head?.cls || !head?.obj || !head?.bbox) continue;
		const stride = YUNET_STRIDES[s];
		const cols = Math.floor(FACE_DET_SIZE / stride);
		for (let i = 0; i < head.cls.length; i++) {
			const score = Math.sqrt(unit(head.cls[i]) * unit(head.obj[i]));
			if (score < threshold) continue;
			const cx = ((i % cols) + head.bbox[i * 4]) * stride;
			const cy = (Math.floor(i / cols) + head.bbox[i * 4 + 1]) * stride;
			const w = Math.exp(head.bbox[i * 4 + 2]) * stride;
			const h = Math.exp(head.bbox[i * 4 + 3]) * stride;
			const x = Math.max(0, (cx - w / 2) / opts.scale);
			const y = Math.max(0, (cy - h / 2) / opts.scale);
			const width = Math.min(opts.frameW, (cx + w / 2) / opts.scale) - x;
			const height = Math.min(opts.frameH, (cy + h / 2) / opts.scale) - y;
			if (width <= 1 || height <= 1) continue;
			raw.push({ x, y, width, height, score });
		}
	}
	raw.sort((a, b) => b.score - a.score);
	const kept: ScoredBox[] = [];
	for (const box of raw) {
		if (kept.some((k) => iou(k, box) > YUNET_NMS_IOU)) continue;
		kept.push(box);
		if (kept.length >= MAX_FACES) break;
	}
	return kept;
}

/** The letterbox factor and placed size for a frame inside the 640 square. */
export function faceLetterbox(frameW: number, frameH: number): { scale: number; w: number; h: number } {
	const scale = Math.min(FACE_DET_SIZE / frameW, FACE_DET_SIZE / frameH);
	return {
		scale,
		w: Math.max(2, Math.round(frameW * scale)),
		h: Math.max(2, Math.round(frameH * scale)),
	};
}

/** Square crop around a face so the recognition model does not see a stretched face. */
export function squareFaceCrop(box: VisionBox, frameW: number, frameH: number): VisionBox {
	const side = Math.floor(Math.min(frameW, frameH, Math.max(box.width, box.height) * 1.1));
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	const x = Math.floor(Math.min(Math.max(0, cx - side / 2), frameW - side));
	const y = Math.floor(Math.min(Math.max(0, cy - side / 2), frameH - side));
	return { x, y, width: side, height: side };
}

/** AuraFace takes a 112×112 crop. */
export const FACE_SIDE = 112;
/** DINOv2-small takes 224×224. */
export const DINO_SIDE = 224;
export const DINO_DIM = 384;
