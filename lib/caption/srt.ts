/**
 * caption-srt.ts — Shared (isomorphic) helpers for ShotStack rich-caption SRTs.
 *
 * ShotStack `rich-caption` assets require a `src` pointing to a subtitle file
 * (.srt/.vtt/.ttml) — they do NOT consume an inline `words[]` array. We:
 *   1. Generate a per-word SRT from caption word timings (`wordsToSrtPerWord`).
 *   2. Upload it to HighLevel and use the permanent URL as the asset `src`.
 *   3. Keep the word/style data for editor round-trip in an inert merge field
 *      (`__CFS_CAPTION_<trackIndex>_<clipIndex>`) whose `find` key is never
 *      referenced as a `{{placeholder}}`, so ShotStack ignores it at render.
 *
 * This module must stay browser-safe (no Node-only APIs) — it is imported by
 * the converter (client + server), the editor host (browser), and the
 * server-side save sync.
 */

export interface CaptionWord {
	text: string;
	/** Seconds, relative to the caption clip start. */
	start: number;
	/** Seconds, relative to the caption clip start. */
	end: number;
}

/** One of the editor's subtitles in a caption clip, as the save wrote it. */
export interface CaptionCueSpan {
	/** Seconds, relative to the caption clip start. */
	start: number;
	/** Seconds, relative to the caption clip start. */
	end: number;
	/** How many entries of `words` the subtitle holds, in order. */
	words: number;
}

/** Round-trip metadata stored in an inert `__CFS_CAPTION_*` merge field. */
export interface CaptionMergeMeta {
	words?: CaptionWord[];
	/**
	 * The editor's subtitles in this clip, in order. A subtitle with no word
	 * timings (an SRT or VTT cue, a typed caption) is saved as one entry of
	 * `words` holding its text. Without this the open splits `words` into
	 * subtitles of wordsPerLine × lines entries, so those cues came back joined.
	 */
	cues?: CaptionCueSpan[];
	animationStyle?: string;
	captionStyle?: unknown;
	/** Hash of the words used to build the SRT — drives upload de-duplication. */
	srtHash?: string;
	/** Permanent SRT URL once uploaded (mirrors asset.src for resilience). */
	srtUrl?: string;
}

/** Prefix for inert caption-metadata merge fields. */
export const CAPTION_META_PREFIX = "__CFS_CAPTION_";

/** Prefix for the human-visible SRT URL fallback merge fields. */
export const CAPTION_SRT_PREFIX = "CAPTION_SRT_";

/** Prefix for inert narration-metadata merge fields (round-trip for TTS). */
export const NARRATION_META_PREFIX = "__CFS_NARRATION_";

/**
 * Round-trip metadata for a narration clip whose ShotStack `text-to-speech`
 * asset has been swapped to a hosted `audio` asset. Stored in an inert
 * `__CFS_NARRATION_<trackIndex>_<clipIndex>` merge field so the editor can
 * re-hydrate it as an editable TTS clip, and saves can de-dupe by `hash`.
 */
export interface NarrationMergeMeta {
	/** Original TTS script. */
	text: string;
	/** Original ShotStack cloud voice name (e.g. "Amy"), if any. */
	voice?: string;
	/** Kokoro voice id used for in-browser synthesis (e.g. "af_heart"). */
	localVoice?: string;
	/** Synthesis speed (1 = normal). */
	speed?: number;
	/** Dedupe key — hash of text + resolved voice + speed. */
	hash?: string;
	/** Permanent hosted audio URL (mirrors asset.src for resilience). */
	audioUrl?: string;
	/** Word timings derived from the same synthesis that produced the audio. */
	words?: CaptionWord[];
}

/** Build the inert merge `find` key for a caption clip at [trackIndex][clipIndex]. */
export function captionMetaKey(trackIndex: number, clipIndex: number): string {
	return `${CAPTION_META_PREFIX}${trackIndex}_${clipIndex}`;
}

/** The clip a `__CFS_CAPTION_<track>_<clip>` key names, or null for any other key. */
export function captionMetaPosition(key: unknown): { trackIndex: number; clipIndex: number } | null {
	const match = typeof key === "string" ? /^__CFS_CAPTION_(\d+)_(\d+)$/.exec(key) : null;
	return match ? { trackIndex: Number(match[1]), clipIndex: Number(match[2]) } : null;
}

/** The clip a `__CFS_NARRATION_<track>_<clip>` key names, or null for any other key. */
export function narrationMetaPosition(key: unknown): { trackIndex: number; clipIndex: number } | null {
	const match = typeof key === "string" ? /^__CFS_NARRATION_(\d+)_(\d+)$/.exec(key) : null;
	return match ? { trackIndex: Number(match[1]), clipIndex: Number(match[2]) } : null;
}

/** Build the inert merge `find` key for a narration clip at [trackIndex][clipIndex]. */
export function narrationMetaKey(trackIndex: number, clipIndex: number): string {
	return `${NARRATION_META_PREFIX}${trackIndex}_${clipIndex}`;
}

