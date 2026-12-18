/**
 * clip-boundary-refiner.ts — Refine clip boundaries using LLM thought analysis.
 *
 * After initial clip detection, this module reviews each clip for THOUGHT
 * COMPLETENESS — not just word-level boundaries, but whether the clip
 * expresses a complete idea, story, or argument.
 *
 * 3-step process per clip:
 *   1. ASSESS: "Is this a complete thought? What's missing?"
 *   2. FIX START: If incomplete at beginning, find where the thought actually starts
 *   3. FIX END: If incomplete at end, find where the thought actually ends
 *
 * Uses PLAIN TEXT output only — no JSON.
 */

import type { SttWord } from "./segment-detection";
import {
	completeWithSlot,
	isLlmPause,
	llmSlotActive,
	type LlmCompleteOpts,
} from "../llm/complete-slot";
import { acquireLlm, type LlmLease } from "../browser-ai/llm-session";
import { completeForTask, ownKeyRouteActive } from "../browser-ai/own-key-route";
import { BrowserLLMEngine } from "../llm/engine";

/** A box job's slot, the account's key held by a clipping lease, or a model loaded here. */
function boundaryModelReady(engine: BrowserLLMEngine): boolean {
	return llmSlotActive() || ownKeyRouteActive("clipping") || engine.status === "ready";
}

