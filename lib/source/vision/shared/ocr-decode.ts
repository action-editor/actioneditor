/**
 * PP-OCRv4 post-processing shared by the browser index worker and, by parity
 * test, workers/ai-image-video/src/text-ocr.mjs: DBNet probability map → line boxes,
 * greedy CTC over the recognizer's softmax rows, the two-recognizer pick, and
 * per-frame lines → spans. Pure.
 */

import type { VisionBox } from "../math";

export const DET_MAX_SIDE = 960;
const DET_BIN_THRESH = 0.3;
const DET_BOX_THRESH = 0.6;
const DET_UNCLIP = 1.6;
/** Lines shorter than this share of frame height are unreadable at clip size. */
const TEXT_MIN_HEIGHT_FRAC = 0.01;
const MAX_TEXT_BOXES = 40;

export interface TextBox extends VisionBox {
	score: number;
}

/**
 * DBNet probability map → axis-aligned text line boxes in frame pixels.
 * Each 4-connected blob above the binary threshold is one line. DBNet
 * predicts a shrunk core, so each box is grown by area * unclip / perimeter.
 */
export function textBoxesFromProbMap(
	prob: ArrayLike<number>,
	mapW: number,
	mapH: number,
	opts: { frameW: number; frameH: number; thresh?: number; boxThresh?: number; unclip?: number },
): TextBox[] {
	const { frameW, frameH } = opts;
	const thresh = opts.thresh ?? DET_BIN_THRESH;
	const boxThresh = opts.boxThresh ?? DET_BOX_THRESH;
	const unclip = opts.unclip ?? DET_UNCLIP;
	const sx = frameW / mapW;
	const sy = frameH / mapH;
	const minHeight = Math.max(4, frameH * TEXT_MIN_HEIGHT_FRAC);
	const seen = new Uint8Array(mapW * mapH);
	const stack = new Int32Array(mapW * mapH);
	const boxes: TextBox[] = [];
	for (let start = 0; start < prob.length; start++) {
		if (seen[start] || prob[start] <= thresh) continue;
		let top = 0;
		stack[top++] = start;
		seen[start] = 1;
		let minX = mapW;
		let minY = mapH;
		let maxX = -1;
		let maxY = -1;
		let sum = 0;
		let count = 0;
		while (top > 0) {
			const p = stack[--top];
			const x = p % mapW;
			const y = (p - x) / mapW;
			sum += prob[p];
			count += 1;
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
			if (x > 0 && !seen[p - 1] && prob[p - 1] > thresh) {
				seen[p - 1] = 1;
				stack[top++] = p - 1;
			}
			if (x < mapW - 1 && !seen[p + 1] && prob[p + 1] > thresh) {
				seen[p + 1] = 1;
				stack[top++] = p + 1;
			}
			if (y > 0 && !seen[p - mapW] && prob[p - mapW] > thresh) {
				seen[p - mapW] = 1;
				stack[top++] = p - mapW;
			}
			if (y < mapH - 1 && !seen[p + mapW] && prob[p + mapW] > thresh) {
				seen[p + mapW] = 1;
				stack[top++] = p + mapW;
			}
		}
		const w = maxX - minX + 1;
		const h = maxY - minY + 1;
		if (Math.min(w, h) < 3) continue;
		const score = sum / count;
		if (score < boxThresh) continue;
		const grow = (w * h * unclip) / (2 * (w + h));
		const x1 = Math.max(0, (minX - grow) * sx);
		const y1 = Math.max(0, (minY - grow) * sy);
		const x2 = Math.min(frameW, (maxX + 1 + grow) * sx);
		const y2 = Math.min(frameH, (maxY + 1 + grow) * sy);
		if (y2 - y1 < minHeight) continue;
		boxes.push({ x: x1, y: y1, width: x2 - x1, height: y2 - y1, score });
	}
	boxes.sort((a, b) => b.width * b.height - a.width * a.height);
	return boxes.slice(0, MAX_TEXT_BOXES);
}

/** DBNet input size: the frame scaled under 960 on its long side, rounded to 32. */
export function detSize(frameW: number, frameH: number): { w: number; h: number } {
	const scale = Math.min(1, DET_MAX_SIDE / Math.max(frameW, frameH));
	const round32 = (v: number) => Math.max(32, Math.round((v * scale) / 32) * 32);
	return { w: round32(frameW), h: round32(frameH) };
}

