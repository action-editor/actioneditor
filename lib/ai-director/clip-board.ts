/**
 * The clip board: a transcript as numbered lines, so a small model picks clips
 * by line number instead of quoting hundreds of words back.
 *
 * STT words carry no punctuation, so a line ends at a pause (the same 0.4 s
 * break the quote protocol marks) or at sentence punctuation when there is
 * some. The model sees `12 [0:34] the words of that line` and replies, under a
 * JSON schema, with `{ fromLine, toLine, hook, title }` per clip. Code snaps
 * the pick to the lines' word timestamps and keeps it inside the length
 * bounds. One more schema call scores a clip's six fields in one go.
 *
 * Pure: no engine, no DOM, no network. The detector feeds it words and a
 * completion function.
 */

import type { SttWord } from "../clip/segment-detection";

export interface ClipLine {
	/** 1-based line number as shown to the model. */
	index: number;
	start: number;
	end: number;
	text: string;
	startWordIdx: number;
	/** Exclusive. */
	endWordIdx: number;
}

export interface ClipPick {
	fromLine: number;
	toLine: number;
	hook: string;
	title: string;
}

export interface ClipSpan {
	start_sec: number;
	end_sec: number;
	startWordIdx: number;
	endWordIdx: number;
	text: string;
	hook: string;
	title: string;
}

export interface ClipScore {
	title: string;
	reason: string;
	hook_quality: number;
	completeness: number;
	engagement: number;
	suggested_platform: string;
}

/** A gap this long between words ends a line. Matches the quote protocol's pause marker. */
export const CLIP_LINE_PAUSE_SEC = 0.4;
/** A pause this long always ends a line, however short the line is. */
const LONG_PAUSE_SEC = 1.2;
/** A short pause only ends a line once this many words are on it. */
const MIN_WORDS_PER_LINE = 6;
/** A line never runs past this many words; a run-on speaker still gets pick points. */
const MAX_WORDS_PER_LINE = 28;

const SENTENCE_END = /[.!?]["')]?$/;

export const CLIP_PLATFORMS = ["tiktok", "reels", "shorts", "all"] as const;

/** Lines from timed words: a pause, a sentence end, or a full line starts the next one. */
export function clipLinesFromWords(words: SttWord[]): ClipLine[] {
	const lines: ClipLine[] = [];
	let open: SttWord[] = [];
	let openStart = 0;
	const close = (endIdx: number) => {
		if (open.length === 0) return;
		lines.push({
			index: lines.length + 1,
			start: open[0].start,
			end: open[open.length - 1].end,
			text: open.map((w) => w.text).join(" "),
			startWordIdx: openStart,
			endWordIdx: endIdx,
		});
		open = [];
	};
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (open.length === 0) openStart = i;
		open.push(word);
		const next = words[i + 1];
		if (!next) break;
		const gap = next.start - word.end;
		const full = open.length >= MAX_WORDS_PER_LINE;
		const sentence = SENTENCE_END.test(word.text);
		const pause = gap >= CLIP_LINE_PAUSE_SEC && (gap >= LONG_PAUSE_SEC || open.length >= MIN_WORDS_PER_LINE);
		if (full || sentence || pause) close(i + 1);
	}
	close(words.length);
	return lines;
}

export function clock(sec: number): string {
	const total = Math.max(0, Math.round(sec));
	const m = Math.floor(total / 60);
	const s = total % 60;
	return `${m}:${s.toString().padStart(2, "0")}`;
}

/** The board the model reads: one numbered, timed line per row. */
export function renderClipBoard(lines: ClipLine[]): string {
	return lines.map((line) => `${line.index} [${clock(line.start)}] ${line.text}`).join("\n");
}

export interface ClipWindow {
	lines: ClipLine[];
	first: number;
	last: number;
}

/**
 * Windows of about `wordsPerWindow` words, each overlapping the last by
 * `overlapWords`, plus a second set shifted half a window so a clip that
 * crosses a boundary sits whole inside one of them. Single-window boards get
 * no second set.
 */
