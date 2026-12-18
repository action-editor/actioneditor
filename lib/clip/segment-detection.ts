/**
 * clip-segment-detection.ts — Detect clip-worthy segments from STT word timestamps.
 *
 * Strategy: split on sentence boundaries at natural pause points, prefer segments
 * that are 30-60 seconds long (configurable). Score by completeness and length.
 */

export interface SttWord {
	text: string;
	start: number;
	end: number;
}

export interface DetectedSegment {
	start_sec: number;
	end_sec: number;
	text: string;
	score: number;
	word_count: number;
}

export interface DetectionOptions {
	/** Minimum clip length in seconds. Default: 15 */
	minDurationSec?: number;
	/** Maximum clip length in seconds. Default: 60 */
	maxDurationSec?: number;
	/** Ideal clip length in seconds. Default: 40 */
	idealDurationSec?: number;
	/** Minimum pause (seconds) between words to consider a natural break. Default: 0.6 */
	pauseThresholdSec?: number;
	/** Maximum number of segments to return. Default: 50 */
	maxSegments?: number;
}

const SENTENCE_END = /[.!?]$/;

/** Common words that typically start a new sentence/thought in spoken transcripts. */
const SENTENCE_STARTERS = new Set([
	"so", "and", "but", "now", "then", "well", "okay", "look",
	"because", "basically", "actually", "honestly", "right",
	"the", "this", "that", "what", "when", "where", "how", "why", "who",
	"i", "we", "you", "they", "it", "he", "she",
	"if", "for", "like", "one", "my", "our",
]);

function isSentenceEnd(word: string): boolean {
	return SENTENCE_END.test(word.trim());
}

/**
 * Check if a word index is a natural break point — either after punctuation
 * OR at a significant pause in speech (common in unpunctuated STT output).
 */
function isNaturalBreak(words: SttWord[], idx: number): boolean {
	if (idx <= 0 || idx >= words.length) return true;

	// Previous word ends with sentence punctuation
	if (isSentenceEnd(words[idx - 1].text)) return true;

	// Significant pause between words (>= 0.3s indicates a thought boundary)
	const gap = words[idx].start - words[idx - 1].end;
	if (gap >= 0.3) return true;

	// Current word is a common sentence starter after a short pause (>= 0.15s)
	if (gap >= 0.15 && SENTENCE_STARTERS.has(words[idx].text.toLowerCase())) return true;

	return false;
}

/**
 * Find natural break points (sentence endings followed by pauses).
 */
function findBreakPoints(words: SttWord[], pauseThreshold: number): number[] {
	const breaks: number[] = [0];

	for (let i = 0; i < words.length - 1; i++) {
		const gap = words[i + 1].start - words[i].end;
		const sentenceEnd = isSentenceEnd(words[i].text);

		if (sentenceEnd && gap >= pauseThreshold * 0.5) {
			breaks.push(i + 1);
		} else if (gap >= pauseThreshold) {
			breaks.push(i + 1);
		}
	}

	breaks.push(words.length);
	return [...new Set(breaks)].sort((a, b) => a - b);
}

/**
 * Score a candidate segment based on boundary quality, duration, and density.
 * Heavily favors clips that start and end on natural thought boundaries.
 */
function scoreSegment(
	words: SttWord[],
	startIdx: number,
	endIdx: number,
	idealDuration: number,
): number {
	if (endIdx <= startIdx) return 0;

	const duration = words[endIdx - 1].end - words[startIdx].start;
	if (duration <= 0) return 0;

	// Duration score (0-1): how close to ideal length
	const durationDiff = Math.abs(duration - idealDuration);
	const durationScore = Math.max(0, 1 - durationDiff / idealDuration);

	// Boundary score (0-1): does the clip start/end at natural thought boundaries?
	const startsClean = isNaturalBreak(words, startIdx);
	const endsClean = isNaturalBreak(words, endIdx);
	const boundaryScore = (startsClean ? 0.5 : 0) + (endsClean ? 0.5 : 0);

	// Word density score (0-1): higher density = more content
	const wordCount = endIdx - startIdx;
	const wordsPerSec = wordCount / duration;
	const densityScore = Math.min(1, wordsPerSec / 3);

	// Mid-sentence penalty: if we cut mid-sentence, apply a strong penalty
	const midSentencePenalty = (!startsClean || !endsClean) ? 0.15 : 0;

	// Weighted combination: boundaries matter MOST
	return Math.max(0,
		boundaryScore * 0.45 +
		durationScore * 0.30 +
		densityScore * 0.10 +
		0.15 - // base score
		midSentencePenalty
	);
}

/**
 * Detect clip-worthy segments from STT word timestamps.
 */