// ── Recognition (SVTR-LCNet, CTC) ────────────────────────────────────────

export const REC_HEIGHT = 48;
export const REC_MIN_WIDTH = 320;
export const REC_MAX_WIDTH = 1600;
/** Recognized lines below this mean character confidence are dropped. */
export const TEXT_MIN_CONFIDENCE = 0.6;

/** The recognizer input width for one line box: its aspect at 48 px tall, padded to at least 320. */
export function recWidths(box: VisionBox): { contentW: number; padW: number } {
	const contentW = Math.max(
		8,
		Math.min(REC_MAX_WIDTH, Math.ceil((REC_HEIGHT * box.width) / Math.max(1, box.height))),
	);
	return { contentW, padW: Math.max(REC_MIN_WIDTH, contentW) };
}

export interface Read {
	text: string;
	confidence: number;
}

/**
 * Greedy CTC over [T, C] softmax rows. Class 0 is blank, classes 1..N are
 * the dictionary, and the last class is a space. Repeats collapse.
 */
export function ctcDecode(probs: ArrayLike<number>, steps: number, classes: number, keys: readonly string[]): Read {
	let text = "";
	let confSum = 0;
	let chars = 0;
	let prev = -1;
	for (let t = 0; t < steps; t++) {
		let best = 0;
		let bestP = -1;
		const row = t * classes;
		for (let c = 0; c < classes; c++) {
			const p = probs[row + c];
			if (p > bestP) {
				bestP = p;
				best = c;
			}
		}
		if (best !== 0 && best !== prev) {
			const ch = best === classes - 1 && best > keys.length ? " " : keys[best - 1];
			if (ch !== undefined) {
				text += ch;
				confSum += bestP;
				chars += 1;
			}
		}
		prev = best;
	}
	return { text: text.trim(), confidence: chars ? confSum / chars : 0 };
}

/** Multilingual read for CJK and other scripts; English read for Latin lines. */
export function pickRead(multi: Read, english: Read): Read {
	if (/[^\x20-\x7e]/.test(multi.text)) return multi;
	if (english.text && english.confidence >= TEXT_MIN_CONFIDENCE) return english;
	return multi;
}

// ── Spans ────────────────────────────────────────────────────────────────

const SPAN_IOU = 0.5;
/** Frames a line may go unseen (blur, a missed detect) before its span ends. */
const SPAN_GAP_FRAMES = 1;

function spanIou(a: VisionBox, b: VisionBox): number {
	const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
	const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
	if (w <= 0 || h <= 0) return 0;
	const inter = w * h;
	return inter / (a.width * a.height + b.width * b.height - inter);
}

