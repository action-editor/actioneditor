/**
 * What a transcription says while Whisper loads in the tab.
 *
 * It said "Loading Whisper…" at 5% for as long as the load took: a moment when
 * the model was already loaded in the tab, seconds to read it from the
 * browser's cache, minutes for a browser's first download of several hundred
 * MB, with nothing to tell the three apart. The model is not downloaded again
 * for each job: the tab keeps it loaded until the browser AI manager frees it
 * or the page reloads, and transformers.js keeps its files in the browser's
 * Cache Storage ("transformers-cache", useBrowserCache in
 * public/cfs-web/cfs-web-ai-worker.js), so only the first load in a browser,
 * or one after the browser cleared that storage, downloads.
 *
 * transformers.js reports the same byte progress for a file read from that
 * cache as for one fetched from the network, so the cache is looked at once
 * before the load (whisperFilesCached) to say which it is, and the bytes are
 * shown as they arrive.
 */

/** Cache Storage name transformers.js keeps model files under (useBrowserCache). */
export const TRANSFORMERS_CACHE_NAME = "transformers-cache";

export interface WhisperLoadState {
	/** The model is already loaded in this tab: there is nothing to read. */
	inMemory: boolean;
	/** The model's files are in this browser's cache; null when that cannot be read. */
	cached: boolean | null;
	/** Bytes read so far over every file the load has started. */
	loadedBytes: number;
	/** Bytes of every file the load has started; grows as files start. */
	totalBytes: number | null;
}

export interface WhisperLoadReport {
	message: string;
	/** On the transcription's bar: the load spans 2 to 7, the media download starts at 8. */
	progress: number;
}

const LOAD_START = 2;
const LOAD_END = 7;

function mb(bytes: number): number {
	return Math.round(bytes / (1024 * 1024));
}

/**
 * The progress line for the load. `lastProgress` keeps the bar from moving
 * back when a new file starts and the total grows.
 */
export function whisperLoadReport(state: WhisperLoadState, lastProgress = LOAD_START): WhisperLoadReport {
	const floor = Math.max(LOAD_START, Math.min(LOAD_END, lastProgress));
	if (state.inMemory) {
		return { message: "Whisper is already loaded in this tab…", progress: LOAD_END };
	}
	const total = state.totalBytes && state.totalBytes > 0 ? state.totalBytes : null;
	const loaded = Math.max(0, state.loadedBytes);
	const share = total ? Math.min(1, loaded / total) : 0;
	const progress = Math.max(floor, Math.min(LOAD_END, LOAD_START + Math.floor(share * (LOAD_END - LOAD_START))));
	const bytes = total ? ` ${mb(loaded)} of ${mb(total)} MB` : loaded > 0 ? ` ${mb(loaded)} MB` : "";
	if (state.cached === true) {
		return { message: `Loading Whisper from this browser's cache…${bytes}`, progress };
	}
	if (state.cached === false) {
		return {
			message: `Downloading Whisper (first use in this browser; it is kept for next time)…${bytes}`,
			progress,
		};
	}
	return { message: `Loading Whisper…${bytes}`, progress };
}

/**
 * Whether the cache holds model files of this repo. Its keys are the files'
 * Hugging Face URLs (…/<repo>/resolve/<rev>/onnx/<file>.onnx). One weights
 * file is enough to call it cached: a load that needs another (a different
 * device's weights) still shows its bytes as they arrive.
 */
export function whisperFilesCached(cacheKeys: readonly string[], repo: string): boolean {
	const marker = `/${repo}/`;
	return cacheKeys.some((key) => key.includes(marker) && /\.onnx(?:$|[?#])/.test(key));
}

/** One file's progress event from the speech bridge (`__CFS_subscribeAiProgress`). */
export interface SpeechProgressEvent {
	type?: string;
	stage?: string;
	file?: string;
	loaded?: number;
	total?: number;
	status?: string;
}

/**
 * Sums a load's per-file progress events into bytes read and bytes known,
 * keeping only the given stage ("stt" for Whisper).
 */
export function createStageByteCounter(stage: string): {
	add(event: SpeechProgressEvent): boolean;
	totals(): { loadedBytes: number; totalBytes: number | null };
} {
	const files = new Map<string, { loaded: number; total: number }>();
	return {
		/** True when the event was this stage's and changed the counts. */
		add(event) {
			if (event.type !== "progress" || event.stage !== stage) return false;
			const key = event.file || "model";
			const cur = files.get(key) ?? { loaded: 0, total: 0 };
			const before = `${cur.loaded}/${cur.total}`;
			if (typeof event.total === "number" && Number.isFinite(event.total) && event.total > 0) cur.total = event.total;
			if (typeof event.loaded === "number" && Number.isFinite(event.loaded) && event.loaded >= 0) cur.loaded = event.loaded;
			if (event.status === "done" && cur.total > 0) cur.loaded = cur.total;
			files.set(key, cur);
			return `${cur.loaded}/${cur.total}` !== before;
		},
		totals() {
			let loadedBytes = 0;
			let totalBytes = 0;
			for (const f of files.values()) {
				loadedBytes += f.loaded;
				totalBytes += f.total;
			}
			return { loadedBytes, totalBytes: totalBytes > 0 ? totalBytes : null };
		},
	};
}
