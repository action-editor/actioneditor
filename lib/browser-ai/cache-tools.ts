/**
 * Model cache housekeeping for the status panel: how much the origin holds,
 * whether it is persistent, and one button to clear every model cache. The
 * reads (room left, a model's files present) live in model-storage.ts and
 * are passed on from here.
 */

import { tellModelFilesCleared } from "./model-storage";

/** Caches SD-Turbo and the in-tab image-to-video model filled before their removal (2026-11-21). */
export const RETIRED_IMAGE_CACHES = ["web-txt2img-v1", "openreel-browser-ai-v1-i2v"] as const;

/** Clear every model cache this origin holds: Cache Storage plus the ORT track caches. */
export async function purgeModelCaches(): Promise<{ cleared: string[] }> {
	const cleared: string[] = [];
	try {
		if (typeof caches !== "undefined") {
			for (const name of await caches.keys()) {
				if (await caches.delete(name)) cleared.push(name);
			}
		}
	} catch {
		/* ignore */
	}
	// wllama keeps its GGUFs in OPFS under `cache/` (see isGgufCached). A file a
	// worker holds open stays; the rest goes.
	try {
		if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
			const root = await navigator.storage.getDirectory();
			const dir = await root.getDirectoryHandle("cache", { create: false }).catch(() => null);
			if (dir) {
				// TS's DOM lib has no async iteration on a directory handle yet.
				for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) {
					await dir.removeEntry(name).catch(() => {});
				}
				cleared.push("wllama");
			}
		}
	} catch {
		/* no OPFS */
	}
	try {
		const cache = await import("../../packages/actioneditor-editor/services/browser-ai/model-cache");
		await cache.purgeTrackCache("talking-portrait").catch(() => {});
		cleared.push("talking-portrait");
	} catch {
		/* not in this bundle */
	}
	// SD-Turbo was removed 2026-11-21. A browser that used it still holds about
	// 2.4 GB of its files in these two caches; nothing reads them any more.
	for (const name of RETIRED_IMAGE_CACHES) {
		try {
			if (typeof caches !== "undefined" && (await caches.delete(name))) cleared.push(name);
		} catch {
			/* no Cache Storage here */
		}
	}
	tellModelFilesCleared();
	return { cleared };
}

// ─── What this browser holds, and whether a model's files are here ──────────
// In model-storage.ts, which imports none of the generators the purge above
// clears, so a small bundle that asks about a download stays small.
export {
	areUrlsCached,
	ggufFileUrls,
	hasRoomFor,
	isGgufCached,
	isLlmCached,
	readStorageReport,
	requestPersistentStorage,
	type StorageReport,
	wllamaDownloadUrls,
} from "./model-storage";
