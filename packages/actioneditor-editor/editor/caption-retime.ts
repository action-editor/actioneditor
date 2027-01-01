import type { Subtitle, SubtitleWord } from "@actioneditor/core";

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

/** What was heard from `from` to `to` in the video is heard from `start` to `end` now; without them it is gone. */
export interface CaptionPart {
	from: number;
	to: number;
	start?: number;
	end?: number;
}

/** Less than this between two times is no difference: they come rounded. */
const SAME_TIME_SEC = 0.01;

/**
 * The captions once clips were moved, trimmed, copied or played at another speed, word by word. What is in no part stays
 * where it is, and what is in two is there twice, as a copied clip says it again. A caption that runs over two parts
 * stays one, unless they are apart or in another order now.
 *
 * Without it a clip that was sped up lost what it says in its second half: the time it left was cut out of every row,
 * with the captions that stood there (2026-12-31).
 */
export function captionsAtParts(captions: readonly Subtitle[], parts: readonly CaptionPart[], newId: () => string): Subtitle[] {
	const heard = parts.flatMap(({ start, end }) => (start === undefined || end === undefined ? [] : [{ start, end }]));
	return captions
		.flatMap((caption) => oneAtParts(caption, parts, heard, newId))
		.sort((a, b) => a.startTime - b.startTime);
}

function oneAtParts(caption: Subtitle, parts: readonly CaptionPart[], heard: ReadonlyArray<{ start: number; end: number }>, newId: () => string): Subtitle[] {
	const words = caption.words?.length ? caption.words : [{ text: caption.text, startTime: caption.startTime, endTime: caption.endTime }];
	const placesOf = words.map(({ startTime, endTime }) => parts.filter(({ from, to }) => (startTime + endTime) / 2 >= from && (startTime + endTime) / 2 < to));
	const times = Math.max(...placesOf.map(({ length }) => length));
	if (times === 0) return [caption];
	const made: Subtitle[] = [];
	for (let time = 0; time < times; time++) {
		const runs: Array<Array<{ i: number; at: (then: number) => number; word: SubtitleWord }>> = [];
		words.forEach((word, i) => {
			const part = placesOf[i][time];
			if (part ? part.start === undefined || part.end === undefined : time > 0) return;
			const at = (then: number) => (part ? (part.start ?? 0) + (Math.min(part.to, Math.max(part.from, then)) - part.from) * (((part.end ?? 0) - (part.start ?? 0)) / (part.to - part.from)) : then);
			const now = { i, at, word: { ...word, startTime: at(word.startTime), endTime: at(word.endTime) } };
			const before = runs.at(-1)?.at(-1)?.word.endTime;
			const goesOn =
				before !== undefined &&
				now.word.startTime >= before - SAME_TIME_SEC &&
				!heard.some(({ start, end }) => start >= before - SAME_TIME_SEC && end <= now.word.startTime + SAME_TIME_SEC && end - start > SAME_TIME_SEC);
			if (goesOn) runs.at(-1)?.push(now);
			else runs.push([now]);
		});
		for (const run of runs) {
			const [first, last] = [run[0], run[run.length - 1]];
			const startTime = first.i === 0 ? first.at(caption.startTime) : first.word.startTime;
			const endTime = last.i === words.length - 1 ? last.at(caption.endTime) : last.word.endTime;
			if (endTime - startTime <= SAME_TIME_SEC) continue;
			made.push({
				...caption,
				id: made.length ? newId() : caption.id,
				text: run.length === words.length ? caption.text : run.map(({ word }) => word.text).join(/\s/.test(caption.text.trim()) ? " " : ""),
				startTime,
				endTime,
				...(caption.words?.length ? { words: run.map(({ word }) => word) } : {}),
			});
		}
	}
	return made;
}