function askBoundary(
	engine: BrowserLLMEngine,
	prompt: string,
	opts?: LlmCompleteOpts,
): Promise<string> {
	return completeWithSlot(
		(text, options) => completeForTask("clipping", (t, o) => engine.complete(t, o), text, options),
		prompt,
		opts,
	);
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface RefinedBoundary {
	/** Adjusted start word index (into the full words array). */
	startWordIdx: number;
	/** Adjusted end word index (exclusive, into the full words array). */
	endWordIdx: number;
	/** Adjusted start time in seconds. */
	start_sec: number;
	/** Adjusted end time in seconds. */
	end_sec: number;
	/** Whether the boundary was actually changed. */
	wasAdjusted: boolean;
	/** Human-readable explanation of what changed. */
	adjustmentNote: string;
	/** What the completeness assessment found. */
	assessment: "COMPLETE" | "MISSING_START" | "MISSING_END" | "MISSING_BOTH" | "TRIM_END" | "TRIM_START" | "UNKNOWN";
}

export interface SegmentToRefine {
	/** Start word index in the full words array. */
	startWordIdx: number;
	/** End word index (exclusive) in the full words array. */
	endWordIdx: number;
	/** Original start_sec. */
	start_sec: number;
	/** Original end_sec. */
	end_sec: number;
	/** Clip title for context. */
	title?: string;
}

// ─── Configuration ──────────────────────────────────────────────────────────

/** How many words of context to include before/after the clip. */
const CONTEXT_WORDS_BEFORE = 60;
const CONTEXT_WORDS_AFTER = 60;

/** Minimum pause gap (ms) between words to consider a sentence boundary. */
const SENTENCE_PAUSE_MS = 400;

/** Max retries per LLM call. */
const MAX_RETRIES = 2;

const SYSTEM_PROMPT = `You are a professional video editor. You review clip boundaries to ensure every clip starts and ends on a complete thought. Transcripts are from speech-to-text and usually have NO punctuation — you must infer sentence and thought boundaries from the words and meaning. You respond with ONLY what is asked — no explanations.`;

// ─── Main: Refine a Single Segment ──────────────────────────────────────────

/**
 * Refine the boundaries of a single clip segment using 3-step thought analysis.
 *
 * Step 1: Assess thought completeness (is anything cut off?)
 * Step 2: Fix start boundary if the thought is cut at the beginning
 * Step 3: Fix end boundary if the thought is cut at the end
 */
export async function refineSegmentBoundary(
	words: SttWord[],
	segment: SegmentToRefine,
	minDurationSec = 0,
): Promise<RefinedBoundary> {
	// The language box already has llama loaded. A browser tab holds the
	// clipping model for all three steps.
	if (!llmSlotActive()) {
		let lease: LlmLease;
		try {
			lease = await acquireLlm({ task: "clipping", reason: "boundary refinement" });
		} catch {
			return unchanged(segment, "Model failed to load");
		}
		try {
			return await refineSegmentBoundaryWith(words, segment, minDurationSec);
		} finally {
			lease.release();
		}
	}
	return refineSegmentBoundaryWith(words, segment, minDurationSec);
}

async function refineSegmentBoundaryWith(
	words: SttWord[],
	segment: SegmentToRefine,
	minDurationSec: number,
): Promise<RefinedBoundary> {
	const engine = BrowserLLMEngine.getInstance();

	const { startWordIdx, endWordIdx } = segment;

	// Build the clip text and surrounding context
	const contextBefore = Math.max(0, startWordIdx - CONTEXT_WORDS_BEFORE);
	const contextAfter = Math.min(words.length, endWordIdx + CONTEXT_WORDS_AFTER);

	const beforeText = words.slice(contextBefore, startWordIdx).map(w => w.text).join(" ");
	const clipText = words.slice(startWordIdx, endWordIdx).map(w => w.text).join(" ");
	const afterText = words.slice(endWordIdx, contextAfter).map(w => w.text).join(" ");

	// ── Step 1: Assess thought completeness ──────────────────────────────
	const assessment = await assessCompleteness(beforeText, clipText, afterText, segment.title);
	console.log(`[BoundaryRefiner] Assessment for "${segment.title?.slice(0, 40)}…": ${assessment}`);

	if (assessment === "COMPLETE") {
		// Even if the LLM says COMPLETE, do a heuristic check to snap to
		// the nearest sentence boundary within a few words
		const snapped = snapToSentenceBoundaries(words, startWordIdx, endWordIdx);
		if (snapped.start !== startWordIdx || snapped.end !== endWordIdx) {
			console.log(`[BoundaryRefiner] Heuristic snap: start ${startWordIdx}→${snapped.start}, end ${endWordIdx}→${snapped.end}`);
			return {
				startWordIdx: snapped.start,
				endWordIdx: snapped.end,
				start_sec: Math.max(0, words[snapped.start].start - 0.05),
				end_sec: words[snapped.end - 1].end + 0.05,
				wasAdjusted: true,
				adjustmentNote: "Snapped to nearest sentence boundary",
				assessment: "COMPLETE",
			};
		}
		return unchanged(segment, "Thought is complete", assessment);
	}

	// ── Step 2 & 3: Fix boundaries based on assessment ──────────────────
	let newStartIdx = startWordIdx;
	let newEndIdx = endWordIdx;

	if (assessment === "MISSING_START" || assessment === "MISSING_BOTH") {
		// Build indexed context for the start region
		const startContextBegin = Math.max(0, startWordIdx - CONTEXT_WORDS_BEFORE);
		const startContextEnd = Math.min(words.length, startWordIdx + 15); // show some clip words too
		newStartIdx = await findThoughtStart(
			words, startContextBegin, startContextEnd, startWordIdx, segment.title,
		);
		if (newStartIdx !== startWordIdx) {
			console.log(`[BoundaryRefiner] Start: [${startWordIdx}] → [${newStartIdx}] (${startWordIdx - newStartIdx} words earlier)`);
		}
	}

	if (assessment === "MISSING_END" || assessment === "MISSING_BOTH") {
		// Build indexed context for the end region
		const endContextBegin = Math.max(0, endWordIdx - 15); // show some clip words too
		const endContextEnd = Math.min(words.length, endWordIdx + CONTEXT_WORDS_AFTER);
		newEndIdx = await findThoughtEnd(
			words, endContextBegin, endContextEnd, endWordIdx, segment.title,
		);
		if (newEndIdx !== endWordIdx) {
			console.log(`[BoundaryRefiner] End: [${endWordIdx}] → [${newEndIdx}] (${newEndIdx - endWordIdx} words ${newEndIdx > endWordIdx ? 'later' : 'earlier'})`);
		}
	}

	// Handle TRIM_END: the clip goes TOO FAR and should be shortened
	if (assessment === "TRIM_END") {
		newEndIdx = await findThoughtTrimEnd(
			words, Math.max(0, endWordIdx - CONTEXT_WORDS_AFTER), endWordIdx, endWordIdx, segment.title,
		);
		if (newEndIdx !== endWordIdx) {
			console.log(`[BoundaryRefiner] Trim end: [${endWordIdx}] → [${newEndIdx}] (trimmed ${endWordIdx - newEndIdx} words)`);
		}
	}

	// Handle TRIM_START: the clip has unnecessary words at the beginning
	if (assessment === "TRIM_START") {
		// Use heuristic: find the next sentence-like boundary within the first 15 words
		const snapped = snapToSentenceBoundaries(words, startWordIdx, endWordIdx);
		if (snapped.start > startWordIdx && snapped.start < startWordIdx + 15) {
			newStartIdx = snapped.start;
			console.log(`[BoundaryRefiner] Trim start: [${startWordIdx}] → [${newStartIdx}] (trimmed ${newStartIdx - startWordIdx} words)`);
		}
	}

	// Validate
	const finalStart = clamp(newStartIdx, 0, words.length - 2);
	const finalEnd = clamp(newEndIdx, finalStart + 1, words.length);

	// Safety: if trim adjustments would drop below minDur, revert to original
	if (minDurationSec > 0) {
		const finalDuration = words[finalEnd - 1].end - words[finalStart].start;
		if (finalDuration < minDurationSec && (assessment === "TRIM_END" || assessment === "TRIM_START")) {
			console.log(`[BoundaryRefiner] Skipping ${assessment}: would drop to ${finalDuration.toFixed(1)}s (min ${minDurationSec}s)`);
			return unchanged(segment, `Trim would reduce below ${minDurationSec}s minimum`, assessment);
		}
	}

	const wasAdjusted = finalStart !== startWordIdx || finalEnd !== endWordIdx;

	// Build note
	let adjustmentNote = "No changes needed";
	if (wasAdjusted) {
		const parts: string[] = [];
		if (finalStart < startWordIdx) {
			const added = words.slice(finalStart, startWordIdx).map(w => w.text).join(" ");
			parts.push(`Extended start by ${startWordIdx - finalStart} words: "…${added.slice(-60)}"`);
		} else if (finalStart > startWordIdx) {
			parts.push(`Trimmed ${finalStart - startWordIdx} words from start`);
		}
		if (finalEnd > endWordIdx) {
			const added = words.slice(endWordIdx, finalEnd).map(w => w.text).join(" ");
			parts.push(`Extended end by ${finalEnd - endWordIdx} words: "${added.slice(0, 60)}…"`);
		} else if (finalEnd < endWordIdx) {
			parts.push(`Trimmed ${endWordIdx - finalEnd} words from end`);
		}
		adjustmentNote = parts.join(". ");
	}

	return {
		startWordIdx: finalStart,
		endWordIdx: finalEnd,
		start_sec: Math.max(0, words[finalStart].start - 0.05),
		end_sec: words[finalEnd - 1].end + 0.05,
		wasAdjusted,
		adjustmentNote,
		assessment,
	};
}

// ─── Step 1: Thought Completeness Assessment ────────────────────────────────

type Assessment = "COMPLETE" | "MISSING_START" | "MISSING_END" | "MISSING_BOTH" | "TRIM_END" | "TRIM_START" | "UNKNOWN";

async function assessCompleteness(
	beforeText: string,
	clipText: string,
	afterText: string,
	title?: string,
): Promise<Assessment> {
	const engine = BrowserLLMEngine.getInstance();
	if (!boundaryModelReady(engine)) return "UNKNOWN";

	const titleCtx = title ? `The clip is titled: "${title}".\n\n` : "";

	const prompt = `${titleCtx}Below is a video clip transcript with context before and after it. The transcript has NO punctuation — it's raw speech-to-text output.

CONTEXT BEFORE THE CLIP:
"${beforeText.slice(-300)}"

=== CLIP START ===
"${clipText}"
=== CLIP END ===

CONTEXT AFTER THE CLIP:
"${afterText.slice(0, 300)}"

Analyze the clip boundaries:

1. Does the clip START mid-sentence or mid-thought? Look at the context before — is there a sentence or idea that the clip cuts into? For example, if the context says "we're not geared for" and the clip starts with "profitability right now", the start is cutting mid-sentence.

2. Does the clip END mid-sentence or mid-thought? Look at the context after — does the sentence continue past the clip? For example, if the clip ends with "and now we're a lot" and the context shows "of designers product managers", the end is cutting mid-sentence.

Reply with ONLY one of these words:
- COMPLETE (the clip starts and ends on complete thoughts)
- MISSING_START (the clip starts mid-sentence/mid-thought — needs to include words from before)
- MISSING_END (the clip ends mid-sentence/mid-thought — needs to include words from after)
- MISSING_BOTH (both the start and end cut mid-thought)
- TRIM_END (the clip OVERSHOOTS — the main thought ended a few words BEFORE the clip ends, and the clip includes the start of a new unrelated sentence)
- TRIM_START (the clip includes unnecessary filler words at the beginning before the real hook starts)`;

	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		try {
			const raw = await askBoundary(engine, prompt, {
				maxTokens: 15,
				temperature: 0.1, // very deterministic for classification
				systemPrompt: SYSTEM_PROMPT,
			});

			const upper = raw.trim().toUpperCase().replace(/[^A-Z_]/g, "");
			if (upper.includes("MISSING_BOTH")) return "MISSING_BOTH";
			if (upper.includes("TRIM_END")) return "TRIM_END";
			if (upper.includes("TRIM_START")) return "TRIM_START";
			if (upper.includes("MISSING_START")) return "MISSING_START";
			if (upper.includes("MISSING_END")) return "MISSING_END";
			if (upper.includes("COMPLETE")) return "COMPLETE";

			// Fallback: check for partial matches
			const hasMissingStart = upper.includes("START") || upper.includes("BEGIN");
			const hasMissingEnd = upper.includes("END") || upper.includes("TRAIL") || upper.includes("CUT");
			const hasTrim = upper.includes("TRIM") || upper.includes("OVERSHOOT") || upper.includes("EXTRA");
			if (hasTrim && upper.includes("END")) return "TRIM_END";
			if (hasTrim && upper.includes("START")) return "TRIM_START";
			if (hasMissingStart && hasMissingEnd) return "MISSING_BOTH";
			if (hasMissingStart) return "MISSING_START";
			if (hasMissingEnd) return "MISSING_END";

			console.warn(`[BoundaryRefiner] Unclear assessment response: "${raw.trim()}"`);
		} catch (err) {
			if (isLlmPause(err)) throw err;
			console.warn(`[BoundaryRefiner] Assessment attempt ${attempt} failed:`, err);
		}
	}

	// If we can't assess, assume something might be wrong — trigger refinement
	return "MISSING_BOTH";
}

