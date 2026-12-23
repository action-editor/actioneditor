/**
 * Vision-index worker: the box's CPU ONNX tier (workers/ai-image-video/src/vision-index.mjs,
 * text-ocr.mjs) in ORT-web. One RGBA still in, the rows the index persists out:
 * YOLOS-tiny objects, a DINOv2-small appearance embedding of the largest person
 * (or the frame), YuNet faces embedded with AuraFace, and PP-OCRv4 text lines.
 *
 * The decoders are the shared ports in lib/source/vision/shared; only the
 * tensors and the sessions live here. Weights come from the hub over CORS and
 * stay in Cache Storage. The quantized exports run on wasm (the same files the
 * box bakes); the fp32 face nets take WebGPU when the worker has an adapter.
 */

import {
	FACE_SIDE,
	DINO_DIM,
	DINO_SIDE,
	decodeYunet,
	largestPerson,
	pickYolosOutputs,
	FACE_DET_SIZE,
	YUNET_STRIDES,
	faceLetterbox,
	squareFaceCrop,
	YOLOS_SIDE,
	yolosObjectsFromLogits,
} from "@/lib/source/vision/shared/decode";
import { VISION_INDEX_FILES, type VisionModelFile, type VisionModelKey } from "@/lib/source/vision/shared/models";
import {
	ctcDecode,
	detSize,
	pickRead,
	REC_HEIGHT,
	recWidths,
	TEXT_MIN_CONFIDENCE,
	textBoxesFromProbMap,
	type TextLine,
} from "@/lib/source/vision/shared/ocr-decode";
import {
	bgrNchw,
	clampBox,
	fullFrame,
	imagenetNchw,
	letterboxRgb,
	ocrBgrNchw,
	type RgbaFrame,
	sampleRgb,
	shiftedNchw,
} from "@/lib/source/vision/shared/pixels";
import { l2Normalize } from "@/lib/source/vision/math";
import type { WorkerAppearanceRow, WorkerFaceRow, WorkerObjectRow } from "@/lib/source/vision/types";
import { configureOrtAsyncify, type OrtWebGpuModule } from "../browser-ai/ort-asyncify";

export type VisionWorkerRequest =
	| { type: "load"; id: string }
	| {
			type: "still";
			id: string;
			tSec: number;
			width: number;
			height: number;
			data: ArrayBuffer;
			text: boolean;
			/** `text`: PP-OCR only (QC brand text); `faces`: YuNet + AuraFace only (compare). Omitted: the full index. */
			only?: "text" | "faces";
	  }
	| { type: "unload"; id: string };

export interface StillResult {
	frameWidth: number;
	frameHeight: number;
	faces: WorkerFaceRow[];
	appearance: WorkerAppearanceRow[];
	objects: WorkerObjectRow[];
	lines: TextLine[];
}

export type VisionWorkerResponse =
	| { type: "progress"; id: string; file: string; loaded: number; total: number }
	| { type: "loaded"; id: string; device: "webgpu" | "wasm"; bytes: number }
	| { type: "still"; id: string; result: StillResult }
	| { type: "unloaded"; id: string }
	| { type: "error"; id: string; message: string };

type Tensor = { data: ArrayLike<number>; dims: readonly number[] };
interface Session {
	readonly inputNames: readonly string[];
	readonly outputNames: readonly string[];
	run(feeds: Record<string, unknown>): Promise<Record<string, Tensor>>;
	release?(): Promise<void>;
}

const CACHE_NAME = "openreel-browser-ai-v1-vision-index";
/** fp32 nets that benefit from the GPU; the quantized exports stay on wasm. */
const WEBGPU_KEYS = new Set<VisionModelKey>(["yunet", "auraface"]);

const post = (m: VisionWorkerResponse, transfer?: Transferable[]) =>
	transfer ? self.postMessage(m, transfer) : self.postMessage(m);

