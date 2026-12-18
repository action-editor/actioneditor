/**
 * Captions in another language than the one spoken. The cues are translated a
 * sentence at a time (in this tab for a guest, through the server with this
 * tab as the fallback for an account), each sentence is shared back over the
 * cues it came from, and each cue's new words are timed inside the cue, so
 * word animations keep running (lib/caption/translation.ts). "Same as spoken"
 * (an empty language) leaves everything alone, as does a target that matches
 * the speech.
 */

import { type DownloadMode, isDownloadConsentError } from "@/lib/browser-ai/download-consent";
import { translateCaptionCues } from "@/lib/caption/translation";
import { detectScriptLang } from "@/lib/speech/script-lang";
import { translateLines } from "@/lib/translate/text";

/** A cue as either the typed `Subtitle` or the loose record the MCP ops build. */
export interface TranslatableCue {
	text?: unknown;
	words?: unknown;
	startTime?: unknown;
	endTime?: unknown;
	trackId?: unknown;
}

function cueText(cue: TranslatableCue): string {
	return typeof cue.text === "string" ? cue.text : "";
}

/** Whether a target language asks for anything: set, and not what is being said. */
export function captionsNeedTranslation(texts: readonly string[], language: string | null | undefined): boolean {
	const target = (language ?? "").split("-")[0].toLowerCase();
	if (!target) return false;
	const spoken = detectScriptLang(texts.join(" ")) || "en";
	return spoken !== target;
}

export async function translateSubtitles<T extends TranslatableCue>(
	cues: readonly T[],
	language: string | null | undefined,
	opts: {
		signal?: AbortSignal;
		onStatus?: (text: string) => void;
		download?: DownloadMode;
		/**
		 * A run a person is watching passes this: when the translation model is
		 * not downloaded (they said no, or nobody could be asked) the cues come
		 * back as spoken and this is told why, where before the whole caption
		 * run failed and added nothing. Without it the error is thrown, which is
		 * what an agent's job needs (it may be sent on to a cloud worker).
		 */
		onNotTranslated?: (reason: string) => void;
		/** The translator, when it is not the app's own (a test's stand-in). */
		translate?: (lines: string[]) => Promise<string[]>;
	} = {},
): Promise<T[]> {
	const texts = cues.map(cueText);
	if (!cues.length || !captionsNeedTranslation(texts, language)) return [...cues];
	const target = (language ?? "").split("-")[0].toLowerCase();
	const source = detectScriptLang(texts.join(" ")) || "en";
	let patches: Awaited<ReturnType<typeof translateCaptionCues>>;
	try {
		patches = await translateCaptionCues(
			cues.map((cue) => ({ text: cueText(cue), startTime: cue.startTime, endTime: cue.endTime, trackId: cue.trackId, words: cue.words })),
			opts.translate ?? ((lines) => translateLines(lines, target, { source, signal: opts.signal, onStatus: opts.onStatus, download: opts.download })),
		);
	} catch (err) {
		if (!opts.onNotTranslated || !isDownloadConsentError(err)) throw err;
		opts.onNotTranslated(err.message);
		return [...cues];
	}
	const out: T[] = [];
	cues.forEach((cue, i) => {
		const patch = patches[i];
		// Its share of the sentence came back empty: the cue next to it holds its time.
		if (patch === null) return;
		if (patch === undefined) {
			out.push(cue);
			return;
		}
		const { words: _words, ...rest } = cue;
		out.push({
			...rest,
			text: patch.text,
			...(patch.startTime !== undefined ? { startTime: patch.startTime } : {}),
			...(patch.endTime !== undefined ? { endTime: patch.endTime } : {}),
			...(patch.words ? { words: patch.words } : {}),
		} as T);
	});
	return out;
}
