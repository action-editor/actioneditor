/**
 * What this browser holds for models: how much room is left, and whether a
 * model's files are already here, so loading it is a read and not a download
 * (wllama's GGUFs in OPFS, transformers.js files in Cache Storage, WebLLM's
 * own cache). The download question (download-consent.ts, model-downloads.ts)
 * asks these. Nothing here imports a generator, so a small bundle that asks
 * (the meaning model's client) stays small; cache-tools.ts, which clears the
 * generators' caches, passes these on to its older callers.
 */

import { isGguf } from "../llm/backends/gguf-header";
import type { LLMBackendRef } from "../llm/backends/types";

export interface StorageReport {
	usageBytes: number | null;
	quotaBytes: number | null;
	persisted: boolean | null;
	cacheNames: string[];
}

export async function readStorageReport(): Promise<StorageReport> {
	const out: StorageReport = { usageBytes: null, quotaBytes: null, persisted: null, cacheNames: [] };
	try {
		if (typeof navigator !== "undefined" && navigator.storage?.estimate) {
			const est = await navigator.storage.estimate();
			out.usageBytes = typeof est.usage === "number" ? est.usage : null;
			out.quotaBytes = typeof est.quota === "number" ? est.quota : null;
		}
		if (typeof navigator !== "undefined" && navigator.storage?.persisted) {
			out.persisted = await navigator.storage.persisted();
		}
		if (typeof caches !== "undefined") out.cacheNames = await caches.keys();
	} catch {
		/* partial report */
	}
	return out;
}

/**
 * Ask Chrome not to evict this origin's caches: multi-GB weights are slow to
 * fetch again. Returns the answer, or null where the API is missing.
 */
export async function requestPersistentStorage(): Promise<boolean | null> {
	try {
		if (typeof navigator === "undefined" || !navigator.storage?.persist) return null;
		if (await navigator.storage.persisted()) return true;
		return await navigator.storage.persist();
	} catch {
		return null;
	}
}

/** Whether a download of `bytes` fits in what is left, with a 10% margin. */
export async function hasRoomFor(bytes: number): Promise<boolean | null> {
	const r = await readStorageReport();
	if (r.usageBytes === null || r.quotaBytes === null) return null;
	return r.quotaBytes - r.usageBytes >= bytes * 1.1;
}

// ─── The model caches were cleared ───────────────────────────────────────────

const clearedListeners = new Set<() => void>();

/** Hear when this page cleared the model caches: what a list knew of downloaded files is old then. */
export function onModelFilesCleared(fn: () => void): () => void {
	clearedListeners.add(fn);
	return () => {
		clearedListeners.delete(fn);
	};
}

export function tellModelFilesCleared(): void {
	for (const fn of [...clearedListeners]) fn();
}

// ─── Are a model's files already on this device? ─────────────────────────────

export async function sha1Hex(text: string): Promise<string | null> {
	try {
		if (typeof crypto === "undefined" || !crypto.subtle) return null;
		const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
		return Array.from(new Uint8Array(buf))
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
	} catch {
		return null;
	}
}

/**
 * Every file wllama downloads for a GGUF url: a split model
 * (`…-00001-of-00003.gguf`) is its shards, read as wllama reads them
 * (ModelManager.parseModelUrl); any other url is the one file.
 */
export function ggufFileUrls(url: string): string[] {
	const shard = /-(\d{5})-of-(\d{5})\.gguf(?:\?.*)?$/;
	const match = url.match(shard);
	if (!match) return [url];
	const query = url.match(/\.gguf(\?.*)?$/)?.[1] ?? "";
	const base = url.replace(shard, "");
	const total = match[2];
	return Array.from({ length: Number(total) }, (_, i) => `${base}-${String(i + 1).padStart(5, "0")}-of-${total}.gguf${query}`);
}

/**
 * One OPFS cache entry against its `__metadata__` twin, by the engine's own rule (`validate` in
 * public/wllama/wllama.esm.js): the size the twin names, and the first bytes of a model file.
 * The two must agree: what the engine downloads again and this calls here is gigabytes that
 * nobody was asked about.
 */
