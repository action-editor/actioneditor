/**
 * CPU vision index: FFmpeg stills → optional face crop+embed (YuNet + AuraFace),
 * always DINOv2 appearance, YOLOS-tiny COCO labels. No Comfy / no CUDA.
 */

import { onnxCardWanted, openOrtSession } from "./ort-session.mjs";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { probeVideoDuration } from "./ffmpeg-stills.mjs";
import { animalRegions, separatePersonBoxes } from "./reference-pick.mjs";
import { aurafacePath, cosine, faceStack, yunetPath } from "./similarity.mjs";
import { cropRgb, decodeImageBytes, extractVideoFrame, letterboxRgb, resizeRgb } from "./still-image.mjs";
import { retryFileOnce, sourceCache } from "./source-cache.mjs";
import { step, withStepTimer } from "./step-timer.mjs";
import { indexImageText, indexVideoText, textOcrReady } from "./text-ocr.mjs";
import { indexStrideSec } from "./vision-density.mjs";
import { optPath } from "./opt-path.mjs";

const DINO_PATH = "/opt/vision-index/dinov2-small.onnx";
const YOLOS_PATH = "/opt/vision-index/yolos-tiny.onnx";
const DINO = () => optPath(DINO_PATH);
const YOLOS = () => optPath(YOLOS_PATH);

/**
 * Xenova/yolos-tiny id2label (DETR COCO ids). Gaps are unused category ids.
 * The ONNX head adds one extra logit after these 91: "no object".
 */
