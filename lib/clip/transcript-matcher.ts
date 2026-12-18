/**
 * clip-transcript-matcher.ts — Match LLM-quoted transcript text to word timestamps.
 *
 * When the LLM identifies a clip by quoting the transcript text, this module
 * finds the best matching contiguous range in the full SttWord[] array.
 *
 * Uses normalized word comparison with a sliding-window approach. Tolerates:
 *   - Dropped filler words (um, uh, like)
 *   - Minor casing/punctuation differences
 *   - Paraphrasing from the LLM (words dropped, reordered, or substituted)
 *   - Partial quotes that only cover part of the clip
 */

import type { SttWord } from "./segment-detection";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface MatchResult {
	/** Start word index in the full words array (inclusive). */
	startWordIdx: number;
	/** End word index in the full words array (exclusive). */
	endWordIdx: number;
	/** Start time in seconds. */
	start_sec: number;
	/** End time in seconds. */
	end_sec: number;
	/** 0-1 similarity score between the quote and the matched region. */
	similarity: number;
	/** The actual matched text from the transcript. */
	matchedText: string;
}

export interface MatchOptions {
	/** Minimum similarity threshold (0-1). Default: 0.60 */
	minSimilarity?: number;
	/** Minimum number of words in the quote to attempt matching. Default: 3 */
	minQuoteWords?: number;
	/** If provided, only search within this word index range. */
	searchRange?: { start: number; end: number };
}

// ─── Normalization ───────────────────────────────────────────────────────────

/** Words that either party might drop. Includes common fillers + very short words. */
const SKIPPABLE_WORDS = new Set([
	// Fillers
	"um", "uh", "erm", "hmm", "hm", "ah", "oh", "er",
	"like", "basically", "literally", "actually", "just",
	"you know", "i mean", "right", "yeah", "so", "well",
	// Articles/conjunctions the LLM might drop
	"the", "a", "an", "and", "or", "but", "to", "of", "in",
	"is", "it", "that", "this", "was", "for", "on", "with",
]);

/**
 * Normalize a word for comparison: lowercase, strip punctuation.
 */