async function opfsFileComplete(dir: FileSystemDirectoryHandle, url: string): Promise<boolean> {
	const hash = await sha1Hex(url);
	if (!hash) throw new Error("no SHA-1 here");
	const name = `${hash}_${url.split("/").pop()}`;
	const file = await dir
		.getFileHandle(name, { create: false })
		.then((h) => h.getFile())
		.catch(() => null);
	const meta = await dir
		.getFileHandle(`__metadata__${name}`, { create: false })
		.then((h) => h.getFile())
		.then((f) => f.text())
		.catch(() => null);
	if (!file || meta === null) return false;
	// The twin is written once the download ends. A file of another size stopped partway or is being
	// written again. One that begins otherwise is an error page, kept by an engine before 2026-12-30.
	try {
		if ((JSON.parse(meta) as { originalSize?: unknown }).originalSize !== file.size) return false;
	} catch {
		return false;
	}
	return isGguf(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
}

/**
 * wllama keeps downloads in OPFS under `cache/${sha1(url)}_${file}` beside a
 * `__metadata__` twin. A model is here when every file of it (each shard of
 * a split model) has both, at the size its twin names. Returns null when
 * OPFS cannot be read (Safari private mode, webviews).
 */
export async function isGgufCached(url: string): Promise<boolean | null> {
	try {
		if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
		const root = await navigator.storage.getDirectory();
		const dir = await root.getDirectoryHandle("cache", { create: false }).catch(() => null);
		if (!dir) return false;
		for (const file of ggufFileUrls(url)) {
			if (!(await opfsFileComplete(dir, file))) return false;
		}
		return true;
	} catch {
		return null;
	}
}

/** The files a wllama load fetches: the model's (every shard) and, for a catalog vision model, its projector. */
export function wllamaDownloadUrls(url: string, mmprojUrl?: string | null): string[] {
	return [...ggufFileUrls(url), ...(mmprojUrl ? [mmprojUrl] : [])];
}

/**
 * Whether every url is in Cache Storage `cacheName` (transformers.js keeps
 * hub files under their hub url in "transformers-cache"). null when this
 * browser has no Cache Storage to look in.
 */
export async function areUrlsCached(cacheName: string, urls: readonly string[]): Promise<boolean | null> {
	try {
		if (typeof caches === "undefined") return null;
		if (!(await caches.has(cacheName))) return false;
		const cache = await caches.open(cacheName);
		for (const url of urls) {
			if (!(await cache.match(url))) return false;
		}
		return true;
	} catch {
		return null;
	}
}

/**
 * Which of `urls` are in Cache Storage `cacheName`: a model that shares files
 * with one already here downloads
 * only the others. null when this browser has no Cache Storage to look in.
 */
export async function cachedUrls(cacheName: string, urls: readonly string[]): Promise<Set<string> | null> {
	try {
		if (typeof caches === "undefined") return null;
		const here = new Set<string>();
		if (!(await caches.has(cacheName))) return here;
		const cache = await caches.open(cacheName);
		for (const url of urls) {
			if (await cache.match(url)) here.add(url);
		}
		return here;
	} catch {
		return null;
	}
}

/**
 * Whether a model's weights are already here, so loading it is a read, not a
 * download. Remote models have nothing to download. null = cannot tell.
 */
export async function isLlmCached(choice: {
	modelId: string;
	backendId: LLMBackendRef;
	customGgufUrl?: string | null;
}): Promise<boolean | null> {
	if (choice.backendId === "remote") return true;
	// A registered backend's model (lib/llm/backends/registry.ts) is the backend's own: nothing downloads here.
	if (choice.backendId !== "wllama" && choice.backendId !== "webllm") return true;
	const { getModelById } = await import("../llm/backends/model-catalog");
	const entry = getModelById(choice.modelId);
	if (choice.backendId === "wllama") {
		const url = choice.customGgufUrl ?? entry?.ggufUrl ?? (choice.modelId.startsWith("https://") ? choice.modelId : null);
		if (!url) return null;
		// The catalog entry's projector downloads with its model (wllama-backend.ts).
		const projector = entry?.mmprojUrl && (!choice.customGgufUrl || choice.customGgufUrl === entry.ggufUrl) ? entry.mmprojUrl : null;
		const found = await Promise.all(wllamaDownloadUrls(url, projector).map((u) => isGgufCached(u)));
		if (found.every((f) => f === true)) return true;
		return found.some((f) => f === false) ? false : null;
	}
	try {
		const webllm = await import("@mlc-ai/web-llm");
		const mlcId = entry?.mlcModelId ?? choice.modelId;
		return await webllm.hasModelInCache(mlcId);
	} catch {
		return null;
	}
}