interface MergeEntry {
	find: string;
	replace: unknown;
}

function getMergeArray(edit: unknown): MergeEntry[] | null {
	if (!edit || typeof edit !== "object") return null;
	const merge = (edit as { merge?: unknown }).merge;
	return Array.isArray(merge) ? (merge as MergeEntry[]) : null;
}

/**
 * Read + JSON-parse caption round-trip metadata for a clip, or null if absent.
 * Replace is stored as a JSON string so the merge type stays `string`.
 */
export function readCaptionMeta(
	edit: unknown,
	trackIndex: number,
	clipIndex: number,
): CaptionMergeMeta | null {
	const merge = getMergeArray(edit);
	if (!merge) return null;
	const key = captionMetaKey(trackIndex, clipIndex);
	const entry = merge.find((m) => m && m.find === key);
	if (!entry) return null;
	if (typeof entry.replace === "string") {
		try {
			return JSON.parse(entry.replace) as CaptionMergeMeta;
		} catch {
			return null;
		}
	}
	if (entry.replace && typeof entry.replace === "object") {
		return entry.replace as CaptionMergeMeta;
	}
	return null;
}

/**
 * The subtitles a caption clip was saved with, or null when the metadata names
 * none or they do not account for exactly `wordCount` entries of its words (a
 * writer that changed the words without them).
 */
export function savedCaptionCues(meta: CaptionMergeMeta | null | undefined, wordCount: number): CaptionCueSpan[] | null {
	const cues = meta?.cues;
	if (!Array.isArray(cues) || cues.length === 0) return null;
	let total = 0;
	for (const cue of cues) {
		if (!cue || !Number.isInteger(cue.words) || cue.words < 1) return null;
		if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end < cue.start) return null;
		total += cue.words;
	}
	return total === wordCount ? cues : null;
}

/**
 * The cues of a caption saved before the save wrote `cues`, when every entry of
 * its words holds more than one word: each entry is then a cue the save stored
 * whole (an SRT or typed caption, saved that way since 4d4d961e6), so each comes
 * back as one subtitle with its own span. A transcript's word timings are one
 * word an entry and get null, so the open groups them as it always has.
 */
export function cuesFromWholeCueRows(
	meta: CaptionMergeMeta | null | undefined,
	rows: ReadonlyArray<{ text: string; start?: number; end?: number }>,
): CaptionCueSpan[] | null {
	if (Array.isArray(meta?.cues) || rows.length < 2) return null;
	if (!rows.every((row) => typeof row.text === "string" && /\S\s+\S/.test(row.text.trim()))) return null;
	return rows.map((row) => ({ start: row.start ?? 0, end: Math.max(row.start ?? 0, row.end ?? 0), words: 1 }));
}

/**
 * Write (upsert) caption round-trip metadata for a clip into `edit.merge`,
 * creating the merge array if needed. Replace is JSON-stringified.
 */
export function writeCaptionMeta(
	edit: { merge?: Array<{ find: string; replace: unknown }> },
	trackIndex: number,
	clipIndex: number,
	meta: CaptionMergeMeta,
): void {
	if (!Array.isArray(edit.merge)) edit.merge = [];
	const key = captionMetaKey(trackIndex, clipIndex);
	const replace = JSON.stringify(meta);
	const existing = edit.merge.find((m) => m && m.find === key);
	if (existing) {
		existing.replace = replace;
	} else {
		edit.merge.push({ find: key, replace });
	}
}

/**
 * Read + JSON-parse narration round-trip metadata for a clip, or null if absent.
 */
export function readNarrationMeta(
	edit: unknown,
	trackIndex: number,
	clipIndex: number,
): NarrationMergeMeta | null {
	const merge = getMergeArray(edit);
	if (!merge) return null;
	const key = narrationMetaKey(trackIndex, clipIndex);
	const entry = merge.find((m) => m && m.find === key);
	if (!entry) return null;
	if (typeof entry.replace === "string") {
		try {
			return JSON.parse(entry.replace) as NarrationMergeMeta;
		} catch {
			return null;
		}
	}
	if (entry.replace && typeof entry.replace === "object") {
		return entry.replace as NarrationMergeMeta;
	}
	return null;
}

/**
 * Write (upsert) narration round-trip metadata for a clip into `edit.merge`.
 * Replace is JSON-stringified so the merge type stays `string`.
 */
export function writeNarrationMeta(
	edit: { merge?: Array<{ find: string; replace: unknown }> },
	trackIndex: number,
	clipIndex: number,
	meta: NarrationMergeMeta,
): void {
	if (!Array.isArray(edit.merge)) edit.merge = [];
	const key = narrationMetaKey(trackIndex, clipIndex);
	const replace = JSON.stringify(meta);
	const existing = edit.merge.find((m) => m && m.find === key);
	if (existing) {
		existing.replace = replace;
	} else {
		edit.merge.push({ find: key, replace });
	}
}

/**
 * A track's clips were spliced (`removed` taken out at `clipIndex`, `added` put
 * in): what `edit.merge` keeps for a caption or a narration by its place goes
 * with a clip taken out, and moves with the clips after it.
 */
