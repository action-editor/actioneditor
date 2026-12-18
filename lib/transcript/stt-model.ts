import { downloadConsentDeclined, isDownloadConsentError } from "../browser-ai/download-consent";
import { isSpeechModelLoadError } from "../speech/model-errors";

/**
 * Whisper STT model ids recorded on transcripts. Runtime selection lives in
 * public/cfs-web/stt-model.js (the worker / main-thread loader); keep these
 * string constants in lockstep with that file.
 */
export const STT_TINY_REPO = "Xenova/whisper-tiny.en";
export const STT_SMALL_REPO = "onnx-community/whisper-small_timestamped";
/** English-only; transcripts made before the multilingual switch name it. */
export const STT_SMALL_EN_REPO = "onnx-community/whisper-small.en_timestamped";
export const STT_WORKER_REPO = STT_SMALL_REPO;

/**
 * The language a Kokoro voice speaks, as Whisper's code: its first letter
 * (af_heart is American English, zm_yunxi Mandarin). Null for any other voice,
 * which leaves Whisper to name what it hears.
 */
export function sttLanguageForVoice(voiceId: string | null | undefined): string | null {
	const m = /^([abefhijpz])[fm]_/.exec(String(voiceId ?? ""));
	if (!m) return null;
	return ({ a: "en", b: "en", e: "es", f: "fr", h: "hi", i: "it", j: "ja", p: "pt", z: "zh" } as const)[
		m[1] as "a" | "b" | "e" | "f" | "h" | "i" | "j" | "p" | "z"
	];
}

/**
 * True when a stored transcript was produced by tiny.en. A missing model field
 * is treated as tiny: that was the only engine until the worker GPU path.
 */
export function isTinyTranscriptModel(model: unknown): boolean {
	if (typeof model !== "string" || !model.trim()) return true;
	return model === STT_TINY_REPO;
}

/**
 * A local transcription failure that the cloud can finish. Bad arguments and
 * an explicit cancel stay in the tab.
 */
export function localFailureGoesToCloud(message: string): boolean {
	if (/is required\b/i.test(message)) return false;
	// A person's no to the model's download is an answer, not a failure: the
	// cloud does not take the work over unasked. (A model that is not here for
	// background work, where nobody was asked, still may go to the cloud.)
	if (downloadConsentDeclined(new Error(message)) === true) return false;
	if (/The speech model was not downloaded\b/i.test(message)) return false;
	if (/\bnot found\b/i.test(message)) return false;
	if (/cancelled by user/i.test(message)) return false;
	return message.trim().length > 0;
}

/** @deprecated Use localFailureGoesToCloud. Kept for existing call sites. */
export function needsCloudStt(message: string): boolean {
	return localFailureGoesToCloud(message);
}

type SttWindow = {
	__CFS_sttGenerate?: unknown;
	__CFS_sttModelId?: string;
	__CFS_preloadAi?: (kind: "stt") => Promise<{ ok?: boolean; model?: string } | undefined>;
};

/**
 * Have the timestamped model loaded before a transcript starts. The bridge
 * script defines __CFS_sttGenerate as it loads, but __CFS_sttModelId is set only
 * once the model itself has loaded, so reading the id after the script alone
 * failed the first transcript on every fresh page and passed on the retry. An
 * engine with no preload (an API url, the extension) has no model id to read.
 */
export async function ensureTimestampedStt(w: SttWindow, loadScripts: () => Promise<void>): Promise<void> {
	// Every failure names its step. Two fresh-page failures on a 3060 editor
	// (2026-11-27) said only "failed to load", which fit both the first and the
	// last check here, and the box keeps no page console to tell them apart.
	if (!w.__CFS_sttGenerate) await loadScripts();
	if (!w.__CFS_sttGenerate) {
		throw new Error("Timestamped speech model failed to load: the speech scripts did not load on this page");
	}
	if (!w.__CFS_preloadAi) return;
	let result: { ok?: boolean; model?: string } | undefined;
	try {
		result = await w.__CFS_preloadAi("stt");
	} catch (e) {
		// A no to the download, and a load failure already said in plain words
		// (lib/speech/model-errors.ts), go up as they are: the caller words them.
		if (e instanceof Error && (isDownloadConsentError(e) || isSpeechModelLoadError(e))) throw e;
		throw new Error(`Timestamped speech model failed to load: ${describeLoadError(e)}`);
	}
	const model = result?.model ?? w.__CFS_sttModelId;
	if (!result?.ok || isTinyTranscriptModel(model)) {
		throw new Error(
			`Timestamped speech model failed to load: the preload answered ok=${String(result?.ok)} model=${typeof model === "string" && model ? model : "none"}`,
		);
	}
}

/**
 * Words for whatever a model load threw. ONNX Runtime's wasm can throw a bare
 * number (an error code) or an Error with an empty message, which used to
 * leave nothing after "failed to load:".
 */
export function describeLoadError(e: unknown): string {
	if (e instanceof Error) {
		const message = e.message.trim();
		return message || `${e.name || "Error"} with no message`;
	}
	if (typeof e === "number") return `error code ${e}`;
	const text = String(e).trim();
	return text || "an empty error";
}

/** Model the in-browser engine actually loaded, or tiny if STT is not up yet. */
export function loadedSttModelId(): string {
	if (typeof window === "undefined") return STT_TINY_REPO;
	const id = (window as unknown as { __CFS_sttModelId?: string }).__CFS_sttModelId;
	return typeof id === "string" && id.trim() ? id : STT_TINY_REPO;
}
