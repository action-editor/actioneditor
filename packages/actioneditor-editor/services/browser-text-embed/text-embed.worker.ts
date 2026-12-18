/**
 * Text-meaning worker: snowflake-arctic-embed-m-v2.0 (Snowflake, Apache-2.0, 8-bit) on
 * onnxruntime-web's wasm backend, through the one recipe every card and
 * every search goes through (lib/text-embed/shared/multilingual.ts). A
 * card's ready text or a search query in, a unit vector of 768 numbers out.
 * Only a person's own machines run it (owner, 2026-12-18): no box does.
 *
 * The two pinned files come from the hub (or a mirror laid out the same way)
 * and stay in Cache Storage: 311 MB of weights and the 17 MB tokenizer. A
 * download is checked against its pinned size and SHA-256 before it is kept.
 *
 * Protocol: load | embed | unload. client.ts is what a caller imports; the
 * browser AI manager holds it as the `text-embed` family
 * (lib/browser-ai/families/text-embed.ts).
 */

import {
	createMeaningTokenizer,
	MEANING_DIM as TEXT_EMBED_DIM,
	MEANING_FILES as TEXT_EMBED_FILES,
	MEANING_NAME as TEXT_EMBED_NAME,
	type MeaningKind as TextEmbedKind,
	clsMeaningVector,
	meaningFeeds,
	meaningFileUrl,
} from "@/lib/text-embed/shared/multilingual";
import { configureOrtAsyncify, type OrtWebGpuModule } from "../browser-ai/ort-asyncify";

export type TextEmbedWorkerRequest =
	| { type: "load"; id: string; base?: string }
	| { type: "embed"; id: string; texts: string[]; kind: TextEmbedKind }
	| { type: "unload"; id: string };

export type TextEmbedWorkerResponse =
	| { type: "progress"; id: string; file: string; loaded: number; total: number }
	| { type: "loaded"; id: string; model: string; dim: number; bytes: number }
	| { type: "embedding"; id: string; model: string; dim: number; vectors: ArrayBuffer }
	| { type: "unloaded"; id: string }
	| { type: "error"; id: string; message: string };

type PinnedFile = (typeof TEXT_EMBED_FILES)[keyof typeof TEXT_EMBED_FILES];
type Tensor = { data: ArrayLike<number>; dims: readonly number[] };
interface Session {
	readonly inputNames: readonly string[];
	run(feeds: Record<string, unknown>): Promise<Record<string, Tensor>>;
	release?(): Promise<void>;
}
type Loaded = { session: Session; encode: (text: string, kind?: TextEmbedKind) => number[]; bytes: number };

const CACHE_NAME = "openreel-browser-ai-v1-text-embed";
const INPUTS = ["input_ids", "attention_mask", "token_type_ids"] as const;

/** The worker's own postMessage (the DOM typings see `self` as a window). */
const scope = self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void };
const post = (m: TextEmbedWorkerResponse, transfer: Transferable[] = []) => scope.postMessage(m, transfer);

let ort: OrtWebGpuModule | null = null;
let loading: Promise<Loaded> | null = null;

async function loadOrt(): Promise<OrtWebGpuModule> {
	if (ort) return ort;
	const mod = await import("onnxruntime-web/webgpu");
	configureOrtAsyncify(mod, self.location.origin);
	// More threads change no number (the same vectors on 1 and 4); only a cross-origin-isolated page has them.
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

async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
	const subtle = (globalThis.crypto as Crypto | undefined)?.subtle;
	if (!subtle) return null;
	const digest = await subtle.digest("SHA-256", bytes as BufferSource);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A body read straight into one buffer of the pinned size, so no growing copy of 311 MB is made on the way. */
async function readBody(res: Response, file: PinnedFile, onBytes: (n: number) => void): Promise<Uint8Array> {
	const reader = res.body?.getReader();
	if (!reader) {
		const all = new Uint8Array(await res.arrayBuffer());
		if (all.byteLength !== file.bytes) throw new Error(`${file.path}: ${all.byteLength} bytes, the pinned file has ${file.bytes}`);
		onBytes(all.byteLength);
		return all;
	}
	const bytes = new Uint8Array(file.bytes);
	let received = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		if (received + value.byteLength > file.bytes) {
			await reader.cancel().catch(() => {});
			throw new Error(`${file.path} is larger than the pinned file`);
		}
		bytes.set(value, received);
		received += value.byteLength;
		onBytes(received);
	}
	if (received !== file.bytes) throw new Error(`${file.path}: ${received} bytes, the pinned file has ${file.bytes}`);
	return bytes;
}