export function spliceClipMeta(edit: unknown, trackIndex: number, clipIndex: number, removed: number, added: number): void {
	const merge = getMergeArray(edit);
	if (!merge) return;
	for (const [positionOf, keyFor] of [[captionMetaPosition, captionMetaKey], [narrationMetaPosition, narrationMetaKey]] as const) {
		for (let i = merge.length - 1; i >= 0; i--) {
			const at = positionOf(merge[i]?.find);
			if (at?.trackIndex !== trackIndex || at.clipIndex < clipIndex) continue;
			if (at.clipIndex < clipIndex + removed) merge.splice(i, 1);
			else merge[i] = { ...merge[i], find: keyFor(trackIndex, at.clipIndex + added - removed) };
		}
	}
}

/**
 * Stable dedupe hash for a narration clip: text + resolved voice + speed.
 * Drives both the audio filename and re-synthesis avoidance on re-save.
 */
export function hashNarration(text: string, voice: string, speed?: number): string {
	const canonical = `${(text ?? "").trim()}|${voice ?? ""}|${Math.round((Number(speed) || 1) * 100)}`;
	return hashString(canonical);
}

/**
 * Map a ShotStack cloud voice name to a Kokoro voice id when possible. Kokoro
 * ids look like `xx_name` (e.g. `af_heart`); non-Kokoro names (e.g. `Amy`) have
 * no equivalent and return undefined so the caller can fall back to a default.
 */
export function mapShotstackVoice(voice: string | undefined | null): string | undefined {
	if (!voice) return undefined;
	const v = String(voice).trim();
	return /^[a-z]{2}_[a-z]/i.test(v) ? v : undefined;
}

/**
 * Upsert a human-visible SRT URL fallback merge field
 * (`CAPTION_SRT_<n>` → url). Returns the key used.
 */
export function writeCaptionSrtFallback(
	edit: { merge?: Array<{ find: string; replace: unknown }> },
	index: number,
	url: string,
): string {
	if (!Array.isArray(edit.merge)) edit.merge = [];
	const key = `${CAPTION_SRT_PREFIX}${index}`;
	const existing = edit.merge.find((m) => m && m.find === key);
	if (existing) {
		existing.replace = url;
	} else {
		edit.merge.push({ find: key, replace: url });
	}
	return key;
}

/** Format seconds to an SRT timestamp `HH:MM:SS,mmm`. */
export function toSrtTimestamp(sec: number): string {
	const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const secs = Math.floor(s % 60);
	const ms = Math.round((s - Math.floor(s)) * 1000);
	const pad = (n: number, len = 2) => String(n).padStart(len, "0");
	return `${pad(h)}:${pad(m)}:${pad(secs)},${pad(ms, 3)}`;
}

/**
 * Convert word timings into a per-word SRT (one cue per word) so karaoke /
 * highlight animations keep exact word-level timing. Times are relative to
 * the caption clip start (the same frame the words are stored in).
 */
export function wordsToSrtPerWord(words: ReadonlyArray<CaptionWord>): string {
	if (!Array.isArray(words) || words.length === 0) return "";
	const lines: string[] = [];
	let cueIndex = 1;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		const text = (w?.text ?? "").trim();
		if (!text) continue;
		const start = Math.max(0, Number(w.start) || 0);
		let end = Number(w.end);
		if (!Number.isFinite(end) || end <= start) end = start + 0.05;
		lines.push(String(cueIndex));
		lines.push(`${toSrtTimestamp(start)} --> ${toSrtTimestamp(end)}`);
		lines.push(text);
		lines.push("");
		cueIndex += 1;
	}
	return lines.join("\n");
}

/**
 * Fallback: build a single-cue SRT from caption text spanning [0, durationSec].
 * Used when a caption has line text but no word-level timings.
 */
export function textToSrtSingleCue(text: string, durationSec: number): string {
	const clean = (text ?? "").trim();
	if (!clean) return "";
	const end = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 5;
	return ["1", `${toSrtTimestamp(0)} --> ${toSrtTimestamp(end)}`, clean, ""].join("\n");
}

/**
 * Stable, browser-safe hash of caption words (text + rounded timings). Used as
 * both the SRT filename and the de-dupe key so unchanged captions are not
 * re-uploaded to HighLevel on every save. Returns a base36 string.
 */
export function hashCaptionWords(words: ReadonlyArray<CaptionWord>): string {
	const canonical = Array.isArray(words)
		? words
				.map((w) => `${w.text}|${Math.round((Number(w.start) || 0) * 1000)}|${Math.round((Number(w.end) || 0) * 1000)}`)
				.join("\n")
		: "";
	return hashString(canonical);
}

/** Stable hash of an arbitrary string (djb2 xor variant). Base36 output. */
export function hashString(input: string): string {
	let h = 5381;
	for (let i = 0; i < input.length; i++) {
		h = (h * 33) ^ input.charCodeAt(i);
	}
	// Force unsigned 32-bit then base36.
	return (h >>> 0).toString(36);
}