// ─── Step 2: Find Where the Thought Actually Starts ─────────────────────────

async function findThoughtStart(
	words: SttWord[],
	contextStart: number,
	contextEnd: number,
	currentStartIdx: number,
	title?: string,
): Promise<number> {
	const engine = BrowserLLMEngine.getInstance();
	if (!boundaryModelReady(engine)) return currentStartIdx;

	// Build indexed transcript of the region before + beginning of clip
	const indexed = words.slice(contextStart, contextEnd)
		.map((w, i) => {
			const globalIdx = contextStart + i;
			const marker = globalIdx === currentStartIdx ? " >>>CURRENT_START>>>" : "";
			return `[${globalIdx}]${marker} ${w.text}`;
		})
		.join(" ");

	const titleCtx = title ? ` The clip is about: "${title}".` : "";

	const prompt = `This transcript is from speech (NO punctuation). The clip currently starts at the word marked >>>CURRENT_START>>> but it's cutting into the middle of a sentence or thought.${titleCtx}

Read the words BEFORE >>>CURRENT_START>>> and find where the thought/sentence actually BEGINS. Look for:
- The true start of the sentence (often after a pause or topic change)
- A natural opening word ("So", "And", "What", "We", "The", "I", etc.)
- The earliest word needed to make the opening sentence complete

Reply with ONLY the word index number [N] where the clip should start instead.

TRANSCRIPT:
${indexed}`;

	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		try {
			const raw = await askBoundary(engine, prompt, {
				maxTokens: 15,
				temperature: 0.2,
				systemPrompt: SYSTEM_PROMPT,
			});

			const idx = parseWordIndex(raw, contextStart, currentStartIdx + 5, currentStartIdx);
			if (idx !== null && idx <= currentStartIdx) {
				return idx;
			}
		} catch (err) {
			if (isLlmPause(err)) throw err;
			console.warn(`[BoundaryRefiner] findThoughtStart attempt ${attempt}:`, err);
		}
	}

	return currentStartIdx;
}