const YOLOS_ID2LABEL = [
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

const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

export function dinoReady() {
	return existsSync(DINO());
}
export function yolosReady() {
	return existsSync(YOLOS());
}

/** Encoded image bytes or a still already in memory (still-image.mjs). */
function asFrame(image) {
	return image?.data ? image : decodeImageBytes(image);
}

function l2Normalize(arr) {
	let n = 0;
	for (const v of arr) n += v * v;
	const d = Math.sqrt(n);
	if (d < 1e-12) return arr;
	return arr.map((v) => v / d);
}

function nchwImagenet(rgb, w, h) {
	const n = w * h;
	const tensor = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) {
		tensor[i] = (rgb[i * 3] / 255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
		tensor[n + i] = (rgb[i * 3 + 1] / 255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
		tensor[2 * n + i] = (rgb[i * 3 + 2] / 255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
	}
	return tensor;
}

let recSession = null;
let detSession = null;
let dinoSession = null;
let yolosSession = null;

async function ort() {
	return import("onnxruntime-node");
}

/** What made this box's face vectors, sent with every chunk; null when it has no face models. */
export function boxFaceModel() {
	return faceStack();
}

async function faceEmbedCrop(crop) {
	if (!faceStack()) return null;
	const o = await ort();
	if (!recSession) {
		recSession = await step("session.load", () =>
			openOrtSession(aurafacePath(), { label: "index-face-rec", wantCard: onnxCardWanted() }),
		);
	}
	const rgb = await step("face.resize", () => resizeRgb(crop, 112, 112));
	const n = 112 * 112;
	const tensor = new Float32Array(3 * n);
	for (let i = 0; i < n; i++) {
		tensor[i] = (rgb[i * 3] - 127.5) / 127.5;
		tensor[n + i] = (rgb[i * 3 + 1] - 127.5) / 127.5;
		tensor[2 * n + i] = (rgb[i * 3 + 2] - 127.5) / 127.5;
	}
	const out = await step("face.infer", () =>
		recSession.run({
			[recSession.inputNames[0]]: new o.Tensor("float32", tensor, [1, 3, 112, 112]),
		}),
	);
	return l2Normalize(Array.from(out[recSession.outputNames[0]].data));
}

// ── YuNet (the current detector) ─────────────────────────────────────────
const YUNET_STRIDES = [8, 16, 32];
const YUNET_MIN_SCORE = 0.6;
const YUNET_NMS_IOU = 0.3;
const unit = (v) => Math.min(1, Math.max(0, v));

/**
 * YuNet heads, as OpenCV decodes them. One anchor a grid cell. A face's score
 * is sqrt(cls * obj); its centre is the cell plus an offset, and its size is
 * exp(value), all in strides. Kept identical to decodeYunet in
 * lib/source-vision/shared/decode.ts.
 */
export function decodeYunet(heads, { scale, frameW, frameH, threshold = YUNET_MIN_SCORE }) {
	const raw = [];
	for (let s = 0; s < YUNET_STRIDES.length; s++) {
		const head = heads[s];
		if (!head?.cls || !head?.obj || !head?.bbox) continue;
		const stride = YUNET_STRIDES[s];
		const cols = Math.floor(DETECT_SIZE / stride);
		for (let i = 0; i < head.cls.length; i++) {
			const score = Math.sqrt(unit(head.cls[i]) * unit(head.obj[i]));
			if (score < threshold) continue;
			const cx = ((i % cols) + head.bbox[i * 4]) * stride;
			const cy = (Math.floor(i / cols) + head.bbox[i * 4 + 1]) * stride;
			const w = Math.exp(head.bbox[i * 4 + 2]) * stride;
			const h = Math.exp(head.bbox[i * 4 + 3]) * stride;
			const x = Math.max(0, (cx - w / 2) / scale);
			const y = Math.max(0, (cy - h / 2) / scale);
			const width = Math.min(frameW, (cx + w / 2) / scale) - x;
			const height = Math.min(frameH, (cy + h / 2) / scale) - y;
			if (width <= 1 || height <= 1) continue;
			raw.push({ x, y, width, height, score });
		}
	}
	raw.sort((a, b) => b.score - a.score);
	const kept = [];
	for (const box of raw) {
		if (kept.some((k) => iou(k, box) > YUNET_NMS_IOU)) continue;
		kept.push(box);
		if (kept.length >= MAX_FACES) break;
	}
	return kept;
}

/** YuNet's square input, in pixels. */
const DETECT_SIZE = 640;
const MAX_FACES = 8;

function iou(a, b) {
	const x1 = Math.max(a.x, b.x);
	const y1 = Math.max(a.y, b.y);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
	const union = a.width * a.height + b.width * b.height - inter;
	return union > 0 ? inter / union : 0;
}

/** Aspect-preserving resize into the top-left of a black 640 square. */
/** Square crop around a face so the recognition model does not see a stretched face. */
export function squareFaceCrop(box, frameW, frameH) {
	const side = Math.floor(
		Math.min(frameW, frameH, Math.max(box.width, box.height) * 1.1),
	);
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	const x = Math.floor(Math.min(Math.max(0, cx - side / 2), frameW - side));
	const y = Math.floor(Math.min(Math.max(0, cy - side / 2), frameH - side));
	return { x, y, width: side, height: side };
}

/**
 * YuNet's heads in a run's output, by stride, and the first one missing (null
 * when none is). A model whose outputs were renamed gives none of them, which
 * decodes to no faces: a failed run, not a still without anyone in it.
 */
export function yunetHeads(out) {
	let missing = null;
	const heads = YUNET_STRIDES.map((stride) => {
		const head = {};
		for (const kind of ["cls", "obj", "bbox"]) {
			head[kind] = out?.[`${kind}_${stride}`]?.data;
			if (!head[kind]?.length && missing === null) missing = `${kind}_${stride}`;
		}
		return head;
	});
	return { heads, missing };
}

/** The first line of a failure, short enough for a job result. */
function failureLine(e) {
	const text = String(e?.message ?? e ?? "").trim().split("\n")[0].trim();
	return (text || "unknown error").slice(0, 200);
}

/**
 * One run of the face detector on a still: the face boxes in frame pixels,
 * and whether it ran. `ok` is false, with the first line of why, when it did
 * not: its model did not load, the run threw (a CUDA error on a shared card),
 * or the output lacks one of YuNet's heads (outputs renamed). The boxes are
 * then [], or what the heads it did give decode to, as before, and appearance
 * still runs. `ok` is null when nothing was asked of it: the box has no face
 * models. The step timer counts `faces.infer` whether or not the run threw,
 * so only this tells a detector that failed from one that found nobody.
 * `deps` stand in for the face models, the session and ORT's Tensor in a test.
 */
export async function detectFacesRun(image, frameW, frameH, deps = {}) {
	if (!(deps.ready ?? faceStack)()) return { boxes: [], ok: null };
	if (!frameW || !frameH) return { boxes: [], ok: false, error: "the still has no size" };
	try {
		const Tensor = deps.Tensor ?? (await ort()).Tensor;
		if (!deps.session && !detSession) {
			detSession = await step("session.load", () =>
				openOrtSession(yunetPath(), { label: "index-face-det", wantCard: onnxCardWanted() }),
			);
		}
		const session = deps.session ?? detSession;
		const frame = await asFrame(image);
		const scale = Math.min(DETECT_SIZE / frameW, DETECT_SIZE / frameH);
		const rgb = await step("faces.resize", () => letterboxRgb(frame, DETECT_SIZE, scale));
		const n = DETECT_SIZE * DETECT_SIZE;
		const tensor = new Float32Array(3 * n);
		// YuNet takes B, G, R in 0 to 255 as they are.
		for (let i = 0; i < n; i++) {
			tensor[i] = rgb[i * 3 + 2];
			tensor[n + i] = rgb[i * 3 + 1];
			tensor[2 * n + i] = rgb[i * 3];
		}
		const out = await step("faces.infer", () =>
			session.run({
				[session.inputNames[0]]: new Tensor("float32", tensor, [1, 3, DETECT_SIZE, DETECT_SIZE]),
			}),
		);
		const { heads, missing } = yunetHeads(out);
		const boxes = decodeYunet(heads, { scale, frameW, frameH });
		return missing ? { boxes, ok: false, error: `the face detector gave no ${missing}` } : { boxes, ok: true };
	} catch (e) {
		return { boxes: [], ok: false, error: failureLine(e) };
	}
}

/**
 * Face boxes in frame pixels. Missing / failed detect → [] (appearance
 * still runs).
 */
async function detectFaces(image, frameW, frameH) {
	return (await detectFacesRun(image, frameW, frameH)).boxes;
}

/**
 * What the face models did on one file, still by still and face by face:
 * stills the detector finished and stills it failed on, faces it found that
 * were embedded and faces that were not (a crop or recognizer run that threw,
 * or no recognizer on the box), and the first failure. It goes on the file's
 * entry in the result as `faceRun`, where the app reads it before it treats a
 * run that found no faces as one that looked at the whole file
 * (lib/source-vision/face-reindex.ts faceRunProof).
 */
export function makeFaceRunTally() {
	const counts = { stills: 0, stillsFailed: 0, faces: 0, facesFailed: 0 };
	let error = null;
	const failed = (e) => {
		if (error === null) error = failureLine(e);
	};
	return {
		/** One still through the detector: detectFacesRun's answer. */
		still(run) {
			if (run?.ok === true) counts.stills += 1;
			else if (run?.ok === false) {
				counts.stillsFailed += 1;
				failed(run.error);
			}
		},
		/** One face the detector found: embedded (no failure), or why not. */
		face(failure) {
			if (failure === undefined || failure === null) counts.faces += 1;
			else {
				counts.facesFailed += 1;
				failed(failure);
			}
		},
		summary: () => ({ ...counts, ...(error !== null ? { error } : {}) }),
	};
}

/**
 * The faces at the boxes the detector found on one still, with their vectors,
 * each counted on `tally`. One that cannot be embedded is left out, as before.
 * `embed` stands in for the recognizer in a test.
 */
export async function embedStillFaces(frame, boxes, tSec, tally, embed = faceEmbedCrop) {
	const faces = [];
	for (const box of boxes) {
		try {
			const crop = await step("face.crop", () =>
				cropRgb(frame, squareFaceCrop(box, frame.width, frame.height)),
			);
			const embedding = await embed(crop);
			if (!embedding) {
				tally?.face("the face recognizer is not on the box");
				continue;
			}
			faces.push({
				tSec,
				box: { x: box.x, y: box.y, width: box.width, height: box.height },
				embedding,
				frameWidth: frame.width,
				frameHeight: frame.height,
			});
			tally?.face(null);
		} catch (e) {
			/* skip one face */
			tally?.face(e);
		}
	}
	return faces;
}

async function dinoEmbed(frame) {
	if (!dinoReady()) return null;
	const o = await ort();
	if (!dinoSession) {
		dinoSession = await step("session.load", () =>
			openOrtSession(DINO(), { label: "index-dino", wantCard: onnxCardWanted() }),
		);
	}
	const rgb = await step("appearance.resize", () => resizeRgb(frame, 224, 224));
	const tensor = nchwImagenet(rgb, 224, 224);
	const out = await step("appearance.infer", () =>
		dinoSession.run({
			[dinoSession.inputNames[0]]: new o.Tensor("float32", tensor, [1, 3, 224, 224]),
		}),
	);
	const first = out[dinoSession.outputNames[0]];
	const data = Array.from(first.data ?? first);
	const dim = first.dims?.[first.dims.length - 1] ?? 384;
	// CLS token is the first 384 (or last-dim) values.
	return l2Normalize(data.slice(0, dim));
}

/**
 * YOLOS-tiny emits duplicate boxes and small false hits (hands as "cell phone")
 * between 0.5 and 0.85. Real people and vehicles score above 0.95.
 */
export const YOLOS_MIN_SCORE = 0.9;

/**
 * YOLOS logits are class scores, not probabilities. A sigmoid of a negative
 * logit stays under 0.5 even when softmax says "person". The last class, when
 * the head is wider than id2label, is "no object" and is not a COCO label.
 */
export function yolosObjectsFromLogits(
	logits,
	boxes,
	frameW,
	frameH,
	threshold = YOLOS_MIN_SCORE,
) {
	const data = logits?.data ?? logits;
	const dims = logits?.dims;
	const boxData = boxes?.data ?? boxes;
	if (!data || !dims || !boxData) return [];
	const numClasses = dims[dims.length - 1];
	const numQ = dims[dims.length - 2] ?? 1;
	if (!numClasses || !numQ) return [];
	const noObject = numClasses > YOLOS_ID2LABEL.length ? numClasses - 1 : -1;
	const hits = [];
	for (let i = 0; i < numQ; i++) {
		const offset = i * numClasses;
		let maxLogit = -Infinity;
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

async function yolosDetect(image, frameW, frameH) {
	if (!yolosReady()) return [];
	try {
		const o = await ort();
		if (!yolosSession) {
			yolosSession = await step("session.load", () =>
				openOrtSession(YOLOS(), { label: "index-yolos", wantCard: onnxCardWanted() }),
			);
		}
		const side = 512;
		const frame = await asFrame(image);
		const rgb = await step("objects.resize", () => resizeRgb(frame, side, side));
		const tensor = nchwImagenet(rgb, side, side);
		const out = await step("objects.infer", () =>
			yolosSession.run({
				[yolosSession.inputNames[0]]: new o.Tensor("float32", tensor, [1, 3, side, side]),
			}),
		);
		let logits = null;
		let boxes = null;
		for (const name of yolosSession.outputNames) {
			const t = out[name];
			const last = t.dims?.[t.dims.length - 1] ?? 0;
			if (last >= 80 && last <= 92 && !logits) logits = t;
			if (last === 4 && !boxes) boxes = t;
		}
		if (!logits || !boxes) return [];
		return yolosObjectsFromLogits(logits, boxes, frameW, frameH);
	} catch {
		return [];
	}
}

function largestPerson(objects) {
	let best = null;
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

function boxesOverlap(a, b) {
	return (
		a.x < b.x + b.width &&
		a.x + a.width > b.x &&
		a.y < b.y + b.height &&
		a.y + a.height > b.y
	);
}

function unionBox(a, b) {
	const x = Math.min(a.x, b.x);
	const y = Math.min(a.y, b.y);
	return {
		x,
		y,
		width: Math.max(a.x + a.width, b.x + b.width) - x,
		height: Math.max(a.y + a.height, b.y + b.height) - y,
	};
}

/**
 * One box per person. Null when the detector is not on this box.
 * An empty list means the photo has no person.
 */
export async function personKeepBoxes(imageBytes, frameW, frameH) {
	if (!yolosReady()) return null;
	const objects = await yolosDetect(imageBytes, frameW, frameH);
	return separatePersonBoxes(objects, frameW, frameH);
}

/** People and animals in one pass. Null when the object detector is not on this box. */
export async function stillSubjects(imageBytes, frameW, frameH) {
	if (!yolosReady()) return null;
	const objects = await yolosDetect(imageBytes, frameW, frameH);
	return {
		people: separatePersonBoxes(objects, frameW, frameH),
		animals: animalRegions(objects, frameW, frameH),
	};
}

function bodyFromFace(face, frameW, frameH) {
	const x = Math.max(0, face.x - face.width * 0.8);
	const y = Math.max(0, face.y - face.height * 0.4);
	const right = Math.min(frameW, face.x + face.width * 1.8);
	const bottom = Math.min(frameH, face.y + face.height * 7);
	return {
		x,
		y,
		width: Math.max(8, right - x),
		height: Math.max(8, bottom - y),
		frameW,
		frameH,
	};
}

/** One body box per face, when the object detector is missing. */
export async function facePersonBoxes(imageBytes, frameW, frameH) {
	const faces = await detectFaces(imageBytes, frameW, frameH);
	const kept = [];
	for (const face of faces) {
		const box = bodyFromFace(face, frameW, frameH);
		if (kept.some((other) => {
			const x1 = Math.max(other.x, box.x);
			const y1 = Math.max(other.y, box.y);
			const x2 = Math.min(other.x + other.width, box.x + box.width);
			const y2 = Math.min(other.y + other.height, box.y + box.height);
			const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
			const union = other.width * other.height + box.width * box.height - inter;
			return union > 0 && inter / union > 0.45;
		})) continue;
		kept.push(box);
	}
	return kept;
}

/** Person plus anything touching her. Null when no person box is found. */
export async function subjectKeepBox(imageBytes, frameW, frameH) {
	const objects = await yolosDetect(imageBytes, frameW, frameH);
	const person = largestPerson(objects);
	if (!person) return null;
	let box = { ...person };
	for (const hit of objects) {
		if (hit.label === "person") {
			box = unionBox(box, hit.box);
			continue;
		}
		if (boxesOverlap(box, hit.box)) box = unionBox(box, hit.box);
	}
	const padX = frameW * 0.04;
	const padY = frameH * 0.04;
	const x = Math.max(0, Math.floor(box.x - padX));
	const y = Math.max(0, Math.floor(box.y - padY));
	const right = Math.min(frameW, Math.ceil(box.x + box.width + padX));
	const bottom = Math.min(frameH, Math.ceil(box.y + box.height + padY));
	const width = right - x;
	const height = bottom - y;
	if (width < 8 || height < 8) return null;
	if (width * height > frameW * frameH * 0.92) return null;
	return { x, y, width, height };
}

function stillTimes(durationSec) {
	const dur = Math.max(0, Number(durationSec) || 0);
	if (dur <= 0) return [0];
	const stride = indexStrideSec(dur);
	const times = [];
	for (let i = 0; i * stride < dur; i++) {
		times.push(Number((i * stride).toFixed(2)));
	}
	if (times.length === 0) times.push(0);
	return times;
}

/**
 * Faces in one decoded still with their vectors, the way the index reads
 * them. [] when the box has no face models.
 */
export async function facesInFrame(frame) {
	const out = [];
	const boxes = await detectFaces(frame, frame.width, frame.height);
	for (const box of boxes) {
		try {
			const crop = cropRgb(frame, squareFaceCrop(box, frame.width, frame.height));
			const embedding = await faceEmbedCrop(crop);
			if (embedding) out.push({ box: { x: box.x, y: box.y, width: box.width, height: box.height }, embedding });
		} catch {
			/* skip one face */
		}
	}
	return out;
}

/** One still's faces, appearance and objects; what the face models did goes on `faceRun` (makeFaceRunTally). */
async function indexStill(frame, tSec, faceRun) {
	const frameWidth = frame.width;
	const frameHeight = frame.height;
	const objects = await yolosDetect(frame, frameWidth, frameHeight);
	const personBox = largestPerson(objects);
	const detected = await detectFacesRun(frame, frameWidth, frameHeight);
	faceRun?.still(detected);
	const faces = await embedStillFaces(frame, detected.boxes, tSec, faceRun);
	const appearBox = personBox ?? {
		x: 0,
		y: 0,
		width: frameWidth,
		height: frameHeight,
	};
	const appearFrame = personBox
		? await step("appearance.crop", () => cropRgb(frame, personBox))
		: frame;
	const appearanceEmb = await dinoEmbed(appearFrame);
	const appearance = appearanceEmb
		? [{ tSec, box: appearBox, embedding: appearanceEmb }]
		: [];
	return {
		faces,
		appearance,
		objects: objects.map((o) => ({
			tSec,
			label: o.label,
			score: o.score,
			box: o.box,
		})),
	};
}

/**
 * Person box plus any furniture boxes on one still, for posture classification.
 *
 * Deliberately reuses the YOLOS-tiny CPU session the index already runs rather
 * than asking the vision LLM: a worker box is Chrome XOR Comfy XOR llama-server,
 * so a Qwen-VL call mid-scene would evict Wan and cost more than the still it is
 * being asked about. Returns null when the weights are absent, which callers
 * must read as "cannot tell" rather than "not supported".
 */
export async function detectPersonSupport(bytes, supportLabels) {
	if (!yolosReady() || !bytes?.byteLength) return null;
	const labels =
		supportLabels instanceof Set
			? supportLabels
			: new Set(["bed", "couch", "chair", "bench"]);
	try {
		const frame = await decodeImageBytes(bytes);
		const frameWidth = frame.width;
		const frameHeight = frame.height;
		const objects = await yolosDetect(frame, frameWidth, frameHeight);
		const person = largestPerson(objects);
		if (!person) return null;
		return {
			frameWidth,
			frameHeight,
			person,
			supports: objects
				.filter((o) => labels.has(o.label))
				.map((o) => ({ label: o.label, score: o.score, box: o.box })),
		};
	} catch {
		return null;
	}
}

/**
 * A save goes up at 24 stills, or 20 s after the last save returned with a
 * still waiting, whichever comes first: a fast card writes a third as often
 * as it did at 8, and a slow box still saves every 20 s. The clock restarts
 * when a save returns, so a slow app is not sent extra saves. A killed job
 * keeps every saved chunk; the next holder redoes only the stills after the
 * last save the app confirmed (vision-dispatch.mjs).
 */
const CHUNK_STILLS = 24;
const CHUNK_MS = 20_000;
/** On-screen text lines in one saved chunk: one request has a body limit. */
const TEXT_CHUNK = 500;

const NO_COUNTS = Object.freeze({ faces: 0, appearance: 0, objects: 0, text: 0 });

function readCounts(raw) {
	const out = { ...NO_COUNTS };
	if (raw && typeof raw === "object") {
		for (const name of Object.keys(out)) {
			const n = raw[name];
			if (typeof n === "number" && Number.isFinite(n) && n >= 0) out[name] = n;
		}
	}
	return out;
}

/** Where a previous holder got to on this file (`args.resume`, lib/fleet/vision-replica.ts). */
export function indexResumeFor(resume, file) {
	const key = `${String(file?.provider ?? "").trim()}::${String(file?.fileId ?? "").trim()}`;
	const read = (map) => {
		const n = map && typeof map === "object" ? map[key] : null;
		return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
	};
	const stills = read(resume?.stills);
	const text = read(resume?.text);
	return { stills, text, active: stills !== null || text !== null, counts: readCounts(resume?.counts?.[key]) };
}

/** The still times after the last one saved. */
export function stillsLeft(times, savedUntil) {
	return savedUntil === null || savedUntil === undefined ? times : times.filter((t) => t > savedUntil);
}

/**
 * Sends a file's index rows up as it goes. Each chunk comes with how far the
 * saved rows reach, `{ stills, text }`, for the job row. A fresh run's first
 * chunk clears the file (`replace`). A resumed run instead clears only what
 * lies past its resume point (`replaceFromSec`, `replaceTextFromSec`), so a
 * chunk saved just before the last holder died is not stored twice.
 *
 * Stills go up CHUNK_STILLS at a time, or after CHUNK_MS with fewer;
 * `chunkStills`, `chunkMs` and `now` are there for tests.
 */
export function makeIndexSaver({
	file,
	onChunk,
	from,
	duration,
	chunkStills = CHUNK_STILLS,
	chunkMs = CHUNK_MS,
	now = Date.now,
}) {
	const buf = { faces: [], appearance: [], objects: [], text: [], stills: 0 };
	let replaced = from.active;
	let stillsUntil = from.stills;
	let textSec = from.text;
	let replaceFromSec = null;
	let replaceTextFromSec = null;
	let moved = false;
	// When the last save returned (or the file started), for the time rule.
	let savedAt = now();
	// Rows the file holds at the saved point: the last holder's plus this run's.
	const counts = { ...readCounts(from.counts) };
	const due = () => buf.stills >= chunkStills || (buf.stills > 0 && now() - savedAt >= chunkMs);
	const flush = async (force) => {
		if (typeof onChunk !== "function") return;
		if (!force && !due()) return;
		if (buf.stills === 0 && !buf.text.length && replaced && !moved && replaceFromSec === null && replaceTextFromSec === null) {
			return;
		}
		counts.faces += buf.faces.length;
		counts.appearance += buf.appearance.length;
		counts.objects += buf.objects.length;
		counts.text += buf.text.length;
		const chunk = {
			provider: file.provider,
			fileId: file.fileId,
			durationSec: duration(),
			replace: !replaced,
			...(faceStack() ? { faceModel: faceStack() } : {}),
			...(replaceFromSec !== null ? { replaceFromSec } : {}),
			...(replaceTextFromSec !== null ? { replaceTextFromSec } : {}),
			faces: buf.faces,
			appearance: buf.appearance,
			objects: buf.objects,
			text: buf.text,
		};
		buf.faces = [];
		buf.appearance = [];
		buf.objects = [];
		buf.text = [];
		buf.stills = 0;
		replaced = true;
		replaceFromSec = null;
		replaceTextFromSec = null;
		moved = false;
		await onChunk(chunk, { stills: stillsUntil, text: textSec, counts: { ...counts } });
		savedAt = now();
	};
	return {
		/** The first still this run will take, on a resumed run. */
		remaining(t) {
			if (from.active && typeof t === "number") replaceFromSec = t;
		},
		async take(still, t) {
			buf.faces.push(...still.faces);
			buf.appearance.push(...still.appearance);
			buf.objects.push(...still.objects);
			buf.stills += 1;
			stillsUntil = t;
			moved = true;
			await flush(false);
		},
		/** The read is about to start: a resumed run drops the text past its point. */
		startText() {
			if (from.active) replaceTextFromSec = from.text ?? 0;
		},
		async textBatch(spans, safeSec) {
			for (let i = 0; i < spans.length; i += TEXT_CHUNK) {
				buf.text.push(...spans.slice(i, i + TEXT_CHUNK));
				if (i + TEXT_CHUNK >= spans.length) break;
				await flush(true);
			}
			textSec = safeSec;
			moved = true;
			await flush(true);
		},
		finish: () => flush(true),
		counts: () => ({ ...counts }),
	};
}

/**
 * Progress goes out without holding up the next still. One patch at a time; a
 * newer message replaces one still waiting. `settled()` waits for the last, so
 * a job's done patch cannot be overtaken by its own progress.
 */
export function makeProgressSender(onProgress) {
	let inflight = null;
	let waiting = null;
	const send = (blob) => {
		if (typeof onProgress !== "function") return;
		if (inflight) {
			waiting = blob;
			return;
		}
		inflight = Promise.resolve()
			.then(() => onProgress(blob))
			.catch(() => {})
			.finally(() => {
				inflight = null;
				if (waiting) {
					const next = waiting;
					waiting = null;
					send(next);
				}
			});
	};
	return {
		send,
		settled: async () => {
			while (inflight) await inflight;
		},
	};
}

/** Pulse while a still or download is in flight so a quiet index is not swept. */
function keepAlive(onProgress, label) {
	if (typeof onProgress !== "function") return () => {};
	let tick = 0;
	const timer = setInterval(() => {
		tick += 1;
		void onProgress({
			progress: 8,
			message: `${label} · still working (${tick})`,
			value: tick,
			max: tick + 1,
		});
	}, 20_000);
	timer.unref?.();
	return () => clearInterval(timer);
}

async function indexOneFile(file, onProgress, onChunk, resume) {
	const url = String(file.url ?? "").trim();
	if (!url) return { provider: file.provider, fileId: file.fileId, error: "url required" };
	// One copy on the box's disk, resumed after a reset and shared with the
	// other passes (source-cache.mjs); every read below is local.
	const stopDownload = keepAlive(onProgress, "Downloading source");
	let src;
	try {
		src = await step("download", () => sourceCache().acquire(file));
	} finally {
		stopDownload();
	}
	try {
		return await indexLocalFile(file, src.path, url, onProgress, onChunk, resume);
	} finally {
		src.release();
	}
}

async function indexLocalFile(file, localPath, url, onProgress, onChunk, resume) {
	const isImage = /^image\//i.test(file.contentType ?? "") ||
		/\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(url);
	const faces = [];
	const appearance = [];
	const objects = [];
	const text = [];
	let durationSec = 0;
	const progress = makeProgressSender(onProgress);
	const from = isImage
		? { stills: null, text: null, active: false, counts: { ...NO_COUNTS } }
		: indexResumeFor(resume, file);
	const saver = makeIndexSaver({ file, onChunk, from, duration: () => durationSec });
	const faceRun = makeFaceRunTally();
	const take = async (still, t) => {
		faces.push(...still.faces);
		appearance.push(...still.appearance);
		objects.push(...still.objects);
		await step("save", () => saver.take(still, t));
	};
	if (isImage) {
		progress.send({ progress: 40, message: "Indexing image", value: 1, max: 1 });
		const frame = await step("still.extract", async () => decodeImageBytes(await readFile(localPath)));
		await take(await indexStill(frame, 0, faceRun), 0);
		if (textOcrReady()) {
			text.push(...(await indexImageText(frame.data, frame.width, frame.height)));
		}
	} else {
		durationSec = await step("video.probe", () => probeVideoDuration(localPath).catch(() => 0));
		const all = stillTimes(durationSec);
		const times = stillsLeft(all, from.stills);
		saver.remaining(times[0]);
		const videoPath = localPath;
		{
			let n = all.length - times.length;
			for (const t of times) {
				n += 1;
				const stopStill = keepAlive(
					onProgress,
					`Indexing still ${n} of ${all.length}`,
				);
				progress.send({
					progress: Math.min(95, 10 + Math.round((n / all.length) * 85)),
					message: `Indexing still ${n} of ${all.length}`,
					value: n,
					max: all.length,
				});
				const frame = await step("still.extract", () =>
					extractVideoFrame(videoPath, { ss: t, durationSec }),
				);
				const still = await indexStill(frame, t, faceRun);
				stopStill();
				await take(still, t);
			}
		}
		const stopText = keepAlive(onProgress, "Reading on-screen text");
		try {
			saver.startText();
			text.push(
				...(await indexVideoText(
					localPath,
					durationSec,
					onProgress,
					onChunk
						? {
								startSec: from.text ?? 0,
								onBatch: (spans, safeSec) => {
									text.push(...spans);
									return step("save", () => saver.textBatch(spans, safeSec));
								},
							}
						: {},
				)),
			);
		} finally {
			stopText();
		}
	}
	if (isImage) await step("save", () => saver.textBatch(text, 0));
	await step("save", () => saver.finish());
	await step("progress.wait", () => progress.settled());
	const ran = faceRun.summary();
	if (ran.stillsFailed || ran.facesFailed) {
		console.warn(
			`[vision-index] ${file.name || file.fileId}: the face detector failed on ${ran.stillsFailed} stills and ${ran.facesFailed} faces were not embedded (${ran.error})`,
		);
	}
	return {
		provider: file.provider,
		fileId: file.fileId,
		durationSec,
		...(faceStack() ? { faceModel: faceStack() } : {}),
		faces,
		appearance,
		objects,
		text,
		counts: saver.counts(),
		faceRun: ran,
	};
}

function chunkedFileSummary(file) {
	if (file.error) {
		return { provider: file.provider, fileId: file.fileId, error: file.error };
	}
	return {
		provider: file.provider,
		fileId: file.fileId,
		durationSec: file.durationSec,
		// What the file holds, a last holder's rows included (makeIndexSaver).
		faceCount: file.counts?.faces ?? file.faces?.length ?? 0,
		appearanceCount: file.counts?.appearance ?? file.appearance?.length ?? 0,
		objectCount: file.counts?.objects ?? file.objects?.length ?? 0,
		textCount: file.counts?.text ?? file.text?.length ?? 0,
		// This run's own count of what the face models did (makeFaceRunTally).
		...(file.faceRun ? { faceRun: file.faceRun } : {}),
		...(file.timing ? { timing: file.timing } : {}),
	};
}

/**
 * `onFileDone(summary)` runs after each file lands in full (vision-dispatch.mjs
 * records it on the job row so an adopting box can skip it). It is not
 * called for a file that failed.
 */
export async function runVisionIndex(args = {}, onProgress, onChunk, onFileDone) {
	const files = Array.isArray(args.files) ? args.files : [];
	if (!files.length) return { ok: false, error: "files required" };
	const out = [];
	let i = 0;
	let chunked = false;
	const saveChunk = async (chunk, reach) => {
		if (typeof onChunk !== "function") return;
		if ((await onChunk(chunk, reach)) === true) chunked = true;
	};
	for (const file of files) {
		i += 1;
		try {
			await onProgress?.({
				progress: 6,
				message: `Indexing file ${i} of ${files.length}`,
				value: i,
				max: files.length,
			});
			// One more try after a network error; the saver replaces what the
			// first try saved (makeIndexSaver), so nothing doubles.
			const { result, timing } = await retryFileOnce(file.name || file.fileId, () =>
				withStepTimer(() => indexOneFile(file, onProgress, onChunk ? saveChunk : null, args.resume)),
			);
			const indexed = { ...result, timing };
			out.push(chunked ? chunkedFileSummary(indexed) : indexed);
			if (chunked && typeof onFileDone === "function") {
				await onFileDone({ provider: file.provider, fileId: file.fileId });
			}
		} catch (e) {
			out.push({
				provider: file.provider,
				fileId: file.fileId,
				error: e?.message ?? String(e),
			});
		}
	}
	return {
		ok: true,
		chunked,
		files: out,
		facesReady: !!faceStack(),
		...(faceStack() ? { faceModel: faceStack() } : {}),
		dinoReady: dinoReady(),
		yolosReady: yolosReady(),
		textOcrReady: textOcrReady(),
	};
}

void cosine;