export function detectSegments(
	words: SttWord[],
	options?: DetectionOptions,
): DetectedSegment[] {
	const minDur = options?.minDurationSec ?? 8;
	const maxDur = options?.maxDurationSec ?? 90;
	const idealDur = options?.idealDurationSec ?? 30;
	const pauseThreshold = options?.pauseThresholdSec ?? 0.4;
	const maxSegments = options?.maxSegments ?? 50;

	if (!words || words.length < 3) return [];

	const breaks = findBreakPoints(words, pauseThreshold);
	const candidates: DetectedSegment[] = [];

	for (let i = 0; i < breaks.length - 1; i++) {
		for (let j = i + 1; j < breaks.length; j++) {
			const startIdx = breaks[i];
			const endIdx = breaks[j];

			const duration = words[endIdx - 1].end - words[startIdx].start;

			if (duration < minDur) continue;
			if (duration > maxDur) break;

			const score = scoreSegment(words, startIdx, endIdx, idealDur);
			const segmentWords = words.slice(startIdx, endIdx);
			const text = segmentWords.map((w) => w.text).join(" ");

			candidates.push({
				start_sec: Math.max(0, words[startIdx].start - 0.1),
				end_sec: words[endIdx - 1].end + 0.1,
				text,
				score,
				word_count: segmentWords.length,
			});
		}
	}

	candidates.sort((a, b) => b.score - a.score);

	// De-duplicate overlapping segments (greedy: keep highest-scored first)
	const selected: DetectedSegment[] = [];
	for (const seg of candidates) {
		if (selected.length >= maxSegments) break;

		const overlaps = selected.some(
			(s) => seg.start_sec < s.end_sec && seg.end_sec > s.start_sec,
		);
		if (!overlaps) {
			selected.push(seg);
		}
	}

	selected.sort((a, b) => a.start_sec - b.start_sec);
	return selected;
}

/** Pause/sentence clips with the metadata Generate Ideas Now / the panel persist. */
export interface HeuristicClipIdea extends DetectedSegment {
	title: string;
	reason: string;
	hook_quality: number;
	completeness: number;
	engagement: number;
	suggested_platform: string;
	detection_method: "heuristic";
}

export interface HeuristicClipOptions extends DetectionOptions {
	existingClipRanges?: Array<{ start_sec: number; end_sec: number }>;
}

/**
 * Deterministic clip ideas from pause/sentence breaks. Used when the quote-LLM
 * returns nothing (or the loaded model is too small to quote reliably).
 */
export function heuristicClipIdeas(
	words: SttWord[],
	options?: HeuristicClipOptions,
): HeuristicClipIdea[] {
	const minDur = options?.minDurationSec ?? 8;
	const maxDur = options?.maxDurationSec ?? 90;
	const cap =
		typeof options?.maxSegments === "number" && Number.isFinite(options.maxSegments)
			? Math.max(1, Math.round(options.maxSegments))
			: 50;
	const idealDur = Math.min(maxDur, Math.max(minDur, options?.idealDurationSec ?? 40));
	const avoid = options?.existingClipRanges ?? [];
	const raw = detectSegments(words, {
		...options,
		minDurationSec: minDur,
		maxDurationSec: maxDur,
		idealDurationSec: idealDur,
		maxSegments: cap + avoid.length,
	});
	const picked: HeuristicClipIdea[] = [];
	for (const seg of raw) {
		if (picked.length >= cap) break;
		const overlapsExisting = avoid.some(
			(r) => seg.start_sec < r.end_sec && seg.end_sec > r.start_sec,
		);
		const overlapsPicked = picked.some(
			(s) => seg.start_sec < s.end_sec && seg.end_sec > s.start_sec,
		);
		if (overlapsExisting || overlapsPicked) continue;
		const tokens = seg.text.trim().split(/\s+/).filter(Boolean);
		const title =
			tokens.slice(0, 8).join(" ") + (tokens.length > 8 ? "…" : "");
		const score10 = Math.round(Math.max(0, Math.min(1, seg.score)) * 10);
		picked.push({
			...seg,
			title: title || "Clip",
			reason:
				"Pause/sentence-boundary heuristic — the quote LLM did not return a matchable clip.",
			hook_quality: score10,
			completeness: score10,
			engagement: score10,
			suggested_platform: "all",
			detection_method: "heuristic",
		});
	}
	return picked;
}

// ─── Unified AI-First Detection ──────────────────────────────────────────────

/**
 * Detect clip-worthy segments using the LLM if available, falling back to heuristics.
 *
 * This is the recommended entry point for new code — it transparently handles
 * WebGPU availability, engine initialization, and fallback.
 */
export async function detectSegmentsWithAI(
	words: SttWord[],
	options?: DetectionOptions & {
		/** Set to false to skip LLM and use heuristic only. Default: true */
		useLLM?: boolean;
		/** Called with chunk progress during LLM analysis. */
		onChunkProgress?: (info: { done: number; total: number; chunkStartSec: number; chunkEndSec: number; chunkWords: number; phase: "analyzing" | "parsing" | "scoring" | "refining" | "quality" | "done"; clipsFoundSoFar: number }) => void;
		/** Set to false to skip automatic boundary refinement. Default: true */
		refineBoundaries?: boolean;
		/** Set to false to skip the quality pipeline. Default: true */
		runQualityPipeline?: boolean;
		/** Which pass this is (1-based). Default: 1 */
		passNumber?: number;
		/** Existing clip time ranges to avoid (for multi-pass). */
		existingClipRanges?: Array<{ start_sec: number; end_sec: number }>;
	},
): Promise<DetectedSegment[]> {
	if (options?.useLLM !== false) {
		try {
			// Dynamic import to avoid loading LLM code when not needed
			const { isLLMAvailable, detectSegmentsLLM } = await import("./segment-detection-llm");
			const available = await isLLMAvailable();

			if (available) {
				const llm = await detectSegmentsLLM(words, options);
				if (llm.length > 0) return llm;
			}
		} catch (err) {
			console.warn("[ClipDetection] LLM detection failed, falling back to heuristic:", err);
		}
	}

	return heuristicClipIdeas(words, options);
}