// ─── Step 3: Find Where the Thought Actually Ends ───────────────────────────

async function findThoughtEnd(
	words: SttWord[],
	contextStart: number,
	contextEnd: number,
	currentEndIdx: number,
	title?: string,
): Promise<number> {
	const engine = BrowserLLMEngine.getInstance();
	if (!boundaryModelReady(engine)) return currentEndIdx;

	// Build indexed transcript of end of clip + context after
	const indexed = words.slice(contextStart, contextEnd)
		.map((w, i) => {
			const globalIdx = contextStart + i;
			const marker = globalIdx === currentEndIdx - 1 ? " <<<CURRENT_END<<<" : "";
			return `[${globalIdx}] ${w.text}${marker}`;
		})
		.join(" ");

	const titleCtx = title ? ` The clip is about: "${title}".` : "";

	const prompt = `This transcript is from speech (NO punctuation). The clip currently ends after the word marked <<<CURRENT_END<<< but it's cutting off mid-sentence or mid-thought.${titleCtx}

Read the words AFTER <<<CURRENT_END<<< and find where the thought/sentence actually ENDS. Look for:
- The last word that completes the current sentence or idea
- A natural stopping point before a new topic begins
- A word that provides a satisfying conclusion (not trailing off)

The end index is EXCLUSIVE — the word at this index is NOT included in the clip.

Reply with ONLY the word index number [N] where the clip should end (exclusive).

TRANSCRIPT:
${indexed}`;

	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		try {
			const raw = await askBoundary(engine, prompt, {
				maxTokens: 15,
				temperature: 0.2,
				systemPrompt: SYSTEM_PROMPT,
			});

			const idx = parseWordIndex(raw, currentEndIdx - 5, contextEnd, currentEndIdx);
			// Allow BOTH extending AND trimming
			if (idx !== null && idx !== currentEndIdx) {
				return idx;
			}
		} catch (err) {
			if (isLlmPause(err)) throw err;
			console.warn(`[BoundaryRefiner] findThoughtEnd attempt ${attempt}:`, err);
		}
	}

	// Fallback: use heuristic to find the nearest sentence boundary
	const heuristic = findNearestSentenceEnd(words, currentEndIdx, CONTEXT_WORDS_AFTER);
	if (heuristic !== currentEndIdx) {
		console.log(`[BoundaryRefiner] Heuristic end boundary: ${currentEndIdx} → ${heuristic}`);
		return heuristic;
	}

	return currentEndIdx;
}

