import type { SubtitleWord } from "@actioneditor/core";

/**
 * caption-retime.ts — Reconcile a caption's word-level timings after its text
 * is edited.
 *
 * Word-timed (karaoke) captions render from `subtitle.words`, not
 * `subtitle.text`, and the exported SRT is rebuilt from `words` too. So editing
 * the text alone is a no-op in both the preview and the render. When the text
 * changes we regenerate `words` from the new tokens, preserving the timing of
 * the unchanged leading/trailing run of words and redistributing only the
 * changed middle span across the time it occupied (a full rewrite spreads
 * evenly across the whole clip).
 */

const WORD_SPLIT = /\s+/;

/** Case/punctuation-insensitive key used to detect unchanged words. */
function normalizeWordText(s: string): string {
	return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Split caption text into non-empty word tokens. */
export function splitCaptionText(text: string): string[] {
	return text
		.split(WORD_SPLIT)
		.map((t) => t.trim())
		.filter(Boolean);
}

/**
 * Rebuild `words` for a caption whose text changed.
 *
 * @param oldWords Existing word timings (may be empty/undefined).
 * @param newText  The edited caption text.
 * @param clipStart Caption clip start (s) — used to seed timing on a full rewrite.
 * @param clipEnd   Caption clip end (s).
 */
export function retimeCaptionWords(
	oldWords: readonly SubtitleWord[] | undefined,
	newText: string,
	clipStart: number,
	clipEnd: number,
): SubtitleWord[] {
	const tokens = splitCaptionText(newText);
	if (tokens.length === 0) return [];

	const old = (oldWords ?? []).filter(
		(w) => w && Number.isFinite(w.startTime) && Number.isFinite(w.endTime),
	);

	// Fast path: same word count → keep every timing, swap text only. Covers
	// the common case of fixing a typo or swapping a single word.
	if (old.length === tokens.length) {
		return tokens.map((text, i) => ({
			text,
			startTime: old[i].startTime,
			endTime: old[i].endTime,
		}));
	}

	// Preserve the unchanged leading (prefix) and trailing (suffix) runs so their
	// timings survive; only the changed middle gets re-timed.
	let pre = 0;
	while (
		pre < tokens.length &&
		pre < old.length &&
		normalizeWordText(tokens[pre]) === normalizeWordText(old[pre].text)
	) {
		pre++;
	}
	let suf = 0;
	while (
		suf < tokens.length - pre &&
		suf < old.length - pre &&
		normalizeWordText(tokens[tokens.length - 1 - suf]) ===
			normalizeWordText(old[old.length - 1 - suf].text)
	) {
		suf++;
	}

	const result: SubtitleWord[] = [];

	// Unchanged prefix — keep original timings.
	for (let i = 0; i < pre; i++) {
		result.push({ text: tokens[i], startTime: old[i].startTime, endTime: old[i].endTime });
	}

	// Changed middle — evenly distribute across the time window it occupies.
	const midCount = tokens.length - pre - suf;
	if (midCount > 0) {
		const fallbackStart = old.length ? old[0].startTime : clipStart;
		const fallbackEnd = old.length ? old[old.length - 1].endTime : clipEnd;
		const windowStart = pre > 0 ? old[pre - 1].endTime : fallbackStart;
		const windowEnd = suf > 0 ? old[old.length - suf].startTime : fallbackEnd;
		const span = Math.max(0.001, windowEnd - windowStart);
		const per = span / midCount;
		for (let i = 0; i < midCount; i++) {
			const start = windowStart + i * per;
			result.push({ text: tokens[pre + i], startTime: start, endTime: start + per });
		}
	}

	// Unchanged suffix — keep original timings.
	for (let i = 0; i < suf; i++) {
		const oldIdx = old.length - suf + i;
		result.push({
			text: tokens[pre + midCount + i],
			startTime: old[oldIdx].startTime,
			endTime: old[oldIdx].endTime,
		});
	}

	return result;
}

/** An edge this close to where it was has not moved: a time read from a list comes back rounded. */
const SAME_EDGE_SEC = 0.05;

/**
 * The words of a caption after an edit of its text or times, or undefined when they stay as they are.
 *
 * Moving one edge trims the caption, and its words stay where they are said, as when that edge is
 * dragged on the timeline. Moving both takes the words along, each to its place in the new span.
 */
export function editedCaptionWords(
	caption: { startTime: number; endTime: number; words?: readonly SubtitleWord[] },
	edit: { text?: string; startTime?: number; endTime?: number },
): SubtitleWord[] | undefined {
	if (!caption.words?.length) return undefined;
	const { startTime = caption.startTime, endTime = caption.endTime } = edit;
	const start = startTime - caption.startTime;
	const end = endTime - caption.endTime;
	const together = Math.abs(start - end) < 0.001;
	const moved =
		endTime > startTime && (together ? start !== 0 : Math.min(Math.abs(start), Math.abs(end)) > SAME_EDGE_SEC);

	const pace = (endTime - startTime) / Math.max(0.001, caption.endTime - caption.startTime);
	const at = (time: number) => (together ? time + start : startTime + (time - caption.startTime) * pace);
	const words = moved
		? caption.words.map((w) => ({ ...w, startTime: at(w.startTime), endTime: at(w.endTime) }))
		: caption.words;

	if (edit.text !== undefined) return retimeCaptionWords(words, edit.text, startTime, endTime);
	return moved ? [...words] : undefined;
}