/** A pinned file from Cache Storage, or downloaded, checked against its SHA-256, then kept. */
async function fetchFile(id: string, key: string, file: PinnedFile, base?: string): Promise<Uint8Array> {
	const url = meaningFileUrl(file, base);
	const progress = (n: number) => post({ type: "progress", id, file: key, loaded: n, total: file.bytes });
	const cache = await openCache();
	const hit = await cache?.match(url).catch(() => undefined);
	if (hit) {
		try {
			return await readBody(hit, file, progress);
		} catch {
			await cache?.delete(url).catch(() => false);
		}
	}
	const res = await fetch(url);
	if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${file.path}`);
	const bytes = await readBody(res, file, progress);
	const hash = await sha256Hex(bytes);
	if (hash !== null && hash !== file.sha256) throw new Error(`${file.path} is not the pinned file`);
	if (cache) {
		try {
			await cache.put(url, new Response(bytes as BodyInit, { headers: { "content-type": "application/octet-stream" } }));
		} catch {
			/* quota: run from memory this time */
		}
	}
	return bytes;
}

/** Files of an earlier model kept here are deleted: only the two pinned files stay. */
async function dropOtherFiles(base?: string): Promise<void> {
	const cache = await openCache();
	if (!cache) return;
	const keep = new Set([meaningFileUrl(TEXT_EMBED_FILES.tokenizer, base), meaningFileUrl(TEXT_EMBED_FILES.model, base)]);
	try {
		for (const request of await cache.keys()) if (!keep.has(request.url)) await cache.delete(request);
	} catch {
		/* a file left behind costs room, nothing else */
	}
}

function load(id: string, base?: string): Promise<Loaded> {
	if (loading) return loading;
	const opening = (async (): Promise<Loaded> => {
		const mod = await loadOrt();
		await dropOtherFiles(base);
		const vocab = await fetchFile(id, "tokenizer", TEXT_EMBED_FILES.tokenizer, base);
		const encode = createMeaningTokenizer(new TextDecoder("utf-8").decode(vocab));
		const weights = await fetchFile(id, "model", TEXT_EMBED_FILES.model, base);
		const session = (await mod.InferenceSession.create(weights, { executionProviders: ["wasm"] })) as unknown as Session;
		return { session, encode, bytes: vocab.byteLength + weights.byteLength };
	})();
	// A failed load is tried again by the next one.
	opening.catch(() => {
		if (loading === opening) loading = null;
	});
	loading = opening;
	return opening;
}

async function embed(id: string, texts: string[], kind: TextEmbedKind): Promise<void> {
	if (!loading || !ort) throw new Error("The text model is not loaded.");
	const { session, encode } = await loading;
	const names = INPUTS.filter((name) => session.inputNames.includes(name));
	const vectors = new Float32Array(texts.length * TEXT_EMBED_DIM);
	for (const [i, text] of texts.entries()) {
		const f = meaningFeeds(encode(text, kind));
		const feeds: Record<string, unknown> = {};
		for (const name of names) feeds[name] = new ort.Tensor("int64", f[name], f.dims);
		const out = await session.run(feeds);
		const hidden = out.token_embeddings ?? out.last_hidden_state;
		vectors.set(clsMeaningVector(hidden.data, hidden.dims), i * TEXT_EMBED_DIM);
	}
	const buffer = vectors.buffer as ArrayBuffer;
	post({ type: "embedding", id, model: TEXT_EMBED_NAME, dim: TEXT_EMBED_DIM, vectors: buffer }, [buffer]);
}

async function unload(): Promise<void> {
	const open = loading;
	loading = null;
	if (!open) return;
	try {
		await (await open).session.release?.();
	} catch {
		/* never opened, or already gone */
	}
}

self.onmessage = async (ev: MessageEvent<TextEmbedWorkerRequest>) => {
	const m = ev.data;
	try {
		if (m.type === "load") {
			const { bytes } = await load(m.id, m.base);
			post({ type: "loaded", id: m.id, model: TEXT_EMBED_NAME, dim: TEXT_EMBED_DIM, bytes });
		} else if (m.type === "embed") {
			await embed(m.id, m.texts, m.kind);
		} else if (m.type === "unload") {
			await unload();
			post({ type: "unloaded", id: m.id });
		}
	} catch (err) {
		post({ type: "error", id: m.id, message: err instanceof Error ? err.message : String(err) });
	}
};