// ─── Word Index Parser ──────────────────────────────────────────────────────

/**
 * Parse the LLM output to extract a word index number.
 * Very forgiving — handles "42", "[42]", "Word 42", "The best index is 42", etc.
 */
function parseWordIndex(raw: string, minIdx: number, maxIdx: number, fallback: number): number | null {
	const text = raw.trim();

	// Try to find all numbers in the output
	const numbers = text.match(/\d+/g);
	if (!numbers || numbers.length === 0) return null;

	// Prefer numbers that are valid word indexes (within range)
	let bestNum = fallback;
	let found = false;

	for (const numStr of numbers) {
		const num = parseInt(numStr, 10);
		if (num >= minIdx && num <= maxIdx) {
			// If this is the first valid number, use it (LLM usually puts the answer first)
			if (!found) {
				bestNum = num;
				found = true;
			}
		}
	}

	return found ? bestNum : null;
}

// ─── Batch Refinement ───────────────────────────────────────────────────────

/** Max passes for convergence. */
const MAX_CONVERGENCE_PASSES = 3;

/**
 * Refine boundaries for multiple segments with MULTI-PASS CONVERGENCE.
 *
 * Loops up to 3 times. After each pass, any segment that isn't assessed
 * as COMPLETE gets refined again with its updated boundaries.
 * Stops early if all segments converge to COMPLETE.
 */