export function clipBoardWindows(lines: ClipLine[], wordsPerWindow: number, overlapWords: number): ClipWindow[] {
	const total = lines.reduce((n, l) => n + (l.endWordIdx - l.startWordIdx), 0);
	if (lines.length === 0) return [];
	if (total <= wordsPerWindow) return [{ lines, first: lines[0].index, last: lines[lines.length - 1].index }];
	const build = (startLine: number): ClipWindow[] => {
		const out: ClipWindow[] = [];
		let i = startLine;
		while (i < lines.length) {
			let words = 0;
			let j = i;
			while (j < lines.length && (words === 0 || words + (lines[j].endWordIdx - lines[j].startWordIdx) <= wordsPerWindow)) {
				words += lines[j].endWordIdx - lines[j].startWordIdx;
				j++;
			}
			out.push({ lines: lines.slice(i, j), first: lines[i].index, last: lines[j - 1].index });
			if (j >= lines.length) break;
			let back = j;
			let backWords = 0;
			while (back > i + 1 && backWords < overlapWords) {
				back--;
				backWords += lines[back].endWordIdx - lines[back].startWordIdx;
			}
			i = Math.max(back, i + 1);
		}
		return out;
	};
	const aligned = build(0);
	if (aligned.length <= 1) return aligned;
	let half = 0;
	let acc = 0;
	while (half < lines.length && acc < wordsPerWindow / 2) {
		acc += lines[half].endWordIdx - lines[half].startWordIdx;
		half++;
	}
	const offset = build(Math.min(half, lines.length - 1)).filter((w) => w.lines.length >= 2);
	return [...aligned, ...offset];
}

/** Schema for one window's picks. Built per window so the line bounds are enforced by the decoder. */
export function clipPickSchema(first: number, last: number, maxClips: number): Record<string, unknown> {
	const line = { type: "integer", minimum: first, maximum: last };
	return {
		type: "object",
		properties: {
			clips: {
				type: "array",
				minItems: 0,
				maxItems: Math.max(1, maxClips),
				items: {
					type: "object",
					properties: {
						fromLine: line,
						toLine: line,
						hook: { type: "string" },
						title: { type: "string" },
					},
					required: ["fromLine", "toLine", "hook", "title"],
					additionalProperties: false,
				},
			},
		},
		required: ["clips"],
		additionalProperties: false,
	};
}

function str(value: unknown, max: number): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function int(value: unknown): number | null {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	return Number.isFinite(n) ? Math.round(n) : null;
}

/** Picks inside the window, from ≤ to. Anything else is dropped; an empty list is a valid answer. */
export function validateClipPicks(raw: unknown, first: number, last: number): ClipPick[] {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object with clips");
	const rows = (raw as Record<string, unknown>).clips;
	if (!Array.isArray(rows)) throw new Error("clips must be an array");
	const out: ClipPick[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const item = row as Record<string, unknown>;
		let from = int(item.fromLine);
		let to = int(item.toLine);
		if (from == null || to == null) continue;
		if (to < from) [from, to] = [to, from];
		if (from < first || to > last) continue;
		out.push({ fromLine: from, toLine: to, hook: str(item.hook, 160), title: str(item.title, 80) });
	}
	return out;
}

/**
 * The span a pick covers, snapped to its lines' word times. A span over the
 * maximum loses lines from its end; one under the minimum grows into the next
 * lines while they exist. Null when it still cannot fit.
 */
export function spanFromPick(
	lines: ClipLine[],
	pick: ClipPick,
	bounds: { minSec: number; maxSec: number },
): ClipSpan | null {
	const fromAt = pick.fromLine - 1;
	let toAt = pick.toLine - 1;
	if (fromAt < 0 || toAt >= lines.length || fromAt > toAt) return null;
	const length = () => lines[toAt].end - lines[fromAt].start;
	while (toAt > fromAt && length() > bounds.maxSec) toAt--;
	while (toAt + 1 < lines.length && length() < bounds.minSec) toAt++;
	const len = length();
	if (len < bounds.minSec || len > bounds.maxSec) return null;
	const span = lines.slice(fromAt, toAt + 1);
	return {
		start_sec: lines[fromAt].start,
		end_sec: lines[toAt].end,
		startWordIdx: lines[fromAt].startWordIdx,
		endWordIdx: lines[toAt].endWordIdx,
		text: span.map((l) => l.text).join(" "),
		hook: pick.hook,
		title: pick.title,
	};
}

