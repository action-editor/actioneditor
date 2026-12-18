/**
 * Translation worker: transformers.js (the vendored /lib/transformers bundle)
 * running an opus-mt or M2M100 pipeline on the wasm backend.
 *
 * Protocol: load | translate | unload. One model at a time; a load of another
 * model disposes the first. Threads follow the realm: one in the embed, up to
 * four in the cross-origin-isolated AI window.
 */

import { assetOrigin } from "@actioneditor/core/utils/asset-origin";

type ProgressEvent = { status?: string; file?: string; loaded?: number; total?: number; progress?: number };
type Translator = ((texts: string | string[], opts?: Record<string, unknown>) => Promise<unknown>) & {
	dispose?: () => Promise<void>;
};
interface TransformersMod {
	pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<Translator>;
	env: {
		allowLocalModels?: boolean;
		useBrowserCache?: boolean;
		useWasmCache?: boolean;
		backends?: { onnx?: { wasm?: { wasmPaths?: string; numThreads?: number; proxy?: boolean } } };
	};
}

export type TranslateWorkerRequest =
	| { type: "load"; id: string; model: string }
	| { type: "translate"; id: string; texts: string[]; srcLang?: string; tgtLang?: string }
	| { type: "unload"; id: string }
	/** Stop the batch with this id before its next chunk. */
	| { type: "cancel"; id: string };

export type TranslateWorkerResponse =
	| { type: "progress"; id: string; file?: string; loaded?: number; total?: number; status?: string }
	| { type: "loaded"; id: string; model: string }
	| { type: "result"; id: string; texts: string[] }
	| { type: "unloaded"; id: string }
	| { type: "error"; id: string; message: string };

// Where the vendored Transformers.js and its ORT wasm are: the asset origin
// when one is set (lib/storage/asset-url.ts), this app's own address otherwise.
const ORIGIN = assetOrigin() || (typeof self !== "undefined" && self.location?.origin ? self.location.origin : "");

let mod: TransformersMod | null = null;
let translator: Translator | null = null;
let loadedModel = "";

/** Where replies go: the page that started this worker, or the shared AI worker's own callback. */
let reply: ((m: TranslateWorkerResponse) => void) | null = null;
const post = (m: TranslateWorkerResponse) => (reply ? reply(m) : self.postMessage(m));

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

async function load(id: string, model: string): Promise<void> {
	if (translator && loadedModel === model) {
		post({ type: "loaded", id, model });
		return;
	}
	await unload();
	const { pipeline } = await importTransformers();
	translator = await pipeline("translation", model, {
		dtype: "q8",
		device: "wasm",
		progress_callback: (e: ProgressEvent) =>
			post({ type: "progress", id, file: e.file, loaded: e.loaded, total: e.total, status: e.status }),
	});
	loadedModel = model;
	post({ type: "loaded", id, model });
}

async function unload(): Promise<void> {
	const t = translator;
	translator = null;
	loadedModel = "";
	if (t?.dispose) {
		try {
			await t.dispose();
		} catch {
			/* already gone */
		}
	}
}

function textsOf(out: unknown): string[] {
	const list = Array.isArray(out) ? out : [out];
	return list.map((item) => {
		if (item && typeof item === "object" && "translation_text" in item) {
			return String((item as { translation_text: unknown }).translation_text ?? "");
		}
		return typeof item === "string" ? item : "";
	});
}

/**
 * The same model code inside the shared AI worker (stage 2 of one copy per
 * browser, packages/actioneditor-editor/services/browser-ai/shared-ai.worker.ts),
 * which has no page to post to.
 */
export function handleTranslateRequest(m: TranslateWorkerRequest, to: (r: TranslateWorkerResponse) => void): Promise<void> {
	reply = to;
	return onRequest(m);
}

self.onmessage = (ev: MessageEvent<TranslateWorkerRequest>) => void onRequest(ev.data);

/**
 * Batches translating now, and those asked to stop. A cancelled batch used to
 * run to its end, and the next one (another tab's, through the holder) waited
 * behind it: 11 s after a frozen tab woke up with nine chunks still to do.
 */
const running = new Set<string>();
const stopping = new Set<string>();

async function onRequest(m: TranslateWorkerRequest): Promise<void> {
	if (m.type === "cancel") {
		if (running.has(m.id)) stopping.add(m.id);
		return;
	}
	try {
		if (m.type === "load") {
			await load(m.id, m.model);
		} else if (m.type === "translate") {
			if (!translator) throw new Error("No translation model is loaded.");
			const opts: Record<string, unknown> = { max_new_tokens: 512 };
			if (m.srcLang && m.tgtLang) {
				opts.src_lang = m.srcLang;
				opts.tgt_lang = m.tgtLang;
			}
			const texts: string[] = [];
			running.add(m.id);
			try {
				// One chunk at a time keeps memory flat and lets a long script report progress.
				for (const t of m.texts) {
					// Let a waiting cancel in: the model's own awaits never leave the microtask queue.
					if (texts.length > 0) await new Promise((r) => setTimeout(r, 0));
					if (stopping.has(m.id)) throw new Error("Stopped");
					const out = await translator(t, opts);
					texts.push(textsOf(out)[0] ?? "");
					post({ type: "progress", id: m.id, status: "translating", loaded: texts.length, total: m.texts.length });
				}
			} finally {
				running.delete(m.id);
				stopping.delete(m.id);
			}
			post({ type: "result", id: m.id, texts });
		} else if (m.type === "unload") {
			await unload();
			post({ type: "unloaded", id: m.id });
		}
	} catch (err) {
		post({ type: "error", id: m.id, message: err instanceof Error ? err.message : String(err) });
	}
}
