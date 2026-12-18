/**
 * Why the speech model (Whisper) did not load, in words a person can act on.
 *
 * Captions and transcripts used to say "None of those clips had audio that
 * could be decoded." when the model itself never loaded: no connection, no
 * room in the browser, a download someone said no to. A load failure is now
 * its own error, told apart from audio that would not decode and from audio
 * with no speech in it. Pure, so the words are tested on Node.
 *
 * Every message of a load failure keeps "speech model failed to load": the
 * fleet's capability check (lib/fleet/capability-outcome.ts) reads a box's
 * Whisper failures by those words.
 */

import { downloadConsentDeclined } from "../browser-ai/download-consent";
import { WHISPER_DOWNLOAD_LABEL } from "../browser-ai/model-downloads";

export type SpeechLoadReason = "declined" | "not-downloaded" | "offline" | "no-space" | "cancelled" | "failed";

const FAILED = "The speech model failed to load";

export class SpeechModelLoadError extends Error {
	override readonly name = "SpeechModelLoadError";
	readonly reason: SpeechLoadReason;
	constructor(reason: SpeechLoadReason, message: string) {
		super(message);
		this.reason = reason;
	}
}

function errText(err: unknown): string {
	if (err instanceof Error) return `${err.name} ${err.message}`;
	return String(err ?? "");
}

function browserOnline(): boolean | null {
	return typeof navigator !== "undefined" && typeof navigator.onLine === "boolean" ? navigator.onLine : null;
}

/**
 * A no to Whisper's download (true), Whisper not here for work that may not
 * ask (false), or null: no download error at all, or one about another model
 * (a caption run's translation model), which is not the speech model failing.
 * The label is read from the error, or from its words once it crossed tabs.
 */
function whisperConsent(err: unknown): boolean | null {
	const declined = downloadConsentDeclined(err);
	if (declined === null) return null;
	const label = (err as { label?: unknown }).label;
	const named = typeof label === "string" ? label : err instanceof Error ? err.message : "";
	return named.startsWith(WHISPER_DOWNLOAD_LABEL) ? declined : null;
}

/** The error's own words without a "failed to load" a wrapper already put in front. */
function detailOf(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err ?? "");
	// The bridge's own "STT engine not loaded. Ensure Whisper scripts are loaded." says nothing a person can use.
	if (/^STT engine (?:not loaded|failed to load)/i.test(message)) return "";
	return message
		.replace(/^(?:Timestamped )?speech model failed to load:?\s*/i, "")
		.replace(/^The speech model failed to load[.:]?\s*/i, "")
		.replace(/[.\s]+$/, "")
		.trim();
}

/** Why a speech model load failed. `online` is the browser's word; left out, it is asked. */
export function speechLoadReason(err: unknown, online: boolean | null = browserOnline()): SpeechLoadReason {
	const declined = whisperConsent(err);
	if (declined === true) return "declined";
	if (declined === false) return "not-downloaded";
	if (err instanceof SpeechModelLoadError) return err.reason;
	const text = errText(err);
	// The words of speechLoadMessage are read too: from another tab only they come back.
	if (/QuotaExceeded|quota|no space|not enough space|no room left|out of (?:disk|storage) space|disk is full|ENOSPC/i.test(text)) {
		return "no-space";
	}
	if (/\bStopped\b|AbortError|\baborted\b|cancell?ed/i.test(text)) return "cancelled";
	if (online === false) return "offline";
	if (
		/Failed to fetch|NetworkError|network error|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|Load failed|HTTP 5\d\d|timed out|could not be downloaded/i.test(
			text,
		)
	) {
		return "offline";
	}
	return "failed";
}

/** What to tell the person for a load that failed for `reason`, with what to do next. */
export function speechLoadMessage(reason: SpeechLoadReason, detail = "", sizeWords: string | null = null): string {
	const size = sizeWords ? ` (${sizeWords})` : "";
	switch (reason) {
		case "declined":
			return `The speech model was not downloaded${size}, so nothing was transcribed. Try again and choose Download to run it in this browser.`;
		case "not-downloaded":
			return `The speech model is not downloaded in this browser yet${size}. Make captions once in the open editor to download it, then try again.`;
		case "offline":
			return `${FAILED}. It could not be downloaded. Check the internet connection, then try again.`;
		case "no-space":
			return `${FAILED}. This browser has no room left to save it. Free some disk space, then try again.`;
		case "cancelled":
			return `${FAILED}. Its download was stopped. Try again to finish it.`;
		default:
			return detail ? `${FAILED}: ${detail}. Reload the page, then try again.` : `${FAILED}. Reload the page, then try again.`;
	}
}

/**
 * Whether `err` says the speech model did not load (a no to its download
 * included), as opposed to one clip's audio failing. Also true once the error
 * crossed from the tab that holds the model, where only its words survive.
 */
export function isSpeechModelLoadError(err: unknown): boolean {
	if (whisperConsent(err) !== null) return true;
	if (err instanceof SpeechModelLoadError) return true;
	if (!(err instanceof Error)) return false;
	return err.name === "SpeechModelLoadError" || /speech model failed to load|STT engine (?:not loaded|failed to load)/i.test(err.message);
}

/**
 * The words for a speech model load failure, or null when `err` is something
 * else (bad audio, a transcription that failed after the model loaded).
 */
export function speechModelFailure(
	err: unknown,
	opts: { online?: boolean | null; sizeWords?: string | null } = {},
): { reason: SpeechLoadReason; message: string } | null {
	if (!isSpeechModelLoadError(err)) return null;
	const reason = speechLoadReason(err, opts.online === undefined ? browserOnline() : opts.online);
	// A no to the download names the size in its words: "(about 562 MB)".
	const sizeFromError = err instanceof Error ? (err.message.match(/\((about [^)]+)\)/)?.[1] ?? null) : null;
	return { reason, message: speechLoadMessage(reason, detailOf(err), opts.sizeWords ?? sizeFromError) };
}

/**
 * A load failure as a SpeechModelLoadError with its reason in its words. A no
 * to the download (DownloadConsentError) passes through unchanged, so the
 * question's own handling still knows it.
 */
export function toSpeechModelLoadError(err: unknown, online: boolean | null = browserOnline()): Error {
	if (downloadConsentDeclined(err) !== null) return err as Error;
	if (err instanceof SpeechModelLoadError) return err;
	const reason = speechLoadReason(err, online);
	const out = new SpeechModelLoadError(reason, speechLoadMessage(reason, detailOf(err)));
	(out as { cause?: unknown }).cause = err;
	return out;
}