export const CLIP_PICK_SYSTEM =
	"You are a video editor choosing short social clips from a numbered transcript. Reply with JSON only. No prose and no code fence.";

export function buildClipPickPrompt(opts: {
	window: ClipWindow;
	minSec: number;
	maxSec: number;
	maxClips: number;
	existingClipRanges?: Array<{ start_sec: number; end_sec: number }>;
	audienceHint?: string;
	ideaBrief?: string;
	/** The creator's chosen style from a saved Research list (lib/inspiration/clip-steer.ts). */
	steerHint?: string;
	/** The pipeline's claim-strength line (lib/pipeline/agent/claim-strength.ts). */
	claimTone?: string;
	/**
	 * The line the example opens on, when that is not the window's first (lib/browser-ai/own-model-test.ts).
	 * Models take the example for a first clip and go on after it: with one from the middle of a whole
	 * talk, Qwen 3.5 9B left out the first half.
	 */
	exampleLine?: number;
}): string {
	const { window, exampleLine = window.first } = opts;
	const taken = (opts.existingClipRanges ?? [])
		.filter((r) => r.end_sec >= window.lines[0].start && r.start_sec <= window.lines[window.lines.length - 1].end)
		.map((r) => `${clock(r.start_sec)}-${clock(r.end_sec)}`);
	const extra = [
		opts.ideaBrief ? `BRIEF:\n${opts.ideaBrief.slice(0, 1200)}` : "",
		opts.audienceHint ? `AUDIENCE: ${opts.audienceHint.slice(0, 300)}` : "",
		opts.steerHint ? `STYLE THE CREATOR WANTS (prefer moments that can open this way): ${opts.steerHint.slice(0, 400)}` : "",
		taken.length ? `ALREADY CLIPPED (skip these times): ${taken.join(", ")}` : "",
		opts.claimTone?.trim() ? `${opts.claimTone.trim()} This applies to the hook you choose and the title.` : "",
	]
		.filter(Boolean)
		.join("\n");
	return `TRANSCRIPT (line number, time, words):
${renderClipBoard(window.lines)}
${extra ? `\n${extra}\n` : ""}
Pick up to ${opts.maxClips} clips that stand alone as short videos: a strong opening line, one complete thought, nothing the viewer needs from outside the clip. Each clip runs ${opts.minSec} to ${opts.maxSec} seconds, so it spans several lines. Give fromLine and toLine (${window.first} to ${window.last}), the hook (the words that open it), and a title under 60 characters. Return no clips if nothing here stands alone.
Reply with JSON only:
{"clips":[{"fromLine":${exampleLine},"toLine":${Math.min(window.last, exampleLine + 3)},"hook":"...","title":"..."}]}`;
}

export const CLIP_SCORE_SCHEMA: Record<string, unknown> = Object.freeze({
	type: "object",
	properties: {
		title: { type: "string" },
		reason: { type: "string" },
		hook_quality: { type: "integer", minimum: 1, maximum: 10 },
		completeness: { type: "integer", minimum: 1, maximum: 10 },
		engagement: { type: "integer", minimum: 1, maximum: 10 },
		suggested_platform: { type: "string", enum: [...CLIP_PLATFORMS] },
	},
	required: ["title", "reason", "hook_quality", "completeness", "engagement", "suggested_platform"],
	additionalProperties: false,
});

export const CLIP_SCORE_SYSTEM =
	"You are a video editor and social media strategist judging one clip. Reply with JSON only. No prose and no code fence.";

export function buildClipScorePrompt(opts: {
	text: string;
	durationSec: number;
	sceneLines?: string;
	title?: string;
	/** The pipeline's claim-strength line. */
	claimTone?: string;
	/** "in Hindi" (lib/clip/title-language.ts). Unset for English. */
	language?: string;
}): string {
	const scene = opts.sceneLines?.trim() ? `\nON SCREEN (only this clip):\n${opts.sceneLines.trim()}\n` : "";
	const tone = opts.claimTone?.trim() ? `\n${opts.claimTone.trim()} This applies to the title and the reason.` : "";
	const language = opts.language ? ` ${opts.language}` : "";
	const write = language ? `\nWrite the title and the reason${language}.` : "";
	return `CLIP (${Math.round(opts.durationSec)} seconds):
"${opts.text.slice(0, 900)}"
${scene}
Judge it for short-form social video. hook_quality: how well the first words stop a scroll. completeness: whether the thought is whole without the rest of the video. engagement: how likely a viewer watches to the end and reacts. Scores run 1 to 10.${tone}${write}
Reply with JSON only:
{"title":"catchy title${language} under 60 characters","reason":"one sentence${language} on why this moment works","hook_quality":7,"completeness":8,"engagement":6,"suggested_platform":"tiktok|reels|shorts|all"}`;
}