export async function refineAllBoundaries(
	words: SttWord[],
	segments: SegmentToRefine[],
	onProgress?: (done: number, total: number, result: RefinedBoundary) => void,
	minDurationSec = 0,
): Promise<RefinedBoundary[]> {
	let current = segments.map(s => ({ ...s }));
	let results: RefinedBoundary[] = [];

	for (let pass = 1; pass <= MAX_CONVERGENCE_PASSES; pass++) {
		console.log(`[BoundaryRefiner] ══ Pass ${pass}/${MAX_CONVERGENCE_PASSES} (${current.length} segments) ══`);
		results = [];

		for (let i = 0; i < current.length; i++) {
			const seg = current[i];
			console.log(`[BoundaryRefiner] ${pass}.${i + 1}/${current.length}: "${seg.title || "Untitled"}"`);

			const refined = await refineSegmentBoundary(words, seg, minDurationSec);
			results.push(refined);

			if (onProgress) {
				onProgress(i + 1, current.length, refined);
			}
		}

		// Check convergence: how many are NOT complete?
		const incomplete = results.filter(r => r.assessment !== "COMPLETE" && r.wasAdjusted);
		const completeCount = results.filter(r => r.assessment === "COMPLETE").length;

		console.log(`[BoundaryRefiner] Pass ${pass} done: ${completeCount}/${results.length} COMPLETE, ${incomplete.length} adjusted`);

		if (incomplete.length === 0 || pass === MAX_CONVERGENCE_PASSES) {
			break;
		}

		// Update segments with refined boundaries for next pass
		current = results.map((r, i) => ({
			startWordIdx: r.startWordIdx,
			endWordIdx: r.endWordIdx,
			start_sec: r.start_sec,
			end_sec: r.end_sec,
			title: segments[i]?.title,
		}));
	}

	const adjustedCount = results.filter((r) => r.wasAdjusted).length;
	const assessments = results.reduce((acc, r) => {
		acc[r.assessment] = (acc[r.assessment] || 0) + 1;
		return acc;
	}, {} as Record<string, number>);
	console.log(`[BoundaryRefiner] Final: ${adjustedCount}/${results.length} clips adjusted. Assessments:`, assessments);

	return results;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function unchanged(segment: SegmentToRefine, note: string, assessment: Assessment = "UNKNOWN"): RefinedBoundary {
	return {
		startWordIdx: segment.startWordIdx,
		endWordIdx: segment.endWordIdx,
		start_sec: segment.start_sec,
		end_sec: segment.end_sec,
		wasAdjusted: false,
		adjustmentNote: note,
		assessment,
	};
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

// ─── Trim End: Find where the thought ACTUALLY ends (earlier) ───────────────

/**
 * When a clip overshoots, ask the LLM to find where the main thought
 * actually concluded WITHIN the clip (i.e., an earlier endpoint).
 */
async function findThoughtTrimEnd(
	words: SttWord[],
	contextStart: number,
	contextEnd: number,
	currentEndIdx: number,
	title?: string,
): Promise<number> {
	const engine = BrowserLLMEngine.getInstance();
	if (!boundaryModelReady(engine)) {
		// Fallback to heuristic
		return findNearestSentenceEnd(words, currentEndIdx, -30);
	}

	// Show the last ~40 words of the clip with indexes
	const showStart = Math.max(contextStart, currentEndIdx - 40);
	const indexed = words.slice(showStart, currentEndIdx)
		.map((w, i) => {
			const globalIdx = showStart + i;
			return `[${globalIdx}] ${w.text}`;
		})
		.join(" ");

	const titleCtx = title ? ` The clip is about: "${title}".` : "";

	const prompt = `This transcript is from speech (NO punctuation). The clip includes too many words at the end — the main thought/sentence finished a few words BEFORE the clip ends.${titleCtx}

Here are the LAST words of the clip. The clip currently ends after word [${currentEndIdx - 1}].

Find where the main thought ACTUALLY ENDS — the last word of the final COMPLETE sentence. The clip should stop right after that word.

Look for:
- The natural conclusion of the main point
- Where a new, unrelated sentence begins
- Common trailing words that start a new thought (so, and, but, um, like, you know, I mean)
- Any words that feel like they belong to a different idea

Reply with ONLY the word index [N] where the clip should end (exclusive — the word at N is NOT included).

TRANSCRIPT:
${indexed}`;

	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		try {
			const raw = await askBoundary(engine, prompt, {
				maxTokens: 15,
				temperature: 0.2,
				systemPrompt: SYSTEM_PROMPT,
			});

			const idx = parseWordIndex(raw, showStart + 5, currentEndIdx, currentEndIdx);
			if (idx !== null && idx < currentEndIdx && idx > showStart + 5) {
				return idx;
			}
		} catch (err) {
			if (isLlmPause(err)) throw err;
			console.warn(`[BoundaryRefiner] findThoughtTrimEnd attempt ${attempt}:`, err);
		}
	}

	// Fallback: use heuristic
	return findNearestSentenceEnd(words, currentEndIdx, -30);
}

// ─── Heuristic Sentence Boundary Detection ──────────────────────────────────

/** Words that commonly start a new sentence in speech. */
const SENTENCE_STARTERS = new Set([
	"so", "and", "but", "now", "well", "okay", "ok", "right",
	"look", "listen", "see", "think", "basically", "actually",
	"honestly", "like", "you", "we", "they", "he", "she", "it",
	"the", "this", "that", "what", "when", "where", "how", "why",
	"i", "my", "our", "let", "if", "because", "since", "also",
	"anyway", "alright", "yeah", "yes", "no", "um", "uh",
]);

/**
 * Find natural sentence boundaries near the start/end of a clip.
 * Uses two signals:
 *   1. Pause gaps between words (> 400ms usually indicates a sentence break)
 *   2. Common sentence-starting words after pauses
 *
 * Only adjusts by a few words (±5) to avoid major changes.
 */
function snapToSentenceBoundaries(
	words: SttWord[],
	startIdx: number,
	endIdx: number,
): { start: number; end: number } {
	let bestStart = startIdx;
	let bestEnd = endIdx;

	// ── Snap start: look for sentence boundary in first 8 words ──
	const startSearchEnd = Math.min(startIdx + 8, endIdx - 5);
	let bestStartScore = 0;

	for (let i = startIdx; i < startSearchEnd; i++) {
		const word = words[i];
		const prevWord = i > 0 ? words[i - 1] : null;
		const gap = prevWord ? (word.start - prevWord.end) * 1000 : 0;

		let score = 0;
		// Pause before this word
		if (gap >= SENTENCE_PAUSE_MS) score += 3;
		if (gap >= 200) score += 1;
		// Word is a sentence starter
		if (SENTENCE_STARTERS.has(word.text.toLowerCase())) score += 2;
		// Capital letter (if text is capitalized)
		if (word.text[0] === word.text[0].toUpperCase() && /[A-Z]/.test(word.text[0])) score += 1;

		if (score > bestStartScore && score >= 3) {
			bestStartScore = score;
			bestStart = i;
		}
	}

	// ── Snap end: look for sentence boundary in last 8 words ──
	const endSearchStart = Math.max(endIdx - 8, bestStart + 5);
	let bestEndScore = 0;

	for (let i = endIdx; i > endSearchStart; i--) {
		if (i >= words.length) continue;
		const word = words[i];
		const prevWord = i > 0 ? words[i - 1] : null;
		const gap = prevWord ? (word.start - prevWord.end) * 1000 : 0;

		let score = 0;
		// Big pause BEFORE this word means the previous word ended a sentence
		if (gap >= SENTENCE_PAUSE_MS) score += 3;
		if (gap >= 200) score += 1;
		// This word starts a new sentence → previous word ends one
		if (SENTENCE_STARTERS.has(word.text.toLowerCase())) score += 2;

		if (score > bestEndScore && score >= 3) {
			bestEndScore = score;
			bestEnd = i; // exclusive: this word is the start of the NEXT sentence
		}
	}

	return { start: bestStart, end: bestEnd };
}

/**
 * Find the nearest sentence-like ending point near currentEndIdx.
 * Uses pause gaps in speech timing to detect sentence boundaries.
 *
 * @param searchRange Positive = look forward, negative = look backward
 */
function findNearestSentenceEnd(
	words: SttWord[],
	currentEndIdx: number,
	searchRange: number,
): number {
	const forward = searchRange > 0;
	const absRange = Math.abs(searchRange);

	let bestIdx = currentEndIdx;
	let bestGap = 0;

	if (forward) {
		// Look for the next big pause AFTER currentEndIdx
		const limit = Math.min(words.length - 1, currentEndIdx + absRange);
		for (let i = currentEndIdx; i <= limit; i++) {
			if (i + 1 >= words.length) break;
			const gap = (words[i + 1].start - words[i].end) * 1000;
			if (gap >= SENTENCE_PAUSE_MS && gap > bestGap) {
				bestGap = gap;
				bestIdx = i + 1; // exclusive end: include word[i], not word[i+1]
			}
		}
	} else {
		// Look for the last big pause BEFORE currentEndIdx (trim mode)
		const limit = Math.max(0, currentEndIdx - absRange);
		for (let i = currentEndIdx - 1; i >= limit; i--) {
			if (i <= 0) break;
			const gap = (words[i].start - words[i - 1].end) * 1000;
			if (gap >= SENTENCE_PAUSE_MS && gap > bestGap) {
				bestGap = gap;
				bestIdx = i; // exclusive end: word[i] is the first word of the NEW sentence
			}
		}
	}

	return bestIdx;
}
