/**
 * clip-quality-pipeline.ts — Multi-pass quality enhancement for detected clips.
 *
 * Runs 6 sequential quality passes on detected clip segments:
 *   1. Multi-pass boundary refinement (until thought-complete)
 *   2. Filler word trimming at clip edges
 *   3. Standalone coherence check (would a viewer understand without context?)
 *   4. Hook strength analysis (could the opening be stronger?)
 *   5. Long clip splitting (60s+ clips → split into sub-topics)
 *   6. Context-dependent reference detection (flags "as I mentioned" etc.)
 *
 * Quality > speed. Each pass uses the local LLM with plain text output.
 */

import type { SttWord, DetectedSegment } from "./segment-detection";
import { acquireLlm, type LlmLease } from "../browser-ai/llm-session";
import { completeForTask, ownKeyRouteActive } from "../browser-ai/own-key-route";
import { BrowserLLMEngine } from "../llm/engine";
import {
	completeWithSlot,
	isLlmPause,
	llmSlotActive,
	type LlmCompleteOpts,
} from "../llm/complete-slot";
import { roomFor } from "./title-language";

async function askModel(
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

/** Nothing can answer: no box slot, no key held by a clipping lease, no model loaded here. */
function noModel(engine: BrowserLLMEngine): boolean {
	return !llmSlotActive() && !ownKeyRouteActive("clipping") && engine.status !== "ready";
}
import type { SegmentToRefine } from "./boundary-refiner";
import { sceneLinesForSpan } from "../vision/clip-fallback";
import { reasonFromIdea } from "./idea-finalize";
import { completeStructuredWith } from "../ai-director/structured";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface QualityMetrics {
	/** 1-10: Would a viewer understand this without the full video? */
	standaloneScore: number;
	/** Explanation from the LLM about coherence issues. */
	standaloneNote: string;
	/** 1-10: How strong is the opening hook? */
	hookScore: number;
	/** LLM suggestion for a stronger hook (word index to start instead). */
	hookSuggestion: string | null;
	/** Alternative start word index for a stronger hook. */
	hookAlternativeStartIdx: number | null;
	/** Whether the clip contains backward references ("as I mentioned"). */
	hasContextDependency: boolean;
	/** Detected backward-reference phrases. */
	contextDependencies: string[];
	/** Whether filler was trimmed from edges. */
	fillerTrimmed: boolean;
	/** What filler was removed. */
	fillerNote: string;
	/** Whether this clip was split from a longer clip. */
	wasSplit: boolean;
	/** What the standalone check found wrong, as a field code can read. "none" when it found nothing or did not run. */
	standaloneIssue: StandaloneIssue;
	/** Whether the clip's start moved to the hook pass's stronger opening. */
	hookMoved: boolean;
}

/**
 * Why a clip does not stand alone:
 *  - needs_context: it leans on something said outside the clip;
 *  - unclear_reference: "he", "that deal", "this" with nothing in the clip to point at;
 *  - figure_needs_context: a number whose period or basis is outside the clip (a yearly yield heard as monthly);
 *  - cut_off: the thought starts or ends mid-way.
 */
export type StandaloneIssue = "none" | "needs_context" | "unclear_reference" | "figure_needs_context" | "cut_off";

export const STANDALONE_ISSUES: readonly StandaloneIssue[] = [
	"none",
	"needs_context",
	"unclear_reference",
	"figure_needs_context",
	"cut_off",
];

/**
 * What the quality passes found, as a change to the clip's score, so the cap
 * after them keeps the clips that hold up (the passes used to write notes
 * nothing read). Never positive, never below -0.3. A pass that did not run
 * (standaloneScore 0) changes nothing.
 */
export function qualityScoreAdjustment(quality: QualityMetrics): number {
	let delta = 0;
	if (quality.standaloneScore > 0) {
		if (quality.standaloneScore <= 3) delta -= 0.2;
		else if (quality.standaloneScore <= 5) delta -= 0.1;
	}
	if (quality.standaloneIssue === "figure_needs_context" || quality.standaloneIssue === "cut_off") delta -= 0.08;
	if (quality.hasContextDependency) delta -= 0.08;
	return Math.max(-0.3, delta);
}

/** A gap this long before a word is a place a clip may start. */
const HOOK_START_PAUSE_SEC = 0.4;

/**
 * Whether the hook pass's stronger opening is a clean place to start: after a
 * pause or a sentence end (never mid-sentence), and leaving the clip at least
 * `minDurationSec` long.
 */
export function hookStartIsClean(
	words: SttWord[],
	segment: { startWordIdx: number; endWordIdx: number; end_sec: number },
	altStartIdx: number | null,
	minDurationSec = 0,
): boolean {
	if (altStartIdx == null || altStartIdx <= segment.startWordIdx || altStartIdx >= segment.endWordIdx) return false;
	const word = words[altStartIdx];
	const before = words[altStartIdx - 1];
	if (!word || !before) return false;
	const clean = /[.!?]["')]?$/.test(before.text) || word.start - before.end >= HOOK_START_PAUSE_SEC;
	if (!clean) return false;
	return segment.end_sec - word.start >= Math.max(minDurationSec, 1);
}

export interface EnhancedSegment extends DetectedSegment {
	/** Word indexes for the segment. */
	startWordIdx: number;
	endWordIdx: number;
	/** Title from initial detection. */
	title: string;
	/** Quality metrics from all passes. */
	quality: QualityMetrics;
	/** Whether boundaries were refined. */
	boundariesRefined: boolean;
	refinementNote: string;
}

export interface QualityPipelineOptions {
	/** Skip specific passes. */
	skipPasses?: Array<"boundaries" | "filler" | "coherence" | "hook" | "split" | "references">;
	/** Progress callback. */
	onProgress?: (pass: string, done: number, total: number) => void;
	/** Minimum clip duration in seconds. Sub-clips shorter than this will be merged. */
	minDurationSec?: number;
	/** The creator's chosen style (unused in quality scoring; detection owns the prompt). */
	steerHint?: string;
	/** Scene captions for this file. The hook pass sees the lines inside each clip. */
	visionFrames?: unknown;
	/** The model answers under a JSON schema: the standalone check returns its issue as a field, in one call. */
	structured?: boolean;
	/** What the titles of split clips are written in, as "in Hindi" (title-language.ts). Unset for English. */
	language?: string;
}

// ─── Filler Words ───────────────────────────────────────────────────────────

/** Filler words/phrases to trim from clip edges. */
const FILLER_WORDS = new Set([
	"um", "uh", "erm", "hmm", "hm", "ah", "oh",
	"like", "basically", "literally", "actually", "honestly",
	"right", "okay", "ok", "yeah", "yep", "yup",
]);

/** Multi-word fillers at the very start of a clip. */
const FILLER_PHRASES_START = [
	["you", "know"],
	["i", "mean"],
	["so", "basically"],
	["so", "like"],
	["and", "so"],
	["but", "like"],
	["well", "you", "know"],
	["so", "um"],
	["so", "uh"],
];

/** Words that are filler when they're the very last word of a clip. */
const FILLER_TRAILING = new Set([
	"so", "and", "but", "or", "like", "um", "uh", "right", "just",
]);

// ─── Context-Dependent Reference Phrases ────────────────────────────────────

const CONTEXT_PHRASES = [
	"as i mentioned",
	"as i said",
	"as we discussed",
	"as we talked about",
	"going back to",
	"like i said",
	"like i was saying",
	"as i was saying",
	"that thing i mentioned",
	"what i was talking about",
	"remember when i said",
	"remember earlier",
	"as you know",
	"that point i made",
	"earlier i said",
	"earlier we",
	"before i mentioned",
	"coming back to",
	"referring back to",
	"that example i gave",
];

// ─── System Prompts ─────────────────────────────────────────────────────────

const COHERENCE_PROMPT = `You are a social media content reviewer. You evaluate whether a video clip makes sense as a STANDALONE piece — would a viewer scrolling their feed understand it without watching the full video? Rate honestly. Transcripts have NO punctuation. Reply with ONLY what is asked.`;

const HOOK_PROMPT = `You are a viral content editor. You analyze the opening of video clips to see if they grab attention immediately. A strong hook makes someone stop scrolling in the first 3 seconds. Reply with ONLY what is asked.`;

const SPLIT_PROMPT = `You are a video editor who splits long clips into shorter, focused segments. Each sub-clip should cover ONE distinct topic or idea. Reply with ONLY what is asked.`;

// ─── Main Pipeline ──────────────────────────────────────────────────────────

/**
 * Run the full quality enhancement pipeline on detected segments.
 *
 * Takes raw detected segments + the full word array and returns
 * enhanced segments with quality metrics, trimmed filler, refined
 * boundaries, and split long clips.
 */
export async function runQualityPipeline(
	words: SttWord[],
	segments: Array<DetectedSegment & {
		startWordIdx?: number;
		endWordIdx?: number;
		title?: string;
	}>,
	options?: QualityPipelineOptions,
): Promise<EnhancedSegment[]> {
	const skip = new Set(options?.skipPasses || []);
	const progress = options?.onProgress || (() => {});
	const minDur = options?.minDurationSec ?? 0;

	// Hold the clipping model for every pass; without it the passes degrade
	// gracefully. The language box provides its own completion.
	let lease: LlmLease | null = null;
	if (!llmSlotActive()) {
		try {
			lease = await acquireLlm({ task: "clipping", reason: "quality pipeline" });
		} catch (err) {
			if (isLlmPause(err)) throw err;
			console.warn("[QualityPipeline] Model load failed; passes will degrade gracefully.");
		}
	}
	try {
	return await (async () => {

	// Convert to working segments with word indexes
	let working: EnhancedSegment[] = segments.map((seg) => ({
		...seg,
		startWordIdx: seg.startWordIdx ?? findWordIdxByTime(words, seg.start_sec),
		endWordIdx: seg.endWordIdx ?? findWordIdxByTime(words, seg.end_sec, true),
		title: seg.title || (seg as { title?: string }).title || "",
		quality: defaultQuality(),
		boundariesRefined: false,
		refinementNote: "",
	}));

	console.log(`[QualityPipeline] Starting with ${working.length} clips, ${skip.size} passes skipped`);

	// ── Pass 1: Multi-pass boundary refinement ───────────────────────────
	if (!skip.has("boundaries")) {
		progress("boundaries", 0, working.length);
		console.log("[QualityPipeline] ── Pass 1: Boundary Refinement ──");

		const { refineAllBoundaries } = await import("./boundary-refiner");
		const toRefine: SegmentToRefine[] = working.map(s => ({
			startWordIdx: s.startWordIdx,
			endWordIdx: s.endWordIdx,
			start_sec: s.start_sec,
			end_sec: s.end_sec,
			title: s.title,
		}));

		const refined = await refineAllBoundaries(words, toRefine, (done, total) => {
			progress("boundaries", done, total);
		}, minDur);

		for (let i = 0; i < working.length && i < refined.length; i++) {
			const r = refined[i];
			working[i].startWordIdx = r.startWordIdx;
			working[i].endWordIdx = r.endWordIdx;
			working[i].start_sec = r.start_sec;
			working[i].end_sec = r.end_sec;
			working[i].boundariesRefined = r.wasAdjusted;
			working[i].refinementNote = r.adjustmentNote;
			// Rebuild text
			const segWords = words.slice(r.startWordIdx, r.endWordIdx);
			working[i].text = segWords.map(w => w.text).join(" ");
			working[i].word_count = segWords.length;
		}
	}

	// ── Pass 2: Filler word trimming ─────────────────────────────────────
	if (!skip.has("filler")) {
		console.log("[QualityPipeline] ── Pass 2: Filler Trimming ──");
		for (let i = 0; i < working.length; i++) {
			progress("filler", i + 1, working.length);
			const result = trimFiller(words, working[i]);
			if (result.trimmed) {
				// Safety check: don't accept trim if it drops below minDur
				const trimmedDuration = result.segment.end_sec - result.segment.start_sec;
				if (minDur > 0 && trimmedDuration < minDur) {
					console.log(`[QualityPipeline] Skipping filler trim on clip ${i + 1}: would drop to ${trimmedDuration.toFixed(1)}s (min ${minDur}s)`);
					continue;
				}
				working[i] = result.segment;
				working[i].quality.fillerTrimmed = true;
				working[i].quality.fillerNote = result.note;
				console.log(`[QualityPipeline] Trimmed filler from clip ${i + 1}: ${result.note}`);
			}
		}
	}

	// ── Pass 3: Standalone coherence check ───────────────────────────────
	if (!skip.has("coherence")) {
		console.log("[QualityPipeline] ── Pass 3: Standalone Coherence ──");
		for (let i = 0; i < working.length; i++) {
			progress("coherence", i + 1, working.length);
			const { score, note, issue } = options?.structured
				? await checkStandaloneStructured(working[i].text, working[i].title)
				: await checkStandaloneCoherence(working[i].text, working[i].title);
			working[i].quality.standaloneScore = score;
			working[i].quality.standaloneNote = note;
			working[i].quality.standaloneIssue = issue;
			console.log(`[QualityPipeline] Clip ${i + 1} coherence: ${score}/10 — ${note.slice(0, 60)}`);
		}
	}

	// ── Pass 4: Hook strength analysis ───────────────────────────────────
	if (!skip.has("hook")) {
		console.log("[QualityPipeline] ── Pass 4: Hook Strength ──");
		for (let i = 0; i < working.length; i++) {
			progress("hook", i + 1, working.length);
			const hook = await analyzeHookStrength(words, working[i], options?.visionFrames);
			working[i].quality.hookScore = hook.score;
			working[i].quality.hookSuggestion = hook.suggestion;
			working[i].quality.hookAlternativeStartIdx = hook.alternativeStartIdx;
			// The stronger opening is used when it is a clean place to start.
			if (hookStartIsClean(words, working[i], hook.alternativeStartIdx, minDur)) {
				const startIdx = hook.alternativeStartIdx as number;
				const segWords = words.slice(startIdx, working[i].endWordIdx);
				working[i] = {
					...working[i],
					startWordIdx: startIdx,
					start_sec: words[startIdx].start,
					text: segWords.map((w) => w.text).join(" "),
					word_count: segWords.length,
					quality: { ...working[i].quality, hookMoved: true },
				};
				console.log(`[QualityPipeline] Clip ${i + 1} now opens on its stronger hook (word ${startIdx})`);
			}
			console.log(`[QualityPipeline] Clip ${i + 1} hook: ${hook.score}/10${hook.suggestion ? ` — ${hook.suggestion.slice(0, 50)}` : ""}`);
		}
	}

	// ── Pass 5: Long clip splitting ──────────────────────────────────────
	if (!skip.has("split")) {
		console.log("[QualityPipeline] ── Pass 5: Long Clip Splitting ──");
		const longClips = working.filter(s => (s.end_sec - s.start_sec) >= 60);
		if (longClips.length > 0) {
			const newSegments: EnhancedSegment[] = [];
			for (let i = 0; i < working.length; i++) {
				progress("split", i + 1, working.length);
				const seg = working[i];
				const duration = seg.end_sec - seg.start_sec;

				if (duration >= 60) {
					const splits = await splitLongClip(words, seg, minDur, options?.language);
					if (splits.length > 1) {
						// Filter out sub-clips that are too short, merge them into neighbors
						const validSplits = mergeTooShortSplits(splits, words, minDur);
						console.log(`[QualityPipeline] Split clip ${i + 1} (${duration.toFixed(0)}s) into ${validSplits.length} sub-clips`);
						newSegments.push(...validSplits);
					} else {
						newSegments.push(seg);
					}
				} else {
					newSegments.push(seg);
				}
			}
			working = newSegments;
		}
	}

	// ── Pass 6: Context-dependent reference detection ────────────────────
	if (!skip.has("references")) {
		console.log("[QualityPipeline] ── Pass 6: Context Reference Detection ──");
		for (let i = 0; i < working.length; i++) {
			progress("references", i + 1, working.length);
			const { hasDependency, phrases } = detectContextDependencies(working[i].text);
			working[i].quality.hasContextDependency = hasDependency;
			working[i].quality.contextDependencies = phrases;
			if (hasDependency) {
				console.log(`[QualityPipeline] ⚠ Clip ${i + 1} has context dependencies: ${phrases.join(", ")}`);
			}
		}
	}

	console.log(`[QualityPipeline] Done. ${working.length} clips processed.`);
	return working;
	})();
	} finally {
		lease?.release();
	}
}

// ─── Pass 2: Filler Trimming ────────────────────────────────────────────────

function trimFiller(
	words: SttWord[],
	segment: EnhancedSegment,
): { trimmed: boolean; segment: EnhancedSegment; note: string } {
	let { startWordIdx, endWordIdx } = segment;
	const notes: string[] = [];
	let trimmed = false;

	// Trim filler phrases from the start
	for (const phrase of FILLER_PHRASES_START) {
		if (startWordIdx + phrase.length >= endWordIdx) continue;
		const match = phrase.every((word, i) =>
			words[startWordIdx + i]?.text.toLowerCase() === word,
		);
		if (match) {
			notes.push(`Trimmed "${phrase.join(" ")}" from start`);
			startWordIdx += phrase.length;
			trimmed = true;
			break; // only trim one phrase
		}
	}

	// Trim individual filler words from the start (max 2)
	for (let trim = 0; trim < 2; trim++) {
		if (startWordIdx >= endWordIdx - 3) break;
		const word = words[startWordIdx]?.text.toLowerCase();
		if (word && FILLER_WORDS.has(word)) {
			notes.push(`Trimmed "${words[startWordIdx].text}" from start`);
			startWordIdx++;
			trimmed = true;
		} else {
			break;
		}
	}

	// Trim trailing filler from the end (max 2)
	for (let trim = 0; trim < 2; trim++) {
		if (endWordIdx <= startWordIdx + 3) break;
		const word = words[endWordIdx - 1]?.text.toLowerCase();
		if (word && FILLER_TRAILING.has(word)) {
			notes.push(`Trimmed "${words[endWordIdx - 1].text}" from end`);
			endWordIdx--;
			trimmed = true;
		} else {
			break;
		}
	}

	if (!trimmed) {
		return { trimmed: false, segment, note: "" };
	}

	const segWords = words.slice(startWordIdx, endWordIdx);
	return {
		trimmed: true,
		segment: {
			...segment,
			startWordIdx,
			endWordIdx,
			start_sec: Math.max(0, words[startWordIdx].start - 0.05),
			end_sec: words[endWordIdx - 1].end + 0.05,
			text: segWords.map(w => w.text).join(" "),
			word_count: segWords.length,
		},
		note: notes.join(". "),
	};
}

// ─── Pass 3: Standalone Coherence Check ─────────────────────────────────────

const STANDALONE_SCHEMA: Record<string, unknown> = Object.freeze({
	type: "object",
	properties: {
		standalone: { type: "integer", minimum: 1, maximum: 10 },
		issue: { type: "string", enum: [...STANDALONE_ISSUES] },
		note: { type: "string" },
	},
	required: ["standalone", "issue", "note"],
	additionalProperties: false,
});

export function buildStandalonePrompt(clipText: string, title: string): string {
	return `CLIP TITLE: "${title}"
CLIP TEXT (raw speech, no punctuation): "${clipText.slice(0, 900)}"

Would someone scrolling social media understand this clip without the rest of the video? standalone runs 1 (makes no sense alone) to 10 (complete on its own). issue names the main problem:
- none: nothing a viewer would miss
- needs_context: it leans on something said outside the clip
- unclear_reference: "he", "that", "this deal" with nothing in the clip to say who or what
- figure_needs_context: a number whose period or basis is not in the clip (per year or per month, of what)
- cut_off: the thought starts or ends mid-way
note is one short sentence on what a viewer would miss, or empty.
Reply with JSON only:
{"standalone":7,"issue":"none","note":""}`;
}

export function validateStandalone(raw: unknown): { score: number; note: string; issue: StandaloneIssue } {
	if (!raw || typeof raw !== "object") throw new Error("the reply was not an object");
	const r = raw as Record<string, unknown>;
	const n = typeof r.standalone === "number" ? r.standalone : Number(r.standalone);
	if (!Number.isFinite(n)) throw new Error("standalone must be a number from 1 to 10");
	const issue = typeof r.issue === "string" ? (r.issue.trim().toLowerCase() as StandaloneIssue) : "none";
	return {
		score: Math.max(1, Math.min(10, Math.round(n))),
		issue: STANDALONE_ISSUES.includes(issue) ? issue : "none",
		note: typeof r.note === "string" ? r.note.replace(/\s+/g, " ").trim().slice(0, 200) : "",
	};
}

/** The standalone check in one schema-held call, with the problem as a field. */
async function checkStandaloneStructured(
	clipText: string,
	title: string,
): Promise<{ score: number; note: string; issue: StandaloneIssue }> {
	const engine = BrowserLLMEngine.getInstance();
	if (noModel(engine)) return { score: 5, note: "LLM unavailable", issue: "none" };
	try {
		return await completeStructuredWith(
			(step) =>
				askModel(engine, step.prompt, {
					maxTokens: step.maxTokens,
					temperature: step.temperature,
					systemPrompt: step.systemPrompt,
					...(step.schema ? { schema: step.schema } : {}),
				}),
			{
				prompt: buildStandalonePrompt(clipText, title),
				systemPrompt: COHERENCE_PROMPT,
				maxTokens: 120,
				temperature: 0.2,
				schema: STANDALONE_SCHEMA,
				validate: validateStandalone,
			},
		);
	} catch (err) {
		if (isLlmPause(err)) throw err;
		console.warn("[QualityPipeline] Structured standalone check failed:", err);
		return { score: 5, note: "", issue: "none" };
	}
}

async function checkStandaloneCoherence(
	clipText: string,
	title: string,
): Promise<{ score: number; note: string; issue: StandaloneIssue }> {
	const engine = BrowserLLMEngine.getInstance();
	if (noModel(engine)) return { score: 5, note: "LLM unavailable", issue: "none" };

	// First call: get the score
	const scorePrompt = `Rate this video clip's standalone coherence on a 1-10 scale.

Would someone scrolling social media understand this clip WITHOUT watching the full video?

10 = Perfectly self-contained. Makes complete sense on its own.
7-9 = Mostly clear. Minor references to outside context but still understandable.
4-6 = Somewhat confusing. References things the viewer wouldn't know about.
1-3 = Incomprehensible without context. Heavily depends on prior information.

CLIP TITLE: "${title}"
CLIP TEXT (no punctuation — raw speech): "${clipText.slice(0, 800)}"

Reply with ONLY a number from 1 to 10.`;

	let score = 5;
	try {
		const raw = await askModel(engine, scorePrompt, {
			maxTokens: 10,
			temperature: 0.2,
			systemPrompt: COHERENCE_PROMPT,
		});
		const parsed = parseInt(raw.replace(/\D/g, ""), 10);
		if (parsed >= 1 && parsed <= 10) score = parsed;
	} catch (err) {
		if (isLlmPause(err)) throw err;
		console.warn("[QualityPipeline] Coherence score failed:", err);
	}

	// Second call: get explanation (only if score is low)
	let note = score >= 8 ? "Fully self-contained" : "";
	if (score < 8) {
		try {
			const notePrompt = `This video clip scored ${score}/10 for standalone coherence. In ONE short sentence, explain what makes it confusing for a viewer who hasn't seen the full video.

CLIP: "${clipText.slice(0, 500)}"

Reply with ONE sentence only.`;

			const raw = await askModel(engine, notePrompt, {
				maxTokens: 60,
				temperature: 0.3,
				systemPrompt: COHERENCE_PROMPT,
			});
			note = raw.trim().replace(/^["']|["']$/g, "").slice(0, 200);
		} catch (err) {
			if (isLlmPause(err)) throw err;
			note = `Score: ${score}/10`;
		}
	}

	return { score, note, issue: "none" };
}

// ─── Pass 4: Hook Strength Analysis ─────────────────────────────────────────

async function analyzeHookStrength(
	words: SttWord[],
	segment: EnhancedSegment,
	visionFrames?: unknown,
): Promise<{ score: number; suggestion: string | null; alternativeStartIdx: number | null }> {
	const engine = BrowserLLMEngine.getInstance();
	if (noModel(engine)) return { score: 5, suggestion: null, alternativeStartIdx: null };

	const clipText = segment.text;

	// Get the first ~15 words as the "hook"
	const hookWords = words.slice(segment.startWordIdx, Math.min(segment.startWordIdx + 15, segment.endWordIdx));
	const hookText = hookWords.map(w => w.text).join(" ");
	const scene = sceneLinesForSpan(visionFrames, segment.start_sec, segment.end_sec);
	const sceneNote = scene.trim()
		? `\n\nON SCREEN AT THE OPEN:\n${scene.trim().split("\n").slice(0, 4).join("\n")}`
		: "";

	// Score the hook
	const scorePrompt = `Rate the OPENING HOOK of this video clip on a 1-10 scale.

A strong hook (8-10) makes viewers stop scrolling immediately: a bold claim, surprising fact, provocative question, or emotionally charged statement.
A weak hook (1-4) starts with filler, preamble, or boring context that viewers will scroll past.

OPENING (first ~15 words): "${hookText}"
FULL CLIP: "${clipText.slice(0, 400)}"${sceneNote}

Reply with ONLY a number from 1 to 10.`;

	let score = 5;
	try {
		const raw = await askModel(engine, scorePrompt, {
			maxTokens: 10,
			temperature: 0.2,
			systemPrompt: HOOK_PROMPT,
		});
		const parsed = parseInt(raw.replace(/\D/g, ""), 10);
		if (parsed >= 1 && parsed <= 10) score = parsed;
	} catch (err) {
		if (isLlmPause(err)) throw err;
		console.warn("[QualityPipeline] Hook score failed:", err);
	}

	// If hook is weak, suggest a better starting point
	let suggestion: string | null = null;
	let alternativeStartIdx: number | null = null;

	if (score <= 5 && segment.endWordIdx - segment.startWordIdx > 20) {
		try {
			// Show the first ~30 words with indexes
			const searchEnd = Math.min(segment.startWordIdx + 30, segment.endWordIdx);
			const indexed = words.slice(segment.startWordIdx, searchEnd)
				.map((w, i) => `[${segment.startWordIdx + i}] ${w.text}`)
				.join(" ");

			const suggestPrompt = `The opening of this clip is weak (${score}/10). Find a stronger starting point within the first 30 words.

Look for:
- A bold claim or surprising statement
- A question that hooks curiosity
- An emotionally charged moment
- Skip past any preamble, filler, or boring setup

CLIP START (indexed): ${indexed}

Reply with ONLY the word index number [N] where the clip should start for maximum hook impact. If the current start is already the best option, reply with ${segment.startWordIdx}.`;

			const raw = await askModel(engine, suggestPrompt, {
				maxTokens: 15,
				temperature: 0.3,
				systemPrompt: HOOK_PROMPT,
			});

			const numbers = raw.match(/\d+/g);
			if (numbers) {
				const idx = parseInt(numbers[0], 10);
				if (idx >= segment.startWordIdx && idx < searchEnd && idx !== segment.startWordIdx) {
					alternativeStartIdx = idx;
					const altHookWords = words.slice(idx, Math.min(idx + 10, segment.endWordIdx));
					suggestion = `Could start at: "${altHookWords.map(w => w.text).join(" ")}…"`;
				}
			}
		} catch (err) {
			if (isLlmPause(err)) throw err;
			console.warn("[QualityPipeline] Hook suggestion failed:", err);
		}
	}

	return { score, suggestion, alternativeStartIdx };
}

// ─── Pass 5: Long Clip Splitting ────────────────────────────────────────────

async function splitLongClip(
	words: SttWord[],
	segment: EnhancedSegment,
	minDur = 0,
	language = "",
): Promise<EnhancedSegment[]> {
	const engine = BrowserLLMEngine.getInstance();
	if (noModel(engine)) return [segment];

	const duration = segment.end_sec - segment.start_sec;
	if (duration < 60) return [segment];

	// Build indexed transcript
	const indexed = words.slice(segment.startWordIdx, segment.endWordIdx)
		.map((w, i) => `[${segment.startWordIdx + i}] ${w.text}`)
		.join(" ");

	const estimatedClips = Math.min(4, Math.max(2, Math.floor(duration / 30)));

	const minDurRule = minDur > 0 ? `\n- Each sub-clip MUST be at least ${minDur} seconds long` : "";
	const languageRule = language ? `\n- Write each TITLE and REASON ${language}` : "";

	const prompt = `This video clip is ${duration.toFixed(0)} seconds long. Split it into ${estimatedClips} shorter sub-clips, each covering ONE distinct topic or idea.

For each sub-clip, provide the start and end word indexes on separate lines in this format:
START:N END:M TITLE:short title here REASON:one sentence on why this part works on its own

Rules:
- Each sub-clip should be a COMPLETE thought (never cut mid-sentence)
- Sub-clips should not overlap
- Cover the entire clip — don't skip content
- Each sub-clip title should be max 60 chars
- Each REASON names what this sub-clip says, so no two reasons match${minDurRule}${languageRule}

CLIP TRANSCRIPT (indexed):
${indexed}`;

	try {
		const raw = await askModel(engine, prompt, {
			maxTokens: roomFor(520, language),
			temperature: 0.3,
			systemPrompt: SPLIT_PROMPT,
		});

		// Parse the response: look for START:N END:M TITLE:... patterns
		const lines = raw.split("\n").filter(l => l.trim());
		const splits: Array<{ start: number; end: number; title: string; reason: string }> = [];

		for (const line of lines) {
			const startMatch = line.match(/START\s*:\s*(\d+)/i);
			const endMatch = line.match(/END\s*:\s*(\d+)/i);
			const titleMatch = line.match(/TITLE\s*:\s*(.+?)(?=\s*REASON\s*:|$)/i);
			const reasonMatch = line.match(/REASON\s*:\s*(.+)$/i);

			if (startMatch && endMatch) {
				const start = parseInt(startMatch[1], 10);
				const end = parseInt(endMatch[1], 10);
				const title = titleMatch?.[1]?.trim() || segment.title;
				const reason = (reasonMatch?.[1] ?? "").trim().replace(/^["']|["']$/g, "");

				if (start >= segment.startWordIdx && end <= segment.endWordIdx && end > start) {
					splits.push({ start, end, title, reason });
				}
			}
		}

		if (splits.length >= 2) {
			return splits.map((s) => {
				const segWords = words.slice(s.start, s.end);
				const start_sec = Math.max(0, words[s.start].start - 0.05);
				const end_sec = words[s.end - 1].end + 0.05;
				const text = segWords.map(w => w.text).join(" ");
				return {
					...segment,
					startWordIdx: s.start,
					endWordIdx: s.end,
					start_sec,
					end_sec,
					text,
					word_count: segWords.length,
					score: segment.score * 0.9, // slightly lower score for sub-clips
					title: s.title.slice(0, 60),
					// Each sub-clip says why it works. Inheriting the parent's reason
					// gave every pair of sub-clips the same one; with none given, the
					// reason is built from the sub-clip's own words.
					reason:
						s.reason.slice(0, 300) ||
						reasonFromIdea({ start_sec, end_sec, text, title: s.title }),
					quality: { ...defaultQuality(), wasSplit: true },
					boundariesRefined: segment.boundariesRefined,
					refinementNote: segment.refinementNote,
				};
			});
		}
	} catch (err) {
		if (isLlmPause(err)) throw err;
		console.warn("[QualityPipeline] Split failed:", err);
	}

	return [segment]; // couldn't split — return original
}

/**
 * Merge sub-clips that are shorter than minDur into their nearest neighbor.
 * Short sub-clips get absorbed by extending the neighbor's boundary.
 */
function mergeTooShortSplits(
	splits: EnhancedSegment[],
	words: SttWord[],
	minDur: number,
): EnhancedSegment[] {
	if (minDur <= 0 || splits.length <= 1) return splits;

	const result: EnhancedSegment[] = [];

	for (let i = 0; i < splits.length; i++) {
		const seg = splits[i];
		const dur = seg.end_sec - seg.start_sec;

		if (dur >= minDur) {
			result.push(seg);
		} else {
			// Merge into the previous segment (or next if first)
			if (result.length > 0) {
				const prev = result[result.length - 1];
				prev.endWordIdx = seg.endWordIdx;
				prev.end_sec = seg.end_sec;
				const mergedWords = words.slice(prev.startWordIdx, prev.endWordIdx);
				prev.text = mergedWords.map(w => w.text).join(" ");
				prev.word_count = mergedWords.length;
				console.log(`[QualityPipeline] Merged short sub-clip (${dur.toFixed(1)}s) into previous`);
			} else if (i + 1 < splits.length) {
				// Merge into the next segment
				const next = splits[i + 1];
				next.startWordIdx = seg.startWordIdx;
				next.start_sec = seg.start_sec;
				const mergedWords = words.slice(next.startWordIdx, next.endWordIdx);
				next.text = mergedWords.map(w => w.text).join(" ");
				next.word_count = mergedWords.length;
				console.log(`[QualityPipeline] Merged short sub-clip (${dur.toFixed(1)}s) into next`);
			} else {
				// Only clip and it's too short — keep it anyway
				result.push(seg);
			}
		}
	}

	return result;
}

// ─── Pass 6: Context Dependency Detection ───────────────────────────────────

function detectContextDependencies(
	clipText: string,
): { hasDependency: boolean; phrases: string[] } {
	const lower = clipText.toLowerCase();
	const found: string[] = [];

	for (const phrase of CONTEXT_PHRASES) {
		if (lower.includes(phrase)) {
			found.push(phrase);
		}
	}

	return { hasDependency: found.length > 0, phrases: found };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function defaultQuality(): QualityMetrics {
	return {
		standaloneScore: 0,
		standaloneNote: "",
		hookScore: 0,
		hookSuggestion: null,
		hookAlternativeStartIdx: null,
		hasContextDependency: false,
		contextDependencies: [],
		fillerTrimmed: false,
		fillerNote: "",
		wasSplit: false,
		standaloneIssue: "none",
		hookMoved: false,
	};
}

/**
 * Find the word index closest to a given timestamp.
 */
function findWordIdxByTime(words: SttWord[], timeSec: number, useEnd = false): number {
	let bestIdx = 0;
	let bestDist = Infinity;

	for (let i = 0; i < words.length; i++) {
		const t = useEnd ? words[i].end : words[i].start;
		const dist = Math.abs(t - timeSec);
		if (dist < bestDist) {
			bestDist = dist;
			bestIdx = i;
		}
	}

	return bestIdx;
}
