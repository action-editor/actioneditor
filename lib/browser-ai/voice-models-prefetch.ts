/**
 * Download the on-device models once, ahead of use: Kokoro (AI voices, ~93 MB),
 * Chatterbox (voice cloning, ~1.4 GB) and video search's (the Vision Index's,
 * ~320 MB, and the meaning search model, ~330 MB), into the caches their loaders read, so the Director, the Voices
 * panel and Vision Index use them later without a wait. The first-use offer (editor/VoiceModelsOffer.tsx) starts it.
 *
 * In the Claude artifact the same fetches reach its bridge, which asks the
 * person to download the files from Hugging Face and add them, all in one round
 * (desktop/src/artifact/added-files.ts lists each group's files together).
 */

import { chatterboxHubUrls, kokoroHubUrls } from "./model-downloads";
import { cachedUrls, requestPersistentStorage } from "./model-storage";

const TRANSFORMERS_CACHE = "transformers-cache";
/** services/browser-vision-index/index.worker.ts CACHE_NAME. */
const VISION_INDEX_CACHE = "openreel-browser-ai-v1-vision-index";

export type VoiceModel = "kokoro" | "clone" | "vision";
export const VOICE_MODELS: readonly VoiceModel[] = ["kokoro", "clone", "vision"];

/** services/browser-text-embed/text-embed.worker.ts CACHE_NAME. */
const TEXT_EMBED_CACHE = "openreel-browser-ai-v1-text-embed";

/** Each file of a model and the cache its loader reads it from. */
export async function voiceModelFiles(model: VoiceModel): Promise<{ url: string; cache: string }[]> {
	if (model === "kokoro") return kokoroHubUrls().map((url) => ({ url, cache: TRANSFORMERS_CACHE }));
	if (model === "vision") {
		// Video search: what is in the picture (the Vision Index) and what a card means (the meaning model).
		const { VISION_INDEX_FILES } = await import("@/lib/source/vision/shared/models");
		const { MEANING_FILES, meaningFileUrl } = await import("@/lib/text-embed/shared/multilingual");
		return [
			...VISION_INDEX_FILES.map((f) => ({ url: f.url, cache: VISION_INDEX_CACHE })),
			...Object.values(MEANING_FILES).map((f) => ({ url: meaningFileUrl(f), cache: TEXT_EMBED_CACHE })),
		];
	}
	const { chatterboxBuildHere } = await import("@/lib/tts/chatterbox-client");
	return chatterboxHubUrls(await chatterboxBuildHere()).map((url) => ({ url, cache: TRANSFORMERS_CACHE }));
}

/** The files of `files` this browser lacks; null when a cache cannot be read. */
async function missingFiles(files: { url: string; cache: string }[]): Promise<{ url: string; cache: string }[] | null> {
	const have = new Map<string, Set<string>>();
	for (const name of new Set(files.map((f) => f.cache))) {
		const got = await cachedUrls(name, files.filter((f) => f.cache === name).map((f) => f.url));
		if (!got) return null;
		have.set(name, got);
	}
	return files.filter((f) => !have.get(f.cache)?.has(f.url));
}

/** Which of the models are already in this browser (null when the cache cannot be read). */
export async function voiceModelsPresent(): Promise<Record<VoiceModel, boolean> | null> {
	const out = {} as Record<VoiceModel, boolean>;
	for (const model of VOICE_MODELS) {
		const missing = await missingFiles(await voiceModelFiles(model));
		if (!missing) return null;
		out[model] = missing.length === 0;
	}
	return out;
}

/**
 * Fetch every missing file of `models` into its cache. `onProgress` gets the
 * share of files done (0–1).
 */
export async function prefetchVoiceModels(
	models: readonly VoiceModel[],
	opts: { onProgress?: (done: number) => void; signal?: AbortSignal } = {},
): Promise<void> {
	void requestPersistentStorage();
	const jobs: { url: string; cache: string }[] = [];
	for (const model of models) {
		const files = await voiceModelFiles(model);
		jobs.push(...((await missingFiles(files)) ?? files));
	}
	opts.onProgress?.(0);
	// All at once, so the Claude artifact's panel lists every file in one round; the hub
	// serves them in parallel on the website too.
	let finished = 0;
	await Promise.all(
		jobs.map(async ({ url, cache: name }) => {
			const cache = await caches.open(name);
			const res = await fetch(url, { signal: opts.signal });
			if (!res.ok || !res.body) throw new Error(`Could not download ${url.split("/").pop()} (${res.status})`);
			// The artifact's bridge keeps a hub file it was given in this cache already.
			if (await cache.match(url)) {
				// Not awaited: the bridge's answer can be a clone, and cancelling one
				// copy of a cloned body settles only once the other copy is cancelled too.
				void res.body.cancel().catch(() => {});
			} else {
				await cache.put(url, new Response(res.body, { headers: res.headers }));
			}
			opts.onProgress?.(++finished / jobs.length);
		}),
	);
	opts.onProgress?.(1);
}