let ort: OrtWebGpuModule | null = null;
let sessions: Partial<Record<VisionModelKey, Session>> = {};
let keys: string[] = [];
let keysEn: string[] = [];
let loaded = false;
let usedWebGpu = false;
let loadedBytes = 0;

async function loadOrt(): Promise<OrtWebGpuModule> {
	if (ort) return ort;
	const mod = await import("onnxruntime-web/webgpu");
	configureOrtAsyncify(mod, self.location.origin);
	const isolated = (globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
	const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2;
	(mod.env as { wasm: { numThreads?: number } }).wasm.numThreads = isolated ? Math.max(1, Math.min(cores - 1, 4)) : 1;
	ort = mod;
	return mod;
}

async function openCache(): Promise<Cache | null> {
	if (typeof caches === "undefined") return null;
	try {
		return await caches.open(CACHE_NAME);
	} catch {
		return null;
	}
}

async function fetchFile(id: string, file: VisionModelFile): Promise<ArrayBuffer> {
	const cache = await openCache();
	const hit = await cache?.match(file.url).catch(() => undefined);
	if (hit) {
		const buf = await hit.arrayBuffer();
		post({ type: "progress", id, file: file.key, loaded: buf.byteLength, total: buf.byteLength });
		return buf;
	}
	// Kept under an address the file had before (lib/source/vision/shared/models.ts `was`): the same bytes, filed under today's.
	for (const old of file.was ?? []) {
		const before = await cache?.match(old).catch(() => undefined);
		if (!before || !cache) continue;
		const buf = await before.arrayBuffer();
		try {
			await cache.put(file.url, new Response(buf.slice(0), { headers: { "content-type": "application/octet-stream" } }));
			await cache.delete(old);
		} catch {
			/* quota: the old copy stays and is read again next time */
		}
		post({ type: "progress", id, file: file.key, loaded: buf.byteLength, total: buf.byteLength });
		return buf;
	}
	const res = await fetch(file.url);
	if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${file.key}`);
	const total = Number(res.headers.get("content-length") || 0) || file.bytes;
	const reader = res.body?.getReader();
	const chunks: Uint8Array[] = [];
	let received = 0;
	if (reader) {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				chunks.push(value);
				received += value.byteLength;
				post({ type: "progress", id, file: file.key, loaded: received, total: Math.max(total, received) });
			}
		}
	} else {
		const buf = new Uint8Array(await res.arrayBuffer());
		chunks.push(buf);
		received = buf.byteLength;
	}
	const blob = new Blob(chunks as BlobPart[]);
	if (cache) {
		try {
			await cache.put(file.url, new Response(blob, { headers: { "content-type": file.kind === "text" ? "text/plain" : "application/octet-stream" } }));
		} catch {
			/* quota: run from memory this time */
		}
	}
	post({ type: "progress", id, file: file.key, loaded: received, total: received });
	return blob.arrayBuffer();
}

function readKeys(buf: ArrayBuffer): string[] {
	const lines = new TextDecoder("utf-8").decode(buf).split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

async function createSession(mod: OrtWebGpuModule, key: VisionModelKey, bytes: ArrayBuffer): Promise<Session> {
	const data = new Uint8Array(bytes);
	const gpu = WEBGPU_KEYS.has(key) && typeof (navigator as unknown as { gpu?: unknown }).gpu !== "undefined";
	if (gpu) {
		try {
			const s = (await mod.InferenceSession.create(data, { executionProviders: ["webgpu"] })) as unknown as Session;
			usedWebGpu = true;
			return s;
		} catch {
			/* no adapter in this worker, or an op the EP lacks: wasm below */
		}
	}
	return (await mod.InferenceSession.create(data, { executionProviders: ["wasm"] })) as unknown as Session;
}

async function load(id: string): Promise<void> {
	if (loaded) {
		post({ type: "loaded", id, device: usedWebGpu ? "webgpu" : "wasm", bytes: loadedBytes });
		return;
	}
	const mod = await loadOrt();
	loadedBytes = 0;
	for (const file of VISION_INDEX_FILES) {
		const buf = await fetchFile(id, file);
		loadedBytes += buf.byteLength;
		if (file.kind === "text") {
			if (file.key === "ocrKeys") keys = readKeys(buf);
			else keysEn = readKeys(buf);
			continue;
		}
		sessions[file.key] = await createSession(mod, file.key, buf);
	}
	loaded = true;
	post({ type: "loaded", id, device: usedWebGpu ? "webgpu" : "wasm", bytes: loadedBytes });
}

async function unload(): Promise<void> {
	const open = Object.values(sessions);
	sessions = {};
	loaded = false;
	loadedBytes = 0;
	for (const s of open) {
		try {
			await s?.release?.();
		} catch {
			/* already gone */
		}
	}
}

function tensor(data: Float32Array, dims: number[]): unknown {
	if (!ort) throw new Error("ORT not loaded");
	return new ort.Tensor("float32", data, dims);
}

function need(key: VisionModelKey): Session {
	const s = sessions[key];
	if (!s) throw new Error(`The ${key} model is not loaded.`);
	return s;
}

async function detectObjects(frame: RgbaFrame) {
	const s = need("yolos");
	const img = sampleRgb(frame, fullFrame(frame), YOLOS_SIDE, YOLOS_SIDE);
	const out = await s.run({ [s.inputNames[0]]: tensor(imagenetNchw(img), [1, 3, YOLOS_SIDE, YOLOS_SIDE]) });
	const picked = pickYolosOutputs(out);
	if (!picked) return [];
	return yolosObjectsFromLogits(picked.logits, picked.boxes, frame.width, frame.height);
}

async function detectFaces(frame: RgbaFrame) {
	const s = need("yunet");
	const box = faceLetterbox(frame.width, frame.height);
	const img = letterboxRgb(frame, FACE_DET_SIZE, box);
	const out = await s.run({ [s.inputNames[0]]: tensor(bgrNchw(img), [1, 3, FACE_DET_SIZE, FACE_DET_SIZE]) });
	const heads = YUNET_STRIDES.map((stride) => ({
		cls: out[`cls_${stride}`]?.data,
		obj: out[`obj_${stride}`]?.data,
		bbox: out[`bbox_${stride}`]?.data,
	}));
	return decodeYunet(heads, { scale: box.scale, frameW: frame.width, frameH: frame.height });
}

async function embedFace(frame: RgbaFrame, crop: { x: number; y: number; width: number; height: number }): Promise<number[]> {
	const s = need("auraface");
	const img = sampleRgb(frame, crop, FACE_SIDE, FACE_SIDE);
	const out = await s.run({ [s.inputNames[0]]: tensor(shiftedNchw(img, 127.5, 127.5), [1, 3, FACE_SIDE, FACE_SIDE]) });
	return l2Normalize(Array.from(out[s.outputNames[0]].data));
}

async function embedAppearance(frame: RgbaFrame, region: { x: number; y: number; width: number; height: number }): Promise<number[]> {
	const s = need("dino");
	const img = sampleRgb(frame, region, DINO_SIDE, DINO_SIDE);
	const out = await s.run({ [s.inputNames[0]]: tensor(imagenetNchw(img), [1, 3, DINO_SIDE, DINO_SIDE]) });
	const first = out[s.outputNames[0]];
	const dim = first.dims?.[first.dims.length - 1] ?? DINO_DIM;
	// CLS token is the first `dim` values.
	return l2Normalize(Array.from(first.data).slice(0, dim));
}

async function readText(frame: RgbaFrame): Promise<TextLine[]> {
	const det = sessions.ocrDet;
	const rec = sessions.ocrRec;
	const recEn = sessions.ocrRecEn;
	if (!det || !rec || !recEn || !keys.length || !keysEn.length) return [];
	const { w, h } = detSize(frame.width, frame.height);
	const detOut = await det.run({ [det.inputNames[0]]: tensor(ocrBgrNchw(frame, fullFrame(frame), w, h), [1, 3, h, w]) });
	const map = detOut[det.outputNames[0]];
	const mapH = map.dims[map.dims.length - 2];
	const mapW = map.dims[map.dims.length - 1];
	const boxes = textBoxesFromProbMap(map.data, mapW, mapH, { frameW: frame.width, frameH: frame.height });
	const lines: TextLine[] = [];
	for (const box of boxes) {
		const { contentW, padW } = recWidths(box);
		const input = tensor(ocrBgrNchw(frame, box, contentW, REC_HEIGHT, padW), [1, 3, REC_HEIGHT, padW]);
		const decode = async (session: Session, dict: string[]) => {
			const out = (await session.run({ [session.inputNames[0]]: input }))[session.outputNames[0]];
			return ctcDecode(out.data, out.dims[1], out.dims[2], dict);
		};
		const read = pickRead(await decode(rec, keys), await decode(recEn, keysEn));
		// DBNet also fires on faces and texture; those read as nothing.
		if (!read.text || read.confidence < TEXT_MIN_CONFIDENCE) continue;
		lines.push({ ...box, text: read.text, textScore: read.confidence });
	}
	return lines;
}

async function indexStill(frame: RgbaFrame, tSec: number, text: boolean, only?: "text" | "faces"): Promise<StillResult> {
	const frameWidth = frame.width;
	const frameHeight = frame.height;
	const objects = only ? [] : await detectObjects(frame);
	const personBox = largestPerson(objects);
	const faces: WorkerFaceRow[] = [];
	let faceBoxes: Awaited<ReturnType<typeof detectFaces>> = [];
	if (only !== "text") {
		try {
			faceBoxes = await detectFaces(frame);
		} catch {
			faceBoxes = [];
		}
	}
	for (const box of faceBoxes) {
		try {
			const embedding = await embedFace(frame, clampBox(squareFaceCrop(box, frameWidth, frameHeight), frameWidth, frameHeight));
			faces.push({
				tSec,
				box: { x: box.x, y: box.y, width: box.width, height: box.height },
				embedding,
				frameWidth,
				frameHeight,
			});
		} catch {
			/* skip one face */
		}
	}
	const appearBox = personBox ? clampBox(personBox, frameWidth, frameHeight) : fullFrame(frame);
	const appearance: WorkerAppearanceRow[] = [];
	if (!only) {
		try {
			appearance.push({ tSec, box: appearBox, embedding: await embedAppearance(frame, appearBox) });
		} catch {
			/* appearance is best effort; objects and faces still count */
		}
	}
	let lines: TextLine[] = [];
	if (text && only !== "faces") {
		try {
			lines = await readText(frame);
		} catch {
			lines = [];
		}
	}
	return {
		frameWidth,
		frameHeight,
		faces,
		appearance,
		objects: objects.map((o) => ({ tSec, label: o.label, score: o.score, box: o.box })),
		lines,
	};
}

self.onmessage = async (ev: MessageEvent<VisionWorkerRequest>) => {
	const m = ev.data;
	try {
		if (m.type === "load") {
			await load(m.id);
		} else if (m.type === "still") {
			if (!loaded) throw new Error("The vision-index models are not loaded.");
			const frame: RgbaFrame = { data: new Uint8ClampedArray(m.data), width: m.width, height: m.height };
			const result = await indexStill(frame, m.tSec, m.text, m.only);
			post({ type: "still", id: m.id, result });
		} else if (m.type === "unload") {
			await unload();
			post({ type: "unloaded", id: m.id });
		}
	} catch (err) {
		post({ type: "error", id: m.id, message: err instanceof Error ? err.message : String(err) });
	}
};
