/**
 * CLIP worker: transformers.js (the vendored /lib/transformers bundle) running
 * CLIP ViT-B/32's text and image towers on the wasm backend. Text and stills
 * land in the same space, so "a dog on a beach" can be matched against what
 * a frame looks like, with no labels in between.
 *
 * A frame is made into the picture model's input by the routine the boxes
 * use (lib/source/vision/shared/clip-input.ts), not by the library's own
 * resize, and the weights are one fixed revision: with both, a tab and a
 * box give the same still a vector 0.99 alike, where the library's resize
 * gave 0.95 (2026-11-14).
 *
 * Protocol: load | embedText | embedImages | unload. Every embedding comes
 * back unit-length, so a dot product is the cosine similarity.
 */

import { assetOrigin } from "@actioneditor/core/utils/asset-origin";
import { CLIP_SIDE, CLIP_WEIGHTS_REVISION, clipInput, endClipIds } from "@/lib/source/vision/shared/clip-input";

type ProgressEvent = { status?: string; file?: string; loaded?: number; total?: number; progress?: number };
type Tensor = { data: Float32Array; dims: number[] };
type Model = ((inputs: unknown) => Promise<Record<string, Tensor>>) & { dispose?: () => Promise<void> };
type Tokenizer = (texts: string[], opts?: Record<string, unknown>) => Record<string, unknown>;
interface TensorCtor {
	new (type: "float32", data: Float32Array, dims: number[]): unknown;
}
interface TransformersMod {
	AutoTokenizer: { from_pretrained: (model: string, opts?: Record<string, unknown>) => Promise<Tokenizer> };
	CLIPTextModelWithProjection: { from_pretrained: (model: string, opts?: Record<string, unknown>) => Promise<Model> };
	CLIPVisionModelWithProjection: { from_pretrained: (model: string, opts?: Record<string, unknown>) => Promise<Model> };
	Tensor: TensorCtor;
	env: {
		allowLocalModels?: boolean;
		useBrowserCache?: boolean;
		useWasmCache?: boolean;
		backends?: { onnx?: { wasm?: { wasmPaths?: string; numThreads?: number; proxy?: boolean } } };
	};
}

export type ClipWorkerRequest =
	| { type: "load"; id: string; model: string }
	| { type: "embedText"; id: string; text: string }
	| { type: "embedImages"; id: string; frames: Array<{ width: number; height: number; data: ArrayBuffer }> }
	| { type: "unload"; id: string };

export type ClipWorkerResponse =
	| { type: "progress"; id: string; file?: string; loaded?: number; total?: number; status?: string }
	| { type: "loaded"; id: string; model: string; dim: number }
	| { type: "embedding"; id: string; dim: number; vectors: ArrayBuffer }
	| { type: "unloaded"; id: string }
	| { type: "error"; id: string; message: string };

// Where the vendored Transformers.js and its ORT wasm are: the asset origin
// when one is set (lib/storage/asset-url.ts), this app's own address otherwise.
const ORIGIN = assetOrigin() || (typeof self !== "undefined" && self.location?.origin ? self.location.origin : "");

let mod: TransformersMod | null = null;
let tokenizer: Tokenizer | null = null;
let textModel: Model | null = null;
let visionModel: Model | null = null;
let loadedModel = "";
let dim = 0;

const post = (m: ClipWorkerResponse, transfer: Transferable[] = []) => self.postMessage(m, transfer);