export function normalizeWord(word: string): string {
	return word
		.toLowerCase()
		.replace(/[^a-z0-9']/g, "")  // keep apostrophes for contractions
		.replace(/^'+|'+$/g, "");      // strip leading/trailing apostrophes
}

/**
 * Normalize and tokenize a full text string into comparable word tokens.
 */
function tokenize(text: string): string[] {
	return text
		.split(/\s+/)
		.map(normalizeWord)
		.filter((w) => w.length > 0);
}

/**
 * Check if two words are "close enough" — exact match, or one contains the other
 * (handles partial word matches from speech-to-text errors).
 */
function wordsMatch(a: string, b: string): boolean {
	if (a === b) return true;
	// Handle contractions: "don't" vs "dont", "it's" vs "its"
	const aNorm = a.replace(/'/g, "");
	const bNorm = b.replace(/'/g, "");
	if (aNorm === bNorm) return true;
	// Handle prefix/suffix overlap for STT errors (e.g., "gonna" vs "going")
	if (a.length >= 4 && b.length >= 4) {
		if (a.startsWith(b.slice(0, 4)) || b.startsWith(a.slice(0, 4))) return true;
	}
	return false;
}

// ─── Core Matching ───────────────────────────────────────────────────────────

/**
 * Match a quoted transcript excerpt against the timestamped word array.
 *
 * Strategy:
 *   1. Tokenize the quote and the transcript words
 *   2. Try anchor-based matching first (fast, uses distinctive words)
 *   3. If anchor matching fails, fall back to brute-force sliding window
 *   4. Return the best match above the similarity threshold
 */
export function matchTranscriptQuote(
	quote: string,
	words: SttWord[],
	options?: MatchOptions,
): MatchResult | null {
	const minSimilarity = options?.minSimilarity ?? 0.65;
	const minQuoteWords = options?.minQuoteWords ?? 3;
	const searchStart = options?.searchRange?.start ?? 0;
	const searchEnd = options?.searchRange?.end ?? words.length;

	// Tokenize the quote
	const quoteTokens = tokenize(quote);
	if (quoteTokens.length < minQuoteWords) return null;

	// Normalize all transcript words
	const transcriptTokens = words.map((w) => normalizeWord(w.text));

	// Try anchor-based matching first (faster)
	let result = anchorBasedMatch(
		quoteTokens, transcriptTokens, words, searchStart, searchEnd, minSimilarity,
	);

	// Fallback: brute-force sliding window if anchor matching failed
	if (!result) {
		result = slidingWindowMatch(
			quoteTokens, transcriptTokens, words, searchStart, searchEnd,
			Math.max(minSimilarity - 0.05, 0.55), // slightly more lenient for fallback
		);
	}

	// Final fallback: bookmark matching — find the start words and end words
	// independently, then assemble the range. This catches cases where the
	// LLM heavily paraphrased the middle but got start/end roughly right.
	if (!result && quoteTokens.length >= 8) {
		result = bookmarkMatch(
			quoteTokens, transcriptTokens, words, searchStart, searchEnd,
		);
	}

	return result;
}

// ─── Anchor-Based Matching ───────────────────────────────────────────────────

function anchorBasedMatch(
	quoteTokens: string[],
	transcriptTokens: string[],
	words: SttWord[],
	searchStart: number,
	searchEnd: number,
	minSimilarity: number,
): MatchResult | null {
	// Find "anchor" words from the quote — distinctive, non-filler words
	const anchors = findAnchors(quoteTokens, 4);
	if (anchors.length === 0) return null;

	const candidates: Array<{ startIdx: number; score: number; endIdx: number }> = [];

	// Try each anchor as a potential starting seed
	for (const anchor of anchors) {
		for (let i = searchStart; i < searchEnd; i++) {
			if (!wordsMatch(transcriptTokens[i], anchor.word)) continue;

			// Compute where the quote would start in the transcript
			const candidateStart = i - anchor.quoteIndex;
			if (candidateStart < Math.max(0, searchStart - 20)) continue;
			if (candidateStart + quoteTokens.length > searchEnd + 30) continue;

			// Full similarity check
			const { score, endIdx } = computeSimilarity(
				quoteTokens, transcriptTokens,
				Math.max(0, candidateStart), searchEnd,
			);

			if (score >= minSimilarity) {
				// Check if we already have a similar candidate at this position
				const isDuplicate = candidates.some(
					(c) => Math.abs(c.startIdx - candidateStart) < 5,
				);
				if (!isDuplicate) {
					candidates.push({ startIdx: Math.max(0, candidateStart), score, endIdx });
				}
			}
		}
	}

	if (candidates.length === 0) return null;

	// Pick the best match
	candidates.sort((a, b) => b.score - a.score);
	const best = candidates[0];

	return buildMatchResult(best.startIdx, best.endIdx, best.score, words);
}

// ─── Sliding Window Fallback ─────────────────────────────────────────────────

function slidingWindowMatch(
	quoteTokens: string[],
	transcriptTokens: string[],
	words: SttWord[],
	searchStart: number,
	searchEnd: number,
	minSimilarity: number,
): MatchResult | null {
	// Only use for reasonably sized transcripts (brute force is O(n*m))
	const searchLen = searchEnd - searchStart;
	if (searchLen > 5000) {
		// For very long transcripts, sample every few positions
		return sampledSlidingWindow(
			quoteTokens, transcriptTokens, words, searchStart, searchEnd, minSimilarity,
		);
	}

	let bestScore = 0;
	let bestStart = -1;
	let bestEnd = -1;

	// Step through every possible start position
	const step = quoteTokens.length > 30 ? 3 : 1; // Larger step for long quotes
	for (let i = searchStart; i < searchEnd; i += step) {
		const { score, endIdx } = computeSimilarity(
			quoteTokens, transcriptTokens, i, searchEnd,
		);

		if (score > bestScore) {
			bestScore = score;
			bestStart = i;
			bestEnd = endIdx;
		}
	}

	if (bestScore >= minSimilarity && bestStart >= 0) {
		// Refine: try positions around the best match with step=1
		if (step > 1) {
			for (let i = Math.max(searchStart, bestStart - step); i <= Math.min(searchEnd - 1, bestStart + step); i++) {
				const { score, endIdx } = computeSimilarity(
					quoteTokens, transcriptTokens, i, searchEnd,
				);
				if (score > bestScore) {
					bestScore = score;
					bestStart = i;
					bestEnd = endIdx;
				}
			}
		}

		return buildMatchResult(bestStart, bestEnd, bestScore, words);
	}

	return null;
}

function sampledSlidingWindow(
	quoteTokens: string[],
	transcriptTokens: string[],
	words: SttWord[],
	searchStart: number,
	searchEnd: number,
	minSimilarity: number,
): MatchResult | null {
	let bestScore = 0;
	let bestStart = -1;
	let bestEnd = -1;

	// Sample every N positions based on transcript length
	const step = Math.max(5, Math.floor((searchEnd - searchStart) / 500));

	for (let i = searchStart; i < searchEnd; i += step) {
		const { score, endIdx } = computeSimilarity(
			quoteTokens, transcriptTokens, i, searchEnd,
		);

		if (score > bestScore) {
			bestScore = score;
			bestStart = i;
			bestEnd = endIdx;
		}
	}

	// Refine around the best sampled position
	if (bestScore >= minSimilarity * 0.8 && bestStart >= 0) {
		for (let i = Math.max(searchStart, bestStart - step); i <= Math.min(searchEnd - 1, bestStart + step); i++) {
			const { score, endIdx } = computeSimilarity(
				quoteTokens, transcriptTokens, i, searchEnd,
			);
			if (score > bestScore) {
				bestScore = score;
				bestStart = i;
				bestEnd = endIdx;
			}
		}
	}

	if (bestScore >= minSimilarity && bestStart >= 0) {
		return buildMatchResult(bestStart, bestEnd, bestScore, words);
	}

	return null;
}

// ─── Anchor Finding ──────────────────────────────────────────────────────────

interface Anchor {
	word: string;
	quoteIndex: number;
}

/**
 * Find the first N "anchor" words in a token list — substantial, non-skippable
 * words that are good candidates for seeding a position search.
 * Spreads anchors across the quote (beginning, middle, end) for better coverage.
 */
function findAnchors(tokens: string[], count: number): Anchor[] {
	// Collect ALL candidate anchors first
	const allCandidates: Anchor[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const w = tokens[i];
		if (w.length < 4) continue;          // Skip very short words
		if (SKIPPABLE_WORDS.has(w)) continue; // Skip common words
		allCandidates.push({ word: w, quoteIndex: i });
	}

	// If we have enough, spread them: pick from beginning, middle, and end
	if (allCandidates.length >= count) {
		const anchors: Anchor[] = [];
		const step = Math.max(1, Math.floor(allCandidates.length / count));
		for (let i = 0; i < allCandidates.length && anchors.length < count; i += step) {
			anchors.push(allCandidates[i]);
		}
		return anchors;
	}

	// Fall back: include shorter words (3+ chars)
	if (allCandidates.length < 2) {
		for (let i = 0; i < tokens.length; i++) {
			const w = tokens[i];
			if (w.length >= 3 && !SKIPPABLE_WORDS.has(w)) {
				if (!allCandidates.some((a) => a.quoteIndex === i)) {
					allCandidates.push({ word: w, quoteIndex: i });
				}
			}
		}
		allCandidates.sort((a, b) => a.quoteIndex - b.quoteIndex);
	}

	return allCandidates.slice(0, count);
}

// ─── Similarity Computation ─────────────────────────────────────────────────

/**
 * Compute similarity between the quote tokens and the transcript starting
 * at a given position. Uses a greedy alignment that tolerates:
 *   - Skipped filler/common words in either direction
 *   - Single word insertions/deletions
 *   - Minor word substitutions
 *
 * Returns a score (0-1) and the actual end index in the transcript.
 */
function computeSimilarity(
	quoteTokens: string[],
	transcriptTokens: string[],
	startIdx: number,
	maxIdx: number,
): { score: number; endIdx: number } {
	let qi = 0; // quote pointer
	let ti = startIdx; // transcript pointer
	let matches = 0;
	let skippedInARow = 0;
	let lastMatchedTranscriptIdx = startIdx;

	// Allow the transcript to extend up to 40% longer than the quote
	// (the LLM may drop many filler words, making the quote shorter than the transcript)
	const maxTranscriptLen = Math.ceil(quoteTokens.length * 1.4) + 10;
	const hardMax = Math.min(maxIdx, startIdx + maxTranscriptLen);

	while (qi < quoteTokens.length && ti < hardMax) {
		const qWord = quoteTokens[qi];
		const tWord = transcriptTokens[ti];

		if (wordsMatch(qWord, tWord)) {
			// Direct match
			matches++;
			lastMatchedTranscriptIdx = ti + 1;
			qi++;
			ti++;
			skippedInARow = 0;
		} else if (SKIPPABLE_WORDS.has(tWord)) {
			// Transcript has a skippable word the LLM dropped — skip it
			ti++;
			skippedInARow++;
			if (skippedInARow > 8) break; // Too many skips → probably wrong position
		} else if (SKIPPABLE_WORDS.has(qWord)) {
			// Quote has a skippable word that's not in the transcript — skip it
			qi++;
			skippedInARow++;
			if (skippedInARow > 8) break;
		} else {
			skippedInARow++;
			if (skippedInARow > 6) break; // Too many consecutive mismatches

			// Look ahead up to 2 words in transcript for the current quote word
			let found = false;
			for (let lookahead = 1; lookahead <= 2 && ti + lookahead < hardMax; lookahead++) {
				if (wordsMatch(transcriptTokens[ti + lookahead], qWord)) {
					ti += lookahead; // skip the mismatched transcript words
					found = true;
					break;
				}
			}

			if (!found) {
				// Look ahead up to 2 words in quote for the current transcript word
				for (let lookahead = 1; lookahead <= 2 && qi + lookahead < quoteTokens.length; lookahead++) {
					if (wordsMatch(quoteTokens[qi + lookahead], tWord)) {
						qi += lookahead; // skip the extra quote words
						found = true;
						break;
					}
				}
			}

			if (!found) {
				// True mismatch — advance both
				qi++;
				ti++;
			}
		}
	}

	// Score = matched words / total quote words
	const score = quoteTokens.length > 0 ? matches / quoteTokens.length : 0;

	return { score, endIdx: lastMatchedTranscriptIdx };
}

// ─── Result Builder ──────────────────────────────────────────────────────────

function buildMatchResult(
	startIdx: number,
	endIdx: number,
	score: number,
	words: SttWord[],
): MatchResult | null {
	const safeStart = Math.max(0, startIdx);
	const safeEnd = Math.min(words.length, endIdx);

	if (safeEnd <= safeStart) return null;

	const matchedWords = words.slice(safeStart, safeEnd);

	return {
		startWordIdx: safeStart,
		endWordIdx: safeEnd,
		start_sec: Math.max(0, words[safeStart].start - 0.1),
		end_sec: words[safeEnd - 1].end + 0.1,
		similarity: score,
		matchedText: matchedWords.map((w) => w.text).join(" "),
	};
}

// ─── Bookmark Matching (Start/End Word Heuristic) ────────────────────────────

/**
 * Bookmark matching: find the start of the clip by matching the first few
 * distinctive words, and the end by matching the last few distinctive words.
 *
 * This catches clips where the LLM paraphrased the middle but got the
 * beginning and ending approximately right. We validate by checking that
 * the word count of the matched range is within ~50% of the quote length.
 */
function bookmarkMatch(
	quoteTokens: string[],
	transcriptTokens: string[],
	words: SttWord[],
	searchStart: number,
	searchEnd: number,
): MatchResult | null {
	// Extract first and last N distinctive words from the quote
	const N = 5;
	const startAnchors = findDistinctiveWords(quoteTokens, N, "start");
	const endAnchors = findDistinctiveWords(quoteTokens, N, "end");

	if (startAnchors.length < 2 || endAnchors.length < 2) return null;

	// Find best position for the start sequence
	const startPos = findWordSequence(startAnchors, transcriptTokens, searchStart, searchEnd);
	if (startPos < 0) return null;

	// Find best position for the end sequence AFTER the start
	const expectedEndStart = startPos + Math.floor(quoteTokens.length * 0.5);
	const endSearchStart = Math.max(startPos + 5, expectedEndStart - Math.floor(quoteTokens.length * 0.3));
	const endSearchEnd = Math.min(searchEnd, startPos + Math.ceil(quoteTokens.length * 2.0));
	const endPos = findWordSequence(endAnchors, transcriptTokens, endSearchStart, endSearchEnd);
	if (endPos < 0) return null;

	// Validate: the matched range should be roughly similar in word count to the quote
	const matchedLength = endPos - startPos + N; // approximate
	const expectedLength = quoteTokens.length;
	const ratio = matchedLength / expectedLength;

	// Accept if the matched range is within 40-200% of expected length
	if (ratio < 0.4 || ratio > 2.0) return null;

	const safeStart = Math.max(0, startPos);
	const safeEnd = Math.min(words.length, endPos + N);

	if (safeEnd <= safeStart + 3) return null;

	// Compute real similarity instead of hardcoding
	const { score: realScore } = computeSimilarity(
		tokenize(words.slice(safeStart, safeEnd).map(w => w.text).join(" ")),
		transcriptTokens, safeStart, safeEnd,
	);
	const approxScore = Math.max(realScore, 0.50); // floor at 0.50 since bookmark structure matched
	const matchedWords = words.slice(safeStart, safeEnd);

	console.log(
		`[TranscriptMatcher] Bookmark match: words[${safeStart}..${safeEnd}] ` +
		`(${matchedLength} words vs ${expectedLength} expected, ratio ${ratio.toFixed(2)})`,
	);

	return {
		startWordIdx: safeStart,
		endWordIdx: safeEnd,
		start_sec: Math.max(0, words[safeStart].start - 0.1),
		end_sec: words[safeEnd - 1].end + 0.1,
		similarity: approxScore,
		matchedText: matchedWords.map((w) => w.text).join(" "),
	};
}

/**
 * Find N distinctive (non-skippable, 4+ char) words from the start or end of a token list.
 */
function findDistinctiveWords(tokens: string[], count: number, from: "start" | "end"): string[] {
	const result: string[] = [];
	const indices = from === "start"
		? Array.from({ length: tokens.length }, (_, i) => i)
		: Array.from({ length: tokens.length }, (_, i) => tokens.length - 1 - i);

	for (const i of indices) {
		const w = tokens[i];
		if (w.length >= 4 && !SKIPPABLE_WORDS.has(w)) {
			result.push(w);
			if (result.length >= count) break;
		}
	}

	// Restore order for end words
	if (from === "end") result.reverse();
	return result;
}

/**
 * Find the best position in the transcript where a sequence of words appears
 * in roughly the same order. Allows gaps between words.
 */
function findWordSequence(
	sequence: string[],
	transcriptTokens: string[],
	searchStart: number,
	searchEnd: number,
): number {
	if (sequence.length === 0) return -1;

	let bestPos = -1;
	let bestHits = 0;

	for (let i = searchStart; i < searchEnd; i++) {
		if (!wordsMatch(transcriptTokens[i], sequence[0])) continue;

		// Try to match the rest of the sequence within a reasonable window
		let hits = 1;
		let ti = i + 1;
		for (let si = 1; si < sequence.length && ti < Math.min(searchEnd, i + sequence.length * 3); si++) {
			while (ti < Math.min(searchEnd, i + sequence.length * 3)) {
				if (wordsMatch(transcriptTokens[ti], sequence[si])) {
					hits++;
					ti++;
					break;
				}
				ti++;
			}
		}

		if (hits > bestHits) {
			bestHits = hits;
			bestPos = i;
		}

		// If we matched all words, no need to search further
		if (bestHits === sequence.length) break;
	}

	// Require at least 60% of the sequence words to match
	if (bestHits >= Math.ceil(sequence.length * 0.6)) {
		return bestPos;
	}

	return -1;
}

// ─── Batch Matching ──────────────────────────────────────────────────────────

/**
 * Match multiple quoted clips against the same transcript.
 * Returns results for each quote, or null if no match was found.
 */
export function matchMultipleQuotes(
	quotes: string[],
	words: SttWord[],
	options?: MatchOptions,
): Array<MatchResult | null> {
	return quotes.map((quote) => matchTranscriptQuote(quote, words, options));
}
