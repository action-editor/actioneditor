/**
 * The download question for Whisper and Kokoro, asked where the person is:
 * before a caption, transcript, dictation or voiceover reaches the speech
 * bridge, so the question shows in the tab that asked and not in the tab of
 * this browser that happens to hold the model. The families' own loads check
 * again without asking (families/speech.ts), so a path that does not come
 * through here downloads nothing nobody agreed to.
 *
 * "ask" for work a person started; "never" for background work, which then
 * uses the model only when it is here already; "granted" when the person
 * agreed on a screen of the caller's own (the transcribe button's notice).
 * Hidden editor sessions never ask and boxes never wait: download-consent.ts.
 */

import { checkDownload, type DownloadMode } from "./download-consent";
import { KOKORO_PURPOSE, kokoroDownloadTarget, WHISPER_PURPOSE, whisperDownloadTarget } from "./model-downloads";

export interface SpeechDownloadOptions {
	mode?: DownloadMode;
	purpose?: string;
	signal?: AbortSignal;
	/** Called once the question is on screen. */
	onAsk?: () => void;
}

type SpeechWindow = { __CFS_aiLoaded?: () => { tts?: boolean; stt?: boolean } };

/**
 * Resolve when `kind`'s model may load in this browser: it is in memory here,
 * its files are here, or the person said yes. Throws DownloadConsentError
 * otherwise (a no, or background work for a model that is not here).
 */
export async function checkSpeechDownload(kind: "tts" | "stt", opts: SpeechDownloadOptions = {}): Promise<void> {
	if (typeof window === "undefined") return;
	try {
		if ((window as unknown as SpeechWindow).__CFS_aiLoaded?.()[kind] === true) return;
	} catch {
		/* an old bridge: look at the files */
	}
	// The Claude artifact carries its Whisper (scripts/artifact/build.mjs): nothing downloads.
	if (kind === "stt") {
		const { isClaudeArtifact } = await import("@/lib/llm/backends/claude-plan-backend");
		if (isClaudeArtifact()) return;
	}
	const { speechVariantFor } = await import("./families/speech");
	const target = kind === "tts" ? kokoroDownloadTarget() : whisperDownloadTarget(await speechVariantFor("stt"));
	await checkDownload(target, {
		mode: opts.mode ?? "ask",
		purpose: opts.purpose ?? (kind === "tts" ? KOKORO_PURPOSE : WHISPER_PURPOSE),
		signal: opts.signal,
		onAsk: opts.onAsk,
	});
}
