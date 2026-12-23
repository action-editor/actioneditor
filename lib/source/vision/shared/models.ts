/**
 * The browser vision-index models: where each file comes from, how big it
 * is, and which ledger family it is counted under. The same Xenova exports
 * the box bakes (workers/ai-image-video/scripts/bake-vision-weights.sh), YuNet and
 * AuraFace for faces (MIT and Apache 2.0), and the RapidOCR PP-OCR
 * exports pinned in workers/ai-image-video/src/text-ocr.mjs. Every host answers CORS
 * requests, so a cross-origin-isolated AI window can fetch them too.
 */

import type { ModelFamily } from "@/lib/browser-ai/types";

export type VisionModelKey = "yolos" | "dino" | "yunet" | "auraface" | "ocrDet" | "ocrRec" | "ocrRecEn" | "ocrKeys" | "ocrKeysEn";

export interface VisionModelFile {
	key: VisionModelKey;
	family: ModelFamily;
	url: string;
	/** Approximate bytes, for the ledger before the download reports its size. */
	bytes: number;
	kind: "onnx" | "text";
	/**
	 * Addresses the same bytes were fetched from before: a copy a browser kept
	 * under one is used, and filed under `url`, so nobody downloads or adds the
	 * file a second time.
	 */
	was?: readonly string[];
}

const HF = "https://huggingface.co";
/** YuNet, OpenCV Zoo (MIT). One revision, so a box and a tab find the same faces. */
const YUNET = `${HF}/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310`;
/** AuraFace v1 (Apache 2.0): only its recognition model. The repository's other files are InsightFace's and are not used. */
const AURAFACE = `${HF}/fal/AuraFace-v1/resolve/af6d057c9b0ec4071d4c49c80e3539258798b609`;
const RAPID = `${HF}/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173`;
/**
 * One revision each, as every other file here: a change upstream would make a
 * tab's and a box's vectors stop matching the ones already saved. The bytes
 * are the ones `main` served until 2026-12-22 (same size and SHA-256).
 */
const YOLOS = `${HF}/Xenova/yolos-tiny/resolve/4c9a10a995f309a4183e74e0f5e9963418e7462d`;
const DINO = `${HF}/Xenova/dinov2-small/resolve/c2bb04a51fab207c420665f1946016107bffc701`;
const PADDLE = "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/8cce9b6fd7ccb50226d0c38f94054d81c29b8184/ppocr/utils";

export const VISION_INDEX_FILES: readonly VisionModelFile[] = [
	{ key: "yolos", family: "detector", url: `${YOLOS}/onnx/model_quantized.onnx`, bytes: 9_661_148, kind: "onnx", was: [`${HF}/Xenova/yolos-tiny/resolve/main/onnx/model_quantized.onnx`] },
	{ key: "dino", family: "dino", url: `${DINO}/onnx/model_quantized.onnx`, bytes: 24_451_943, kind: "onnx", was: [`${HF}/Xenova/dinov2-small/resolve/main/onnx/model_quantized.onnx`] },
	{ key: "yunet", family: "face-embed", url: `${YUNET}/face_detection_yunet_2023mar.onnx`, bytes: 232_589, kind: "onnx" },
	{ key: "auraface", family: "face-embed", url: `${AURAFACE}/glintr100.onnx`, bytes: 260_694_151, kind: "onnx" },
	{ key: "ocrDet", family: "ocr", url: `${RAPID}/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx`, bytes: 4_745_517, kind: "onnx" },
	{ key: "ocrRec", family: "ocr", url: `${RAPID}/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx`, bytes: 10_857_958, kind: "onnx" },
	{ key: "ocrRecEn", family: "ocr", url: `${RAPID}/PP-OCRv3/en_PP-OCRv3_rec_infer.onnx`, bytes: 8_967_018, kind: "onnx" },
	{ key: "ocrKeys", family: "ocr", url: `${PADDLE}/ppocr_keys_v1.txt`, bytes: 26_249, kind: "text" },
	{ key: "ocrKeysEn", family: "ocr", url: `${PADDLE}/en_dict.txt`, bytes: 190, kind: "text" },
];

/** The families the browser index loads together (sentence windows use CLIP, loaded apart). */
export const VISION_INDEX_FAMILIES: readonly ModelFamily[] = ["detector", "dino", "face-embed", "ocr"];

export function visionModelsFor(family: ModelFamily): VisionModelFile[] {
	return VISION_INDEX_FILES.filter((f) => f.family === family);
}

export function visionIndexDownloadBytes(): number {
	return VISION_INDEX_FILES.reduce((n, f) => n + f.bytes, 0);
}

/** Frames are kept under this long side, as the box's text pass does (TEXT_MAX_SIDE). */
export const INDEX_MAX_SIDE = 1280;
/** How many stills to write before the next save. A killed job keeps these. */
export const CHUNK_STILLS = 8;

/**
 * The name saved with a face vector. Vectors of different models are never
 * compared, so a face is saved only under the model that made it, and only
 * when its box or tab names this one (faceModelOf). When the model changes,
 * a face re-index (lib/source/vision/face-reindex.ts) finds a file's faces
 * again.
 */
export const FACE_MODEL = "auraface_v1";

/**
 * What a box or tab says made its face vectors, when that is FACE_MODEL;
 * null when it names no face model, or another. Saved under today's name,
 * such faces would be compared with faces they cannot be compared with, so
 * an index saves none of them (lib/source/vision/persist.ts
 * visionChunkWrite) and a face re-index stops at them.
 */
export function faceModelOf(said: unknown): string | null {
	return said === FACE_MODEL ? FACE_MODEL : null;
}

/**
 * What a box or tab named as its face model, for a message: quoted as it was
 * sent (one line, at most 80 characters of it), or none when it named nothing.
 */
export function faceModelNamed(said: unknown): string {
	return typeof said === "string" && said ? JSON.stringify(said.slice(0, 80)) : "none";
}
