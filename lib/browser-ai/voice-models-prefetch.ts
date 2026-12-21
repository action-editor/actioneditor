/**
 * Download the on-device models once, ahead of use: Kokoro (AI voices, ~93 MB),
 * Chatterbox (voice cloning, ~1.4 GB) and the Vision Index's (video search,
 * ~320 MB), into the caches their loaders read, so the Director, the Voices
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

function cacheFor(model: VoiceModel): string {
	return model === "vision" ? VISION_INDEX_CACHE : TRANSFORMERS_CACHE;
}

export async function voiceModelUrls(model: VoiceModel): Promise<string[]> {
	if (model === "kokoro") return kokoroHubUrls();
	if (model === "vision") return (await import("@/lib/source/vision/shared/models")).VISION_INDEX_FILES.map((f) => f.url);
	const { chatterboxBuildHere } = await import("@/lib/tts/chatterbox-client");
	return chatterboxHubUrls(await chatterboxBuildHere());
}

/** Which of the models are already in this browser (null when the cache cannot be read). */
export async function voiceModelsPresent(): Promise<Record<VoiceModel, boolean> | null> {
	const out = {} as Record<VoiceModel, boolean>;
	for (const model of VOICE_MODELS) {
		const urls = await voiceModelUrls(model);
		const have = await cachedUrls(cacheFor(model), urls);
		if (!have) return null;
		out[model] = urls.every((u) => have.has(u));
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
		const urls = await voiceModelUrls(model);
		const have = (await cachedUrls(cacheFor(model), urls)) ?? new Set<string>();
		for (const url of urls) if (!have.has(url)) jobs.push({ url, cache: cacheFor(model) });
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