function score10(value: unknown, fallback: number): number {
	const n = int(value);
	return n == null ? fallback : Math.max(1, Math.min(10, n));
}

export function validateClipScore(raw: unknown): ClipScore {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not a score object");
	const r = raw as Record<string, unknown>;
	const title = str(r.title, 80).replace(/^["']|["']$/g, "");
	if (!title) throw new Error("title is empty");
	const platform = str(r.suggested_platform, 12).toLowerCase().replace(/[^a-z]/g, "");
	// A small model can copy the reply example's placeholder; that is no reason,
	// and every clip scored that way would share it.
	const reason = str(r.reason, 300);
	const echoed = /^one sentence (?:in [^.]{1,30} )?on why this moment works\.?$/i.test(reason.replace(/^["']|["']$/g, ""));
	return {
		title,
		reason: echoed ? "" : reason,
		hook_quality: score10(r.hook_quality, 5),
		completeness: score10(r.completeness, 5),
		engagement: score10(r.engagement, 5),
		suggested_platform: (CLIP_PLATFORMS as readonly string[]).includes(platform) ? platform : "all",
	};
}

/** The composite the ideas list sorts by: completeness first, then engagement, then the hook. */
export function compositeClipScore(score: Pick<ClipScore, "hook_quality" | "completeness" | "engagement">): number {
	return (score.completeness * 0.4 + score.hook_quality * 0.25 + score.engagement * 0.35) / 10;
}

// ─── Comparison ──────────────────────────────────────────────────────────────
//
// Each clip is scored alone, so a 6 from one call and a 7 from another are not
// on one scale and the scores bunch (2-4 and 6-8). After scoring, the model
// sees the clips side by side in small groups and orders each group; the
// orders, not the absolute numbers, settle the ranking.

/** Clips shown side by side in one comparison call. */
export const CLIP_COMPARE_GROUP = 5;
/** How much of a clip's final score comes from the comparison; the rest is its own composite. */
export const CLIP_COMPARE_WEIGHT = 0.6;
/** The comparison spreads a pool at least this wide, so clips that tied alone still separate. */
const CLIP_COMPARE_MIN_SPREAD = 0.2;

export const CLIP_COMPARE_SYSTEM =
	"You are a video editor ranking short social clips against each other. Reply with JSON only. No prose and no code fence.";

export function clipCompareSchema(count: number): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			order: {
				type: "array",
				minItems: count,
				maxItems: count,
				items: { type: "integer", minimum: 1, maximum: count },
			},
		},
		required: ["order"],
		additionalProperties: false,
	};
}

/** The start and the end of a clip, which is where a hook and a whole thought show. */
function compareExcerpt(text: string): string {
	const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
	if (words.length <= 90) return words.join(" ");
	return `${words.slice(0, 60).join(" ")} … ${words.slice(-25).join(" ")}`;
}

export function buildClipComparePrompt(opts: {
	clips: ReadonlyArray<{ title?: string; text: string; durationSec: number }>;
}): string {
	const n = opts.clips.length;
	const rows = opts.clips
		.map((clip, i) => {
			const title = clip.title?.trim() ? ` "${clip.title.trim().slice(0, 80)}"` : "";
			return `CLIP ${i + 1}${title} (${Math.round(clip.durationSec)} seconds):\n${compareExcerpt(clip.text)}`;
		})
		.join("\n\n");
	return `${rows}

These ${n} clips come from one video. Order them from the strongest short social video to the weakest. The strongest opens on words that stop a scroll, holds one whole thought without the rest of the video, and keeps a viewer to the end. Greetings, sound checks and talk about the call itself are the weakest. List every clip number once, strongest first.
Reply with JSON only:
{"order":[strongest clip number, next strongest, ..., weakest]}`;
}

/**
 * The order as 0-based positions into the group, strongest first. Repeats are
 * dropped; one missing clip goes last. More than one missing is not an order.
 */
export function validateClipOrder(raw: unknown, count: number): number[] {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object with order");
	const rows = (raw as Record<string, unknown>).order;
	if (!Array.isArray(rows)) throw new Error("order must be an array of clip numbers");
	const seen = new Set<number>();
	const order: number[] = [];
	for (const row of rows) {
		const n = int(row);
		if (n == null || n < 1 || n > count || seen.has(n)) continue;
		seen.add(n);
		order.push(n - 1);
	}
	const missing: number[] = [];
	for (let i = 0; i < count; i++) if (!seen.has(i + 1)) missing.push(i);
	if (missing.length > 1) throw new Error(`order must list each clip number 1 to ${count} once`);
	return [...order, ...missing];
}

/**
 * Which clips meet in each comparison call. One group when they all fit.
 * Otherwise two rounds, so every clip is ranked twice against different
 * company: round one deals them by their own score (strong and weak in every
 * group), round two puts neighbours in the video together. Deterministic, so a resumed
 * run asks the same questions.
 */
export function compareRounds(scores: readonly number[], groupSize = CLIP_COMPARE_GROUP): number[][][] {
	const n = scores.length;
	if (n < 2) return [];
	const size = Math.max(2, groupSize);
	if (n <= size) return [[scores.map((_, i) => i)]];
	const groups = Math.ceil(n / size);
	const byScore = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
	const deal = (order: number[], snake: boolean): number[][] => {
		const out: number[][] = Array.from({ length: groups }, () => []);
		order.forEach((idx, k) => {
			const row = Math.floor(k / groups);
			const col = k % groups;
			out[snake && row % 2 === 1 ? groups - 1 - col : col].push(idx);
		});
		// Within a group, video order: the model sees no hint of the earlier score.
		return out.filter((g) => g.length >= 2).map((g) => g.sort((a, b) => a - b));
	};
	const first = deal(byScore, true);
	// Round two: neighbours in the video, whatever they scored.
	const second = Array.from({ length: groups }, (): number[] => []);
	for (let idx = 0; idx < n; idx++) second[Math.floor((idx * groups) / n)].push(idx);
	const blocks = second.filter((g) => g.length >= 2);
	const same = (a: number[][], b: number[][]) =>
		a.length === b.length && a.every((g, i) => g.length === b[i].length && g.every((v, j) => v === b[i][j]));
	return same(first, blocks) ? [first] : [first, blocks];
}

/**
 * A clip's standing from the orders it took part in: 1 for first in every
 * group, 0 for last, null when no order included it.
 */
export function compareStanding(count: number, results: ReadonlyArray<{ group: readonly number[]; order: readonly number[] }>): Array<number | null> {
	const sum = new Array<number>(count).fill(0);
	const seen = new Array<number>(count).fill(0);
	for (const { group, order } of results) {
		if (group.length < 2) continue;
		order.forEach((pos, place) => {
			const idx = group[pos];
			if (idx == null) return;
			sum[idx] += 1 - place / (group.length - 1);
			seen[idx] += 1;
		});
	}
	return sum.map((s, i) => (seen[i] ? s / seen[i] : null));
}

/**
 * Final scores from each clip's own composite and its standing among the
 * others. The standing is laid over the pool's own score range (at least
 * CLIP_COMPARE_MIN_SPREAD wide, around its middle), so the numbers stay where the absolute
 * scores put them and only the order inside the pool changes. A clip with no
 * standing keeps its composite.
 */
export function blendComparedScores(composites: readonly number[], standing: ReadonlyArray<number | null>): number[] {
	if (composites.length === 0) return [];
	const lo = Math.min(...composites);
	const hi = Math.max(...composites);
	const spread = Math.max(hi - lo, CLIP_COMPARE_MIN_SPREAD);
	const floor = Math.max(0, Math.min(1 - spread, (lo + hi) / 2 - spread / 2));
	return composites.map((own, i) => {
		const rel = standing[i];
		if (rel == null) return own;
		const placed = floor + rel * spread;
		return Math.max(0, Math.min(1, (1 - CLIP_COMPARE_WEIGHT) * own + CLIP_COMPARE_WEIGHT * placed));
	});
}
