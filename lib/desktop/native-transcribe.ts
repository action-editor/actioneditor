/**
 * Captions through the desktop app's native programs, for the editor's
 * transcription of a source file (lib/transcript/browser.ts) and of audio it
 * already holds (generateSTT in lib/editor/service-bridge.ts). Only when the
 * editor host lets captions run on this computer (lib/desktop/machine-programs.ts).
 *
 * The media is fetched as the tab would fetch it and sent whole to the app's
 * local captions address; FFmpeg and whisper.cpp do the rest and the words
 * come back with their times. Answers null whenever this cannot be done (not
 * the desktop app, programs or model missing, the request failed), so the
 * caller carries on with Whisper in the tab. A cancel is the one failure that
 * is thrown (as an AbortError, like the tab's own).
 */
import { machineStt } from "./machine-programs";
import { isMachineUnavailable, machineCouldNot } from "./machine-fallback";

interface NativeWord {
	text: string;
	start: number;
	end: number;
}

export interface NativeTranscript {
	model: string;
	language: string;
	text: string;
	words: NativeWord[];
	duration_sec: number | null;
}

export interface NativeTranscribeParams {
	url: string;
	/** The spoken language ("es", "ja") when the caller knows it; otherwise whisper.cpp names the one it hears. */
	language?: string | null;
	signal?: AbortSignal;
	onProgress?: (p: { phase: "fetching" | "transcribing"; loadedBytes?: number; totalBytes?: number | null }) => void;
}

function stopped(signal?: AbortSignal): boolean {
	return signal?.aborted === true;
}

let captionsReady = false;

/**
 * Whether captions will be made by the desktop app's own program with a model
 * that is already on this computer: no download, nothing run in the window.
 * False in a browser, and in the app when the program or its model is
 * missing (captions then run in the window, as in a browser). A yes is
 * remembered for the page; a no is asked again.
 */
export async function desktopCaptionsReady(): Promise<boolean> {
	if (captionsReady) return true;
	const stt = machineStt();
	if (!stt) return false;
	try {
		captionsReady = (await stt.endpoint()).ok === true;
	} catch {
		captionsReady = false;
	}
	return captionsReady;
}

export async function transcribeWithDesktop(params: NativeTranscribeParams): Promise<NativeTranscript | null> {
	if (!machineStt()) return null;
	const { url, signal, onProgress, language } = params;
	return viaDesktop(signal, language, async () => {
		onProgress?.({ phase: "fetching", loadedBytes: 0, totalBytes: null });
		const media = await fetch(url, { signal });
		if (!media.ok) throw new Error(`Fetch failed: ${media.status}`);
		const blob = await media.blob();
		onProgress?.({ phase: "fetching", loadedBytes: blob.size, totalBytes: blob.size });
		onProgress?.({ phase: "transcribing" });
		return blob;
	});
}

/**
 * The same hand-off for audio the editor already holds (a rendered track, a
 * dictation take, a voiceover): everything that listens through
 * `generateSTT` (lib/editor/service-bridge.ts). Null as above.
 */
export async function transcribeBlobWithDesktop(blob: Blob, signal?: AbortSignal, language?: string | null): Promise<NativeTranscript | null> {
	if (!machineStt()) return null;
	return viaDesktop(signal, language, async () => blob);
}

/** Asks for the app's captions address first, so nothing is fetched when the program or its model is missing. */
async function viaDesktop(signal: AbortSignal | undefined, language: string | null | undefined, media: () => Promise<Blob>): Promise<NativeTranscript | null> {
	const stt = machineStt();
	if (!stt) return null;
	try {
		const endpoint = await stt.endpoint();
		if (!endpoint.ok) {
			// Throws unless the person lets the browser take over (Settings → AI Models).
			machineCouldNot("captions", endpoint.error);
			return null;
		}
		const blob = await media();
		const code = language?.trim().toLowerCase().split(/[-_]/)[0];
		const res = await fetch(code ? `${endpoint.url}?language=${encodeURIComponent(code)}` : endpoint.url, {
			method: "POST",
			headers: { authorization: `Bearer ${endpoint.key}`, "content-type": "application/octet-stream" },
			body: blob,
			signal,
		});
		if (!res.ok) throw new Error(`the captions program answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
		const data = (await res.json()) as Partial<NativeTranscript>;
		const words = Array.isArray(data.words)
			? data.words.filter((w): w is NativeWord => !!w && typeof w.text === "string" && Number.isFinite(w.start) && Number.isFinite(w.end))
			: [];
		return {
			model: typeof data.model === "string" ? data.model : endpoint.model,
			language: typeof data.language === "string" && data.language ? data.language : code || "en",
			text: typeof data.text === "string" ? data.text : words.map((w) => w.text).join(" "),
			words,
			duration_sec: typeof data.duration_sec === "number" ? data.duration_sec : null,
		};
	} catch (err) {
		if (stopped(signal)) {
			// The same error the tab's own transcription raises when it is cancelled.
			if (typeof DOMException !== "undefined") throw new DOMException("Transcription cancelled", "AbortError");
			const cancelled = new Error("Transcription cancelled");
			cancelled.name = "AbortError";
			throw cancelled;
		}
		if (isMachineUnavailable(err)) throw err;
		machineCouldNot("captions", err instanceof Error ? err.message : String(err));
		return null;
	}
}