async function importTransformers(): Promise<TransformersMod> {
	if (mod) return mod;
	const url = `${ORIGIN}/lib/transformers/transformers.min.js`;
	try {
		mod = (await import(/* webpackIgnore: true */ /* @vite-ignore */ url)) as TransformersMod;
	} catch {
		// Some module workers reject a cross-path absolute import; the same bytes
		// through a blob URL are accepted (see clip-tokenizer-globals.ts).
		const res = await fetch(url);
		if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
		const blobUrl = URL.createObjectURL(new Blob([await res.blob()], { type: "text/javascript" }));
		try {
			mod = (await import(/* webpackIgnore: true */ /* @vite-ignore */ blobUrl)) as TransformersMod;
		} finally {
			URL.revokeObjectURL(blobUrl);
		}
	}
	const env = mod.env;
	env.allowLocalModels = false;
	env.useBrowserCache = true;
	env.useWasmCache = true;
	const isolated = (globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
	const cores = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 2 : 2;
	if (env.backends?.onnx?.wasm) {
		env.backends.onnx.wasm.wasmPaths = `${ORIGIN}/lib/transformers/`;
		env.backends.onnx.wasm.numThreads = isolated ? Math.max(1, Math.min(cores - 1, 4)) : 1;
		env.backends.onnx.wasm.proxy = false;
	}
	return mod;
}

function normalize(vec: Float32Array): Float32Array {
	let sum = 0;
	for (const v of vec) sum += v * v;
	const norm = Math.sqrt(sum) || 1;
	const out = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
	return out;
}

async function load(id: string, model: string): Promise<void> {
	if (textModel && visionModel && loadedModel === model) {
		post({ type: "loaded", id, model, dim });
		return;
	}
	await unload();
	const tf = await importTransformers();
	const progress_callback = (e: ProgressEvent) =>
		post({ type: "progress", id, file: e.file, loaded: e.loaded, total: e.total, status: e.status });
	const revision = CLIP_WEIGHTS_REVISION;
	tokenizer = await tf.AutoTokenizer.from_pretrained(model, { revision, progress_callback });
	textModel = await tf.CLIPTextModelWithProjection.from_pretrained(model, { revision, dtype: "q8", device: "wasm", progress_callback });
	visionModel = await tf.CLIPVisionModelWithProjection.from_pretrained(model, { revision, dtype: "q8", device: "wasm", progress_callback });
	// One text pass tells the projection size.
	const probe = await textModel(tokenizer(["a photo"], { padding: true, truncation: true }));
	dim = probe.text_embeds.dims[probe.text_embeds.dims.length - 1];
	loadedModel = model;
	post({ type: "loaded", id, model, dim });
}

async function unload(): Promise<void> {
	const t = textModel;
	const v = visionModel;
	textModel = null;
	visionModel = null;
	tokenizer = null;
	loadedModel = "";
	dim = 0;
	for (const m of [t, v]) {
		if (m?.dispose) {
			try {
				await m.dispose();
			} catch {
				/* already gone */
			}
		}
	}
}

async function embedText(id: string, text: string): Promise<void> {
	if (!textModel || !tokenizer) throw new Error("CLIP is not loaded.");
	const tokens = tokenizer([text], { padding: true, truncation: true });
	// A sentence cut at 77 ids lost its end id; a box keeps it, and so must this.
	endClipIds((tokens.input_ids as { data?: BigInt64Array } | undefined)?.data);
	const out = await textModel(tokens);
	const vec = normalize(out.text_embeds.data.slice(0, dim));
	post({ type: "embedding", id, dim, vectors: vec.buffer as ArrayBuffer }, [vec.buffer as ArrayBuffer]);
}

async function embedImages(id: string, frames: Array<{ width: number; height: number; data: ArrayBuffer }>): Promise<void> {
	if (!visionModel || !mod) throw new Error("CLIP is not loaded.");
	const all = new Float32Array(frames.length * dim);
	for (const [i, frame] of frames.entries()) {
		const pixels = clipInput(new Uint8ClampedArray(frame.data), frame.width, frame.height, 4);
		const out = await visionModel({ pixel_values: new mod.Tensor("float32", pixels, [1, 3, CLIP_SIDE, CLIP_SIDE]) });
		all.set(normalize(out.image_embeds.data.slice(0, dim)), i * dim);
	}
	post({ type: "embedding", id, dim, vectors: all.buffer as ArrayBuffer }, [all.buffer as ArrayBuffer]);
}

self.onmessage = async (ev: MessageEvent<ClipWorkerRequest>) => {
	const m = ev.data;
	try {
		if (m.type === "load") await load(m.id, m.model);
		else if (m.type === "embedText") await embedText(m.id, m.text);
		else if (m.type === "embedImages") await embedImages(m.id, m.frames);
		else if (m.type === "unload") {
			await unload();
			post({ type: "unloaded", id: m.id });
		}
	} catch (err) {
		post({ type: "error", id: m.id, message: err instanceof Error ? err.message : String(err) });
	}
};