function normalizeText(s: unknown): string {
	return String(s ?? "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Levenshtein ratio on normalized text: OCR flickers a character or two. */
export function textSimilarity(a: string, b: string): number {
	const x = normalizeText(a);
	const y = normalizeText(b);
	if (x === y) return 1;
	if (!x.length || !y.length) return 0;
	const prev: number[] = new Array(y.length + 1);
	for (let j = 0; j <= y.length; j++) prev[j] = j;
	for (let i = 1; i <= x.length; i++) {
		let last = prev[0];
		prev[0] = i;
		for (let j = 1; j <= y.length; j++) {
			const tmp = prev[j];
			prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (x[i - 1] === y[j - 1] ? 0 : 1));
			last = tmp;
		}
	}
	return 1 - prev[y.length] / Math.max(x.length, y.length);
}

export interface TextLine extends TextBox {
	text: string;
	textScore: number;
}

export interface TextFrame {
	t: number;
	lines: TextLine[];
}

export interface TextSpan {
	tSec: number;
	tEndSec: number;
	text: string;
	textScore: number;
	score: number;
	box: VisionBox;
	frameWidth: number;
	frameHeight: number;
}

interface OpenSpan {
	start: number;
	end: number;
	last: TextLine;
	box: VisionBox;
	text: string;
	textScore: number;
	scoreSum: number;
	seen: number;
}

/**
 * Merge per-frame lines into spans. A line continues a span when its box
 * overlaps and it says the same thing; a new caption in the same place starts
 * a new span. `step` is seconds between frames.
 */
export function buildTextSpans(frames: TextFrame[], step: number, frameW: number, frameH: number): TextSpan[] {
	const { open, closed } = mergeTextFrames(frames, step);
	return toTextSpans([...closed, ...open], step, frameW, frameH);
}

/** The merge itself: the spans that ended, and the ones a later frame could still continue. */
function mergeTextFrames(frames: TextFrame[], step: number): { open: OpenSpan[]; closed: OpenSpan[] } {
	const open: OpenSpan[] = [];
	const closed: OpenSpan[] = [];
	for (const frame of frames) {
		const used = new Set<OpenSpan>();
		for (const line of frame.lines) {
			let match: OpenSpan | null = null;
			for (const span of open) {
				if (used.has(span)) continue;
				if (spanIou(span.last, line) < SPAN_IOU) continue;
				if (textSimilarity(span.text, line.text) < 0.8) continue;
				match = span;
				break;
			}
			if (match) {
				used.add(match);
				match.end = frame.t;
				match.last = line;
				const x = Math.min(match.box.x, line.x);
				const y = Math.min(match.box.y, line.y);
				match.box = {
					x,
					y,
					width: Math.max(match.box.x + match.box.width, line.x + line.width) - x,
					height: Math.max(match.box.y + match.box.height, line.y + line.height) - y,
				};
				match.scoreSum += line.score;
				match.seen += 1;
				if (line.textScore > match.textScore) {
					match.text = line.text;
					match.textScore = line.textScore;
				}
			} else {
				const span: OpenSpan = {
					start: frame.t,
					end: frame.t,
					last: line,
					box: { x: line.x, y: line.y, width: line.width, height: line.height },
					text: line.text,
					textScore: line.textScore,
					scoreSum: line.score,
					seen: 1,
				};
				open.push(span);
				used.add(span);
			}
		}
		for (let i = open.length - 1; i >= 0; i--) {
			if (frame.t - open[i].end > step * (SPAN_GAP_FRAMES + 0.5)) {
				closed.push(open[i]);
				open.splice(i, 1);
			}
		}
	}
	return { open, closed };
}

function toTextSpans(spans: OpenSpan[], step: number, frameW: number, frameH: number): TextSpan[] {
	return [...spans]
		.sort((a, b) => a.start - b.start)
		.map((s) => ({
			tSec: s.start,
			tEndSec: s.end + step,
			text: s.text,
			textScore: s.textScore,
			score: s.scoreSum / s.seen,
			box: s.box,
			frameWidth: frameW,
			frameHeight: frameH,
		}));
}

/**
 * The spans of these frames that are finished for good, for a pass that saves
 * text as it goes (the tab's index). The frames are cut at the latest frame
 * no span runs across and no span open at the last frame starts before:
 * `spans` are the ones wholly before it, `keep` the frames from it on, and
 * `reachSec` the last frame before it (null when nothing could be cut).
 * Building the kept frames' spans later gives exactly the spans one build
 * over every frame would have given, so a resumed file reads the same.
 */
export function cutTextSpans(
	frames: TextFrame[],
	step: number,
	frameW: number,
	frameH: number,
): { spans: TextSpan[]; keep: TextFrame[]; reachSec: number | null } {
	if (frames.length < 2) return { spans: [], keep: frames, reachSec: null };
	const { open, closed } = mergeTextFrames(frames, step);
	const limit = open.reduce((m, s) => Math.min(m, s.start), Number.POSITIVE_INFINITY);
	// With nothing open the cut may fall after the last frame.
	if (!open.length) {
		return { spans: toTextSpans(closed, step, frameW, frameH), keep: [], reachSec: frames[frames.length - 1].t };
	}
	for (let i = frames.length - 1; i >= 1; i--) {
		const c = frames[i].t;
		if (c > limit) continue;
		if (closed.some((s) => s.start < c && s.end >= c)) continue;
		const before = closed.filter((s) => s.end < c);
		return { spans: toTextSpans(before, step, frameW, frameH), keep: frames.slice(i), reachSec: frames[i - 1].t };
	}
	return { spans: [], keep: frames, reachSec: null };
}
