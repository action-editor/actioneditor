/**
 * clip-segment-detection-llm.ts — LLM-powered clip detection.
 *
 * Analyzes video transcripts using a local in-browser LLM
 * to identify semantically meaningful clip segments — complete stories,
 * strong hooks, quotable moments, and topic transitions.
 *
 * APPROACH (v2 — transcript-quote based):
 *   1. Ask the LLM to quote the exact transcript text for each clip
 *      using simple ---CLIP--- / ---END--- delimiters.
 *   2. Fuzzy-match each quote against the timestamped word array to
 *      derive start/end times automatically.
 *   3. De-duplicate the matches, then score each surviving clip with 6
 *      separate single-field LLM calls for metadata (title, reason,
 *      hook_quality, completeness, engagement, suggested_platform).
 *
 * For long transcripts, processes in overlapping chunks to stay within
 * the LLM's context window.
 */

import {
	heuristicClipIdeas,
	type DetectedSegment,
	type DetectionOptions,
	type SttWord,
} from "./segment-detection";
import { acquireLlm, type LlmLease } from "../browser-ai/llm-session";
import { completeForTask, OWN_KEY_CONTEXT_SIZE, ownKeyAnswers } from "../browser-ai/own-key-route";
import { BrowserLLMEngine } from "../llm/engine";
import { matchTranscriptQuote, type MatchResult } from "./transcript-matcher";
import {
	formatSceneLines,
	mergeVisionFrames,
	normalizeVisionFrames,
	sceneLinesForSpan,
} from "../vision/clip-fallback";
import {
	completeWithSlot,
	isLlmPause,
	llmContextSize,
	llmSlotActive,
	llmSlotAnsweredBy,
	type LlmCompleteOpts,
} from "../llm/complete-slot";
import {
	blendComparedScores,
	buildClipComparePrompt,
	buildClipPickPrompt,
	buildClipScorePrompt,
	CLIP_COMPARE_SYSTEM,
	CLIP_PICK_SYSTEM,
	CLIP_SCORE_SCHEMA,
	CLIP_SCORE_SYSTEM,
	type ClipLine,
	clipCompareSchema,
	clipLinesFromWords,
	clipPickSchema,
	compareRounds,
	compareStanding,
	compositeClipScore,
	spanFromPick,
	validateClipOrder,
	validateClipPicks,
	validateClipScore,
} from "../ai-director/clip-board";
import { completeStructuredWith, type StructuredCompleteOpts } from "../ai-director/structured";
import { structuredOutputModelOk } from "../llm/backends/model-catalog";
import { capIdeas, dedupeOverlappingIdeas, finalizeIdeaSet } from "./idea-finalize";
import { type PrescoreContext, prescorePicks } from "./prescore";
import type { StandaloneIssue } from "./quality-pipeline";
import { groundTitle } from "./title-figures";
import { roomFor, titleLanguage } from "./title-language";
import { toneOnly, withFactsGiven } from "../pipeline/agent/claim-strength";
import { type BrandClipPart, planBrandClip } from "../ai-director/brand-clip-board";
import { type ClipSlot, normalizeClipSlots } from "../bulk-generate/clip-slots";
import type { TypedPair } from "./links/store";
import { typePairsWith } from "./links/typed";
import type { ClipLink } from "./links/types";
import { type ClipSpan, normalizeClipSpans } from "../bulk-generate/clip-spans";
import { claudePlan } from "../llm/backends/claude-plan-backend";

async function askModel(prompt: string, opts?: LlmCompleteOpts): Promise<string> {
	// A box job's slot first; in a tab, the account's key while a clipping lease
	// holds one, otherwise the model this device loaded.
	return completeWithSlot(
		(text, options) =>
			completeForTask("clipping", (t, o) => BrowserLLMEngine.getInstance().complete(t, o), text, options),
		prompt,
		opts,
	);
}

/** `askModel` in the shape the structured helper takes. A pause from the slot passes straight through. */
function askStructured(step: StructuredCompleteOpts): Promise<string> {
	return askModel(step.prompt, {
		maxTokens: step.maxTokens,
		temperature: step.temperature,
		systemPrompt: step.systemPrompt,
		...(step.schema ? { schema: step.schema } : {}),
	});
}

/** This run's model as a schema-constrained completer, for callers outside this file (lib/cards). */
export const askRunModelStructured: (step: StructuredCompleteOpts) => Promise<string> = askStructured;

/**
 * How pairs of moments relate (lib/clip/links/typed.ts), asked of this run's
 * model. Used after a file's ideas are saved, while the model is still held.
 */
export function typeClipLinkPairs(pairs: TypedPair[]): Promise<ClipLink[]> {
	return typePairsWith(askStructured, pairs);
}

/**
 * Whether this run picks clips from the numbered board under a JSON schema.
 * The box (slot) always does, and so does the account's own key (the caller
 * passes it as `slotted`); a browser model does from 3B up.
 */
function clipBoardWanted(slotted: boolean, engine: BrowserLLMEngine): boolean {
	if (slotted) return true;
	// Claude holds to a JSON schema (claude-plan-backend.ts), whatever stand-in id the engine carries.
	if (claudePlan()) return true;
	try {
		return structuredOutputModelOk(engine.modelId);
	} catch {
		return false;
	}
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface LLMDetectedSegment extends DetectedSegment {
	title: string;
	reason: string;
	hook_quality: number;
	completeness: number;
	engagement: number;
	suggested_platform: string;
	detection_method: "llm" | "heuristic" | "manual";
	/** Word index where this segment starts in the full transcript. */
	startWordIdx?: number;
	/** Word index where this segment ends (exclusive) in the full transcript. */
	endWordIdx?: number;
	/** Whether boundaries have been refined by LLM. */
	boundariesRefined?: boolean;
	/** Note about boundary adjustments. */
	refinementNote?: string;
	/** Which analysis pass found this clip (1-based). */
	pass?: number;
	/**
	 * Set when the title's figures did not match the clip (title-figures.ts):
	 * "rewritten" by the model, or "stripped" of the figure.
	 */
	titleFigures?: "rewritten" | "stripped";
	/**
	 * Set on a pause/sentence heuristic idea: why the model path did not
	 * produce it (no model, a model below the quote floor, every chunk failing).
	 */
	fallbackReason?: string;
	/**
	 * What the quality passes found, as fields: the standalone score and its
	 * problem, the hook score, and whether the clip leans on earlier talk.
	 * `scoreDelta` is what they took off `score` (clip-quality-pipeline.ts,
	 * qualityScoreAdjustment).
	 */
	quality?: {
		standalone: number;
		issue: StandaloneIssue;
		note: string;
		hook: number;
		needsEarlierContext: boolean;
		hookMoved: boolean;
		scoreDelta: number;
	};
	/**
	 * True while the clip has been located in the transcript but not yet scored.
	 * Provisional clips are streamed to `onClipsFound` so the UI updates as
	 * chunks land; scoring happens once, after dedup. If a run is interrupted and
	 * resumed via `existingSegments`, this flag is what tells us the clip still
	 * needs scoring.
	 */
	provisional?: boolean;
}

// ─── Configuration ───────────────────────────────────────────────────────────

/** Default fallback context size if engine isn't loaded. */
const DEFAULT_CONTEXT = 4096;

/**
 * Scale chunk size to the model's actual context window.
 *
 * With plain transcript (no index annotations), each word ≈ 1.5 tokens.
 * Plus ~300 tokens for the system prompt + instruction template.
 * Reserve tokens for the response (clip quotes can be long).
 */
function getChunkConfig(contextSize: number): {
	chunkSize: number;
	segmentsPerChunk: number;
	overlap: number;
	maxResponseTokens: number;
} {
	if (contextSize <= 2048) {
		return { chunkSize: 400, segmentsPerChunk: 4, overlap: 80, maxResponseTokens: 800 };
	}
	if (contextSize <= 4096) {
		return { chunkSize: 800, segmentsPerChunk: 8, overlap: 150, maxResponseTokens: 1800 };
	}
	return { chunkSize: 1500, segmentsPerChunk: 10, overlap: 300, maxResponseTokens: 3000 };
}

/**
 * How many picks to ask of each chunk when every word the model writes counts: enough, over all the
 * chunks, for the clips that are scored (SPREAD_POOL times the count) and half as many again, since
 * some repeat a moment or come out too long.
 */
export function picksPerChunk(count: number | undefined, chunks: number, most: number): number {
	if (!count || count <= 0) return most;
	return clamp(Math.ceil((count * SPREAD_POOL * 1.5) / Math.max(1, chunks)), 2, most);
}

/**
 * Quote-protocol clipping needs enough context to copy a full 30–90s excerpt
 * verbatim. A 2048-token model routinely returns 0 matchable quotes; skip it.
 */
export const MIN_QUOTE_LLM_CONTEXT = 4096;

export function quoteProtocolViable(contextSize: number): boolean {
	return Number.isFinite(contextSize) && contextSize >= MIN_QUOTE_LLM_CONTEXT;
}

function heuristicFallbackOptions(
	options: DetectionOptions & {
		maxSegments?: number;
		existingClipRanges?: Array<{ start_sec: number; end_sec: number }>;
		passNumber?: number;
	} | undefined,
	minDur: number,
	maxDur: number,
) {
	return {
		minDurationSec: minDur,
		maxDurationSec: maxDur,
		maxSegments: options?.maxSegments,
		existingClipRanges: options?.existingClipRanges,
		passNumber: options?.passNumber ?? 1,
	};
}

export function heuristicLlmSegments(
	words: SttWord[],
	opts: {
		minDurationSec: number;
		maxDurationSec: number;
		maxSegments?: number;
		existingClipRanges?: Array<{ start_sec: number; end_sec: number }>;
		passNumber?: number;
	},
	fallbackReason = "the clipping model was not used",
): LLMDetectedSegment[] {
	// The heuristic's own score only rates the length, so a pause cut came out
	// at 10 and sorted above every model pick (QA 2026-11-09). It ranks last:
	// below any model idea in a sort or an overlap, in the order it was cut.
	return heuristicClipIdeas(words, opts).map((seg) => ({
		...seg,
		score: 0,
		hook_quality: 1,
		pass: opts.passNumber ?? 1,
		fallbackReason,
	}));
}

function finalizeClipIdeas(
	words: SttWord[],
	llmClips: LLMDetectedSegment[],
	opts: {
		minDurationSec: number;
		maxDurationSec: number;
		maxSegments?: number;
		existingClipRanges?: Array<{ start_sec: number; end_sec: number }>;
		passNumber?: number;
	},
	fallbackReason: string,
): LLMDetectedSegment[] {
	if (llmClips.length > 0) return llmClips;
	const fallback = heuristicLlmSegments(words, opts, fallbackReason);
	if (fallback.length > 0) {
		console.warn(
			`[ClipDetectionLLM] LLM returned 0 clips (${fallbackReason}); using ${fallback.length} heuristic clip(s)`,
		);
	}
	return fallback;
}

/**
 * Each model-written title checked against its clip's words: a figure the
 * clip does not state, or states for another period ("40% monthly" over
 * "forty percent a year"), is rewritten or taken out (title-figures.ts).
 * Pause-fallback ideas are titled from the transcript and pass untouched.
 */
async function groundClipTitles(
	clips: LLMDetectedSegment[],
	claimTone = "",
	language = "",
): Promise<LLMDetectedSegment[]> {
	const ask = async (prompt: string): Promise<string> => {
		try {
			return await askModel(prompt, { maxTokens: roomFor(40, language), temperature: 0.3, systemPrompt: SCORING_SYSTEM_PROMPT });
		} catch (err) {
			if (isLlmPause(err)) throw err;
			return "";
		}
	};
	const out: LLMDetectedSegment[] = [];
	for (const clip of clips) {
		if (clip.detection_method === "heuristic" || !clip.title?.trim()) {
			out.push(clip);
			continue;
		}
		const grounded = await groundTitle(clip.title, clip.text ?? "", ask, { maxChars: 80, claimTone, language });
		if (grounded.outcome === "ok") {
			out.push(clip);
			continue;
		}
		console.log(
			`[ClipDetectionLLM] Title figures ${grounded.outcome}: "${clip.title}" → "${grounded.title}" (${grounded.problems.map((p) => `${p.figure} ${p.kind}`).join(", ")})`,
		);
		out.push({ ...clip, title: grounded.title, titleFigures: grounded.outcome });
	}
	return out;
}

/** Ideas the model did not pick: cut at the pauses in the speech, or, where nobody speaks, where the picture changes. */
type StandInIdeas = "pause-fallback" | "scene-fallback";

/** Where a run's clip ideas came from: the model, one of the stand-ins, or both. */
export type ClipIdeasSource = "model" | StandInIdeas | "mixed";

export interface ClipIdeasProvenance {
	source: ClipIdeasSource;
	/** Why the model path did not produce the heuristic ideas. Never with model. */
	fallbackReason?: string;
	/** For the caller to show the user. Never with model. */
	warning?: string;
	/** The question an MCP caller puts to the user before using these ideas. */
	askUser?: string;
}

/**
 * Read a run's ideas for how they were found. A pause/sentence idea is not a
 * model's pick (its title is the clip's first words and its score is only how
 * well the length fits), so a result made of them must say so.
 */
export function clipIdeasProvenance(
	segments: ReadonlyArray<{ detection_method?: string; fallbackReason?: string }>,
	/** What the ones the model did not pick are. */
	standIn: StandInIdeas = "pause-fallback",
): ClipIdeasProvenance {
	const fallback = segments.filter((s) => s.detection_method === "heuristic");
	if (fallback.length === 0) return { source: "model" };
	const reasons = [...new Set(fallback.map((s) => s.fallbackReason).filter((r): r is string => !!r))];
	const fallbackReason = reasons.join("; ") || "the clipping model did not return a usable clip";
	const source: ClipIdeasSource = fallback.length === segments.length ? standIn : "mixed";
	const [cut, titles] =
		standIn === "scene-fallback"
			? ["cut where the picture changes", "Their titles are the first words of what the pictures show."]
			: ["cut at pauses in the transcript", "Their titles are the clip's first words and they score 1, below every model pick."];
	const which =
		source === "mixed"
			? `${fallback.length} of ${segments.length} clip ideas were ${cut}, not picked by the AI model (the other ${segments.length - fallback.length} were; the pass that made these failed)`
			: `These ${fallback.length} clip idea${fallback.length === 1 ? "" : "s"} were ${cut}, not picked by the AI model`;
	return {
		source,
		fallbackReason,
		warning: `${which}: ${fallbackReason}. ${titles} Run clip_generate_ideas again once the model is available, or treat these as rough cut points.`,
		askUser: `${which} (${fallbackReason}). Use them as rough cut points anyway, or run clip_generate_ideas again for real AI picks?`,
	};
}

function errorText(err: unknown): string {
	const text = err instanceof Error ? err.message : String(err);
	return text.replace(/\s+/g, " ").trim().slice(0, 200) || "unknown error";
}

function isSaladWorkerPage(): boolean {
	return (
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker === true
	);
}

async function peekClippingContextSize(engine: BrowserLLMEngine): Promise<number> {
	if (engine.status === "ready" && typeof engine.contextSize === "number" && engine.contextSize > 0) {
		return engine.contextSize;
	}
	try {
		const { useSettingsStore } = await import(
			"@/packages/actioneditor-editor/stores/settings-store"
		);
		const { resolveModelForTask } = await import("../llm/backends/task-model-registry");
		const { getModelById } = await import("../llm/backends/model-catalog");
		const prefs = useSettingsStore.getState().taskModelPreferences;
		const { modelId } = resolveModelForTask("clipping", prefs);
		return getModelById(modelId)?.contextSize ?? DEFAULT_CONTEXT;
	} catch {
		try {
			const { getModelById, DEFAULT_MODEL_ID } = await import("../llm/backends/model-catalog");
			return getModelById(DEFAULT_MODEL_ID)?.contextSize ?? 2048;
		} catch {
			return 2048;
		}
	}
}

// ─── Main Function ───────────────────────────────────────────────────────────

export interface ChunkProgressInfo {
	done: number;
	total: number;
	/** Time range of the current chunk being analyzed (seconds). */
	chunkStartSec: number;
	chunkEndSec: number;
	/** Number of words in this chunk. */
	chunkWords: number;
	/** What the engine is doing right now. */
	phase: "analyzing" | "parsing" | "scoring" | "refining" | "quality" | "done";
	/** Clips found so far across all completed chunks. */
	clipsFoundSoFar: number;
	/** Scoring and quality: the clip it is at, of how many. */
	clip?: { n: number; total: number };
}

export async function detectSegmentsLLM(
	words: SttWord[],
	options?: DetectionOptions & {
		onChunkProgress?: (info: ChunkProgressInfo) => void;
		/**
		 * Called after each chunk completes with all clips found so far.
		 * Use this to incrementally persist clips to the database.
		 */
		onClipsFound?: (segments: LLMDetectedSegment[], info: {
			chunksCompleted: number;
			chunksTotal: number;
			isComplete: boolean;
		}) => void;
		/** Set to false to skip automatic boundary refinement. Default: true */
		refineBoundaries?: boolean;
		/** Set to false to skip the quality pipeline. Default: true */
		runQualityPipeline?: boolean;
		/**
		 * The model writes only a few words a second (a person's own machine with no graphics card):
		 * it reads the talk once, and is asked for no more picks than the count needs.
		 */
		slowModel?: boolean;
		/** Which pass this is (1-based). Default: 1 */
		passNumber?: number;
		/** Existing clip time ranges to avoid (for multi-pass). */
		existingClipRanges?: Array<{ start_sec: number; end_sec: number }>;
		/** Scene captions already stored for this file. Title and hook see the lines inside each clip. */
		visionFrames?: unknown;
		/**
		 * After quotes are matched and before scoring. Throw to pause for a
		 * vision pass over just those spans. Return extra frames to score with.
		 */
		beforeScore?: (
			spans: Array<{ start_sec: number; end_sec: number }>,
		) => Promise<unknown>;
		/** Resume from this chunk index (0-based). Skips already-processed chunks. */
		startFromChunk?: number;
		/** Pre-seed with clips from a previous partial run (used with startFromChunk). */
		existingSegments?: LLMDetectedSegment[];
		/** Extra audience/niche hint appended to the analysis prompt. */
		audienceHint?: string;
		/** The pipeline's Auto ASK (CTA) for the clip ideas. */
		ideaBrief?: string;
		/**
		 * The pipeline's claim-strength line for titles, hooks and reasons
		 * (lib/pipeline/agent/claim-strength.ts). Unset = the standard one.
		 */
		claimTone?: string;
		/**
		 * The language the pipeline writes its post texts in ("hi"), for titles and
		 * reasons too. Unset = the one the video speaks (title-language.ts).
		 */
		language?: string;
		/**
		 * Style the creator chose for this pipeline from a saved Research list
		 * (lib/inspiration/clip-steer.ts): what they like about videos they saved.
		 * Built in the browser; empty leaves every prompt as it was. Capped ~400 chars.
		 */
		steerHint?: string;
		/**
		 * What the vision index knows about the file, for the pre-score that
		 * chooses which picks are scored (clip-prescore.ts): who talks when, and
		 * how central each sentence window is to the file. Scene lines come from
		 * `visionFrames`. All optional; a run without them ranks on the words.
		 */
		signals?: Pick<PrescoreContext, "speakerTurns" | "centrality">;
	},
): Promise<LLMDetectedSegment[]> {
	if (!words || words.length < 10) return [];

	const claimTone = withFactsGiven(options?.claimTone);
	const language = titleLanguage(options?.language, words.map((w) => w.text).join(" "));
	const minDur = options?.minDurationSec ?? 8;
	const maxDur = options?.maxDurationSec ?? 90;
	const fallbackOpts = heuristicFallbackOptions(options, minDur, maxDur);

	// Every path leaves through the same last pass: no two ideas cover one
	// moment and no two share a reason.
	const finalSet = (clips: LLMDetectedSegment[]) =>
		finalizeIdeaSet(clips, { maxIdeas: options?.maxSegments });
	const emitAndReturn = (found: LLMDetectedSegment[]) => {
		const clips = finalSet(found);
		options?.onClipsFound?.(clips, {
			chunksCompleted: 0,
			chunksTotal: 0,
			isComplete: true,
		});
		return clips;
	};

	const engine = BrowserLLMEngine.getInstance();
	const slotted = llmSlotActive();
	const skipCtx = slotted
		? (llmContextSize() ?? DEFAULT_CONTEXT)
		: ownKeyAnswers("clipping")
			? OWN_KEY_CONTEXT_SIZE
			: await peekClippingContextSize(engine);
	const skipQuoteLlm = !slotted && !isSaladWorkerPage() && !quoteProtocolViable(skipCtx);
	if (skipQuoteLlm) {
		console.warn(
			`[ClipDetectionLLM] Skipping quote LLM (context ${skipCtx} < ${MIN_QUOTE_LLM_CONTEXT}); using pause/sentence heuristic`,
		);
		return emitAndReturn(
			heuristicLlmSegments(
				words,
				fallbackOpts,
				`this device's clipping model has a ${skipCtx}-token context, below the ${MIN_QUOTE_LLM_CONTEXT} clip detection needs (pick a 3B or larger model for Clipping in Settings → AI Models)`,
			),
		);
	}

	// Hold the clipping model for every chunk, the refinement and the quality
	// passes, so nothing swaps it out mid-run. The language box has its own.
	let lease: LlmLease | null = null;
	if (!slotted) {
		try {
			lease = await acquireLlm({ task: "clipping", reason: "clip detection" });
		} catch (err) {
			console.warn("[ClipDetectionLLM] Model load failed, using heuristic:", err);
			return emitAndReturn(
				heuristicLlmSegments(words, fallbackOpts, `the clipping model failed to load (${errorText(err)})`),
			);
		}
	}
	try {
	return await (async () => {
	// Checked on a worker page too. The pre-load peek above skips a worker page
	// because it reads this device's settings, not the box's model; here the
	// model is the one that actually loaded. A box whose Qwen 9B cannot load
	// may fall back to a model with a 2048 context, which quotes nothing that
	// matches, so running the quote protocol on it only delays the heuristic.
	// What answers this run: the lease's model (this device's, or the account's key).
	const loadedCtx = lease?.contextSize ?? engine.contextSize;
	if (!slotted && !quoteProtocolViable(loadedCtx ?? 0)) {
		console.warn(
			`[ClipDetectionLLM] Loaded model context ${loadedCtx} is too small for quote clipping; using heuristic`,
		);
		const loaded = lease?.modelId ?? engine.modelId ?? "the model";
		return emitAndReturn(
			heuristicLlmSegments(
				words,
				fallbackOpts,
				`${lease?.fellBack ? `the preferred clipping model did not load, and its fallback ${loaded}` : loaded} has a ${loadedCtx}-token context, below the ${MIN_QUOTE_LLM_CONTEXT} clip detection needs`,
			),
		);
	}
	// In the Claude artifact the engine keeps a stand-in model id while Claude answers (clipBoardWanted).
	const modelLabel = slotted
		? (llmSlotAnsweredBy() ?? "the language box model")
		: claudePlan()
			? "Claude"
			: (lease?.modelId ?? engine.modelId ?? "the clipping model");
	let chunksAsked = 0;
	let chunkErrors = 0;
	let lastChunkError = "";
	let candidates = 0;

	const passNumber = options?.passNumber ?? 1;
	const structured = clipBoardWanted(slotted || !!lease?.ownKey, engine);
	const boardLines: ClipLine[] = structured ? clipLinesFromWords(words) : [];
	if (structured) {
		console.log(`[ClipDetectionLLM] Clip board: ${boardLines.length} lines, picks held to a JSON schema`);
	}

	// Scale chunk size to the active model's context window
	const { chunkSize, segmentsPerChunk: mostPerChunk, overlap, maxResponseTokens } = getChunkConfig(
		slotted ? skipCtx : (loadedCtx ?? DEFAULT_CONTEXT),
	);

	// Create two sets of overlapping chunks: aligned (0, 800, 1600...)
	// and offset by 50% (400, 1200, 2000...) to catch boundary-crossing clips.
	// A slow model reads the aligned set only: at 8K those chunks share 300 words, two minutes of talk.
	const slow = options?.slowModel === true;
	const chunks = slow ? createChunks(words, chunkSize, overlap) : createOverlappingChunkSets(words, chunkSize, overlap);
	const segmentsPerChunk = slow ? picksPerChunk(options?.maxSegments, chunks.length, mostPerChunk) : mostPerChunk;
	// Clips are collected unscored here and scored once, after dedup. The aligned
	// and offset chunk sets overlap heavily by design, so scoring inside the loop
	// meant paying 6 LLM calls per match for clips that dedup then discarded.
	const allSegments: LLMDetectedSegment[] = options?.existingSegments ? [...options.existingSegments] : [];
	const startChunk = options?.startFromChunk ?? 0;

	for (let i = startChunk; i < chunks.length; i++) {
		const chunk = chunks[i];
		const chunkStartSec = chunk.words.length > 0 ? chunk.words[0].start : 0;
		const chunkEndSec = chunk.words.length > 0 ? chunk.words[chunk.words.length - 1].end : 0;

		options?.onChunkProgress?.({
			done: i,
			total: chunks.length,
			chunkStartSec,
			chunkEndSec,
			chunkWords: chunk.words.length,
			phase: "analyzing",
			clipsFoundSoFar: allSegments.length,
		});

		chunksAsked++;
		try {
			if (structured) {
				// The numbered board for this chunk: whole lines inside its word range.
				const chunkEnd = chunk.globalOffset + chunk.words.length;
				const lines = boardLines.filter(
					(line) => line.startWordIdx >= chunk.globalOffset && line.endWordIdx <= chunkEnd,
				);
				if (lines.length >= 2) {
					const window = { lines, first: lines[0].index, last: lines[lines.length - 1].index };
					const picks = await completeStructuredWith(askStructured, {
						prompt: buildClipPickPrompt({
							window,
							minSec: minDur,
							maxSec: maxDur,
							maxClips: segmentsPerChunk,
							existingClipRanges: options?.existingClipRanges,
							audienceHint: options?.audienceHint,
							ideaBrief: options?.ideaBrief,
							steerHint: options?.steerHint,
							claimTone,
						}),
						systemPrompt: CLIP_PICK_SYSTEM,
						maxTokens: Math.min(maxResponseTokens, 120 + segmentsPerChunk * 70),
						temperature: 0.3,
						schema: clipPickSchema(window.first, window.last, segmentsPerChunk),
						validate: (raw) => validateClipPicks(raw, window.first, window.last),
					});
					options?.onChunkProgress?.({
						done: i,
						total: chunks.length,
						chunkStartSec,
						chunkEndSec,
						chunkWords: chunk.words.length,
						phase: "parsing",
						clipsFoundSoFar: allSegments.length,
					});
					candidates += picks.length;
					let kept = 0;
					for (const pick of picks) {
						const span = spanFromPick(boardLines, pick, { minSec: minDur, maxSec: maxDur });
						if (!span) continue;
						kept++;
						allSegments.push(provisionalSegmentFromSpan(span, passNumber));
					}
					console.log(
						`[ClipDetectionLLM] Chunk ${i + 1}/${chunks.length}: ${picks.length} pick(s), ${kept} inside ${minDur}-${maxDur}s`,
					);
				}
			} else {
				const designOutline = await clipDesignOutline(
					buildClipDesignPrompt(
						chunk.words, minDur, maxDur, segmentsPerChunk,
						options?.existingClipRanges,
						options?.audienceHint,
						options?.steerHint,
						options?.ideaBrief,
						claimTone,
					),
				);
				const prompt = buildQuotePrompt(
					chunk.words, minDur, maxDur, segmentsPerChunk,
					options?.existingClipRanges,
					options?.audienceHint,
					options?.steerHint,
					options?.ideaBrief,
					designOutline,
					claimTone,
				);
				const response = await askModel(prompt, {
					maxTokens: maxResponseTokens,
					temperature: 0.3,
					systemPrompt: SYSTEM_PROMPT,
				});

				options?.onChunkProgress?.({
					done: i,
					total: chunks.length,
					chunkStartSec,
					chunkEndSec,
					chunkWords: chunk.words.length,
					phase: "parsing",
					clipsFoundSoFar: allSegments.length,
				});

				// Extract quoted clips and match to word timestamps
				const quotes = extractClipQuotes(response);
				candidates += quotes.length;
				console.log(`[ClipDetectionLLM] Chunk ${i + 1}/${chunks.length}: extracted ${quotes.length} clip quotes`);

				// Match quotes against the FULL transcript, but hint towards the
				// chunk region. If a clip spans the boundary, the wider search
				// will still find it.
				const searchPadding = Math.floor(chunkSize * 0.3); // search 30% beyond chunk edges
				const matched = matchQuotesToWords(quotes, words, {
					start: Math.max(0, chunk.globalOffset - searchPadding),
					end: Math.min(words.length, chunk.globalOffset + chunk.words.length + searchPadding),
				});

				if (matched.length > 0) {
					// Hold the matches unscored — they're ranked by match similarity and
					// scored after the loop, once dedup has thrown out the duplicates the
					// overlapping chunk sets inevitably produce.
					allSegments.push(
						...matched.map((m) => provisionalSegmentFromMatch(m, passNumber)),
					);
				}
			}

			// Notify caller of clips found so far (for incremental saving)
			// Filter by duration + deduplicate before saving so partial results are clean
			if (allSegments.length > 0) {
				const durationFiltered = allSegments.filter(
					(s) => (s.end_sec - s.start_sec) >= minDur && (s.end_sec - s.start_sec) <= maxDur,
				);
				const dedupedSoFar = deduplicateSegments(
					[...durationFiltered].sort((a, b) => b.score - a.score),
					options?.existingClipRanges,
				);
				options?.onClipsFound?.(dedupedSoFar, {
					chunksCompleted: i + 1,
					chunksTotal: chunks.length,
					isComplete: false,
				});
			}
		} catch (err) {
			if (isLlmPause(err)) throw err;
			chunkErrors++;
			lastChunkError = errorText(err);
			console.warn(`[ClipDetectionLLM] Chunk ${i + 1}/${chunks.length} failed:`, err);
			// Continue with remaining chunks
		}
	}

	// Why nothing usable came back, for the heuristic ideas to carry.
	const noClipsReason = (): string => {
		const asked = chunksAsked;
		if (asked > 0 && chunkErrors >= asked) {
			return `${modelLabel} failed on all ${asked} transcript chunk${asked === 1 ? "" : "s"} (last error: ${lastChunkError || "unknown"})`;
		}
		const failed = chunkErrors > 0 ? `, ${chunkErrors} failed (last error: ${lastChunkError || "unknown"})` : "";
		if (candidates === 0) {
			return `${modelLabel} returned no clips in ${asked} transcript chunk${asked === 1 ? "" : "s"}${failed}`;
		}
		return `${modelLabel} returned ${candidates} clip${candidates === 1 ? "" : "s"} in ${asked} chunk${asked === 1 ? "" : "s"}${failed}, but none could be placed in the transcript at ${minDur}-${maxDur}s`;
	};

	// Filter by duration constraints
	const inBounds = allSegments.filter(
		(s) => (s.end_sec - s.start_sec) >= minDur && (s.end_sec - s.start_sec) <= maxDur,
	);

	// Unscored picks get a pre-score from what costs no model call (the opening
	// words, clean edges, how many windows picked the moment, length, pace), so
	// the dedup and the spread below choose between them on something better
	// than transcript order. Counted before dedup: a duplicate pick is the
	// agreement signal.
	const filtered = prescoreProvisional(inBounds, words, {
		speakerTurns: options?.signals?.speakerTurns,
		centrality: options?.signals?.centrality,
		frames: normalizeVisionFrames(options?.visionFrames),
	});

	// Rank before dedup. Dedup is greedy — it keeps whichever of two overlapping
	// clips comes first — so this ordering picks the winner. Provisional clips
	// rank by pre-score, already-scored ones by composite score; both are
	// 0-1, and `deduplicateSegments` itself only reads start_sec/end_sec.
	filtered.sort((a, b) => b.score - a.score);

	// De-duplicate overlapping segments (greedy: keep highest-scored)
	const dedupedAll = deduplicateSegments(filtered, options?.existingClipRanges);
	const cap = options?.maxSegments;
	const capN = typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? Math.max(1, Math.round(cap)) : 0;
	// Unscored picks all tie, so the spread takes SPREAD_POOL times the count
	// across the video, scoring ranks them, and the best `capN` go on to the
	// quality passes (QA 2026-11-10: one pick per stretch kept a mic check).
	const pool = capN && dedupedAll.some((s) => s.provisional) ? capN * SPREAD_POOL : capN;
	const deduped = pool ? spreadUnscoredPicks(dedupedAll, pool) : dedupedAll;

	// Now — and only now — pay for scoring, on the clips that actually survived.
	const provisionalCount = deduped.filter((s) => s.provisional).length;
	if (provisionalCount > 0) {
		console.log(
			`[ClipDetectionLLM] Scoring ${provisionalCount} clip(s) after dedup (${allSegments.length} match(es) collected across ${chunks.length} chunk(s))`,
		);
	}
	let visionFrames = options?.visionFrames;
	if (options?.beforeScore && deduped.some((segment) => segment.provisional)) {
		const extra = await options.beforeScore(
			deduped
				.filter((segment) => segment.provisional)
				.map((segment) => ({
					start_sec: segment.start_sec,
					end_sec: segment.end_sec,
				})),
		);
		if (extra) visionFrames = mergeVisionFrames(visionFrames, extra);
	}
	const scored = await scoreProvisionalSegments(
		deduped,
		words,
		passNumber,
		minDur,
		visionFrames,
		(done, total) => {
			options?.onChunkProgress?.({
				done: chunks.length,
				total: chunks.length,
				chunkStartSec: 0,
				chunkEndSec: 0,
				chunkWords: 0,
				phase: "scoring",
				clipsFoundSoFar: done,
				clip: { n: Math.min(done + 1, total), total },
			});
		},
		structured,
		claimTone,
		language,
	);
	// Each clip was scored alone. Put the fresh ones side by side so they rank
	// on one scale before the cap chooses between them.
	const compared = structured
		? await rankByComparison(deduped, scored, (done) => {
				options?.onChunkProgress?.({
					done: chunks.length,
					total: chunks.length,
					chunkStartSec: 0,
					chunkEndSec: 0,
					chunkWords: 0,
					phase: "scoring",
					clipsFoundSoFar: done,
				});
			})
		: scored;
	// The best `capN` of the pool pay for the quality passes, plus a few in
	// reserve: the passes can mark a clip down (it does not stand alone, a
	// figure needs its context), and the cap after them then has another to take.
	const keepForQuality = qualityPoolSize(capN, pool, options?.runQualityPipeline !== false && options?.refineBoundaries !== false);
	const selected = pool > capN ? capIdeas(dedupeOverlappingIdeas(compared), keepForQuality) : compared;
	selected.sort((a, b) => a.start_sec - b.start_sec);

	// Replace the provisional clips streamed during the loop with the scored set.
	// The quality pipeline below can take a while, so don't make callers wait for
	// it to see real titles and scores.
	if (provisionalCount > 0) {
		options?.onClipsFound?.(selected, {
			chunksCompleted: chunks.length,
			chunksTotal: chunks.length,
			isComplete: false,
		});
	}

	options?.onChunkProgress?.({
		done: chunks.length,
		total: chunks.length,
		chunkStartSec: 0,
		chunkEndSec: 0,
		chunkWords: 0,
		phase: "done",
		clipsFoundSoFar: selected.length,
	});

	// ── Full quality pipeline ────────────────────────────────────────────
	if (options?.runQualityPipeline !== false && options?.refineBoundaries !== false && selected.length > 0) {
		options?.onChunkProgress?.({
			done: chunks.length,
			total: chunks.length,
			chunkStartSec: 0,
			chunkEndSec: 0,
			chunkWords: 0,
			phase: "quality",
			clipsFoundSoFar: selected.length,
		});

		try {
			const { runQualityPipeline: runPipeline, qualityScoreAdjustment } = await import("./quality-pipeline");
			const enhanced = await runPipeline(words, selected, {
				minDurationSec: minDur,
				visionFrames,
				structured,
				language,
				onProgress: (pass, done, total) => {
					console.log(`[ClipDetectionLLM] Quality pass "${pass}": ${done}/${total}`);
					options?.onChunkProgress?.({
						done: chunks.length,
						total: chunks.length,
						chunkStartSec: 0,
						chunkEndSec: 0,
						chunkWords: 0,
						phase: "quality",
						clipsFoundSoFar: selected.length,
						clip: { n: Math.min(Math.max(done, 1), total), total },
					});
				},
			});

			// Apply quality results back to the segments
			// The pipeline may have split clips, so we return the enhanced ones
			const result: LLMDetectedSegment[] = enhanced.map((e) => {
				const scoreDelta = qualityScoreAdjustment(e.quality);
				const { quality: found, ...clip } = e;
				return {
				...clip,
				score: Math.max(0, Math.min(1, e.score + scoreDelta)),
				quality: {
					standalone: found.standaloneScore,
					issue: found.standaloneIssue,
					note: found.standaloneNote,
					hook: found.hookScore,
					needsEarlierContext: found.hasContextDependency,
					hookMoved: found.hookMoved,
					scoreDelta,
				},
				detection_method: "llm" as const,
				title: e.title || "",
				reason: (e as unknown as LLMDetectedSegment).reason || "",
				hook_quality: e.quality.hookScore || (e as unknown as LLMDetectedSegment).hook_quality || 5,
				completeness: 10, // refined by pipeline
				engagement: (e as unknown as LLMDetectedSegment).engagement || 5,
				suggested_platform: (e as unknown as LLMDetectedSegment).suggested_platform || "all",
				boundariesRefined: e.boundariesRefined,
				refinementNote: e.refinementNote,
				pass: passNumber,
				};
			});

			// Re-filter by duration after quality pipeline (boundary refinement,
			// filler trimming, or splitting may have shortened clips below minDur)
			const postQualityFiltered = result.filter(
				(s) => (s.end_sec - s.start_sec) >= minDur && (s.end_sec - s.start_sec) <= maxDur,
			);
			if (postQualityFiltered.length < result.length) {
				console.log(`[ClipDetectionLLM] Post-quality filter removed ${result.length - postQualityFiltered.length} clip(s) that fell below ${minDur}s minimum`);
			}

			// Boundary refinement can widen a clip into its neighbour and a split
			// hands back sub-clips, so the set is deduplicated (and capped) again.
			const kept = await groundClipTitles(finalSet(
				postQualityFiltered.length > 0
					? postQualityFiltered
					: finalizeClipIdeas(words, selected, {
							minDurationSec: minDur,
							maxDurationSec: maxDur,
							maxSegments: options?.maxSegments,
							existingClipRanges: options?.existingClipRanges,
							passNumber,
						}, noClipsReason()),
			), claimTone, language);
			options?.onClipsFound?.(kept, {
				chunksCompleted: chunks.length,
				chunksTotal: chunks.length,
				isComplete: true,
			});

			return kept;
		} catch (err) {
			if (isLlmPause(err)) throw err;
			console.warn("[ClipDetectionLLM] Quality pipeline failed (non-fatal):", err);
		}
	}

	const kept = await groundClipTitles(
		finalSet(
			finalizeClipIdeas(words, selected, {
				minDurationSec: minDur,
				maxDurationSec: maxDur,
				maxSegments: options?.maxSegments,
				existingClipRanges: options?.existingClipRanges,
				passNumber,
			}, noClipsReason()),
		),
		claimTone,
		language,
	);
	options?.onClipsFound?.(kept, {
		chunksCompleted: chunks.length,
		chunksTotal: chunks.length,
		isComplete: true,
	});

	return kept;
	})();
	} finally {
		lease?.release();
	}
}

/**
 * Check if the LLM engine is available and ready.
 */
export async function isLLMAvailable(): Promise<boolean> {
	// The account's own key answers clipping: nothing has to run on this device.
	if (ownKeyAnswers("clipping")) return true;
	const engine = BrowserLLMEngine.getInstance();
	if (engine.status === "ready") return true;
	if (engine.status === "unsupported") return false;

	// The feature is usable if EITHER backend can run:
	//   - wllama: CPU via WebAssembly (works without WebGPU, e.g. iOS < 18)
	//   - webllm: requires WebGPU
	// Don't load the model here — just probe capabilities.
	if (typeof WebAssembly !== "undefined") return true;
	return engine.isWebGPUAvailable();
}

// ─── Prompt Construction ─────────────────────────────────────────────────────

/** Qwen 3.8 outlines which moments to keep. The quote pass stays at temperature 0.3.
 * Thinking mode spends the whole budget on the trace and returns a blank answer. */
export const CLIP_DESIGN_TOKENS = 1500;
export const CLIP_DESIGN_TEMPERATURE = 0.6;

const CLIP_DESIGN_SYSTEM = `You are a video editor choosing social clips. Weigh the hook, whether the thought is complete, and what to leave out. Reply with a short outline of the moments worth keeping: the opening words and why each one stands alone. Do not copy a long transcript.`;

function stripThinking(text: string): string {
	return text
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<think>[\s\S]*$/i, "")
		.trim();
}

/** Design pass on the 27B only. The browser model quotes in one call. */
async function clipDesignOutline(prompt: string): Promise<string> {
	if (!llmSlotActive()) return "";
	const raw = await askModel(prompt, {
		maxTokens: CLIP_DESIGN_TOKENS,
		temperature: CLIP_DESIGN_TEMPERATURE,
		systemPrompt: CLIP_DESIGN_SYSTEM,
	});
	return stripThinking(raw).slice(0, 1500);
}

const SYSTEM_PROMPT = `You are a video editor and social media strategist. Your job is to identify the BEST segments in a video transcript that would work as standalone short-form clips.

CRITICAL RULES:
- NEVER cut a clip mid-sentence. Every clip MUST start at the beginning of a sentence and end at the end of a sentence.
- A clip should express a COMPLETE thought, story, or idea.
- Look for natural topic transitions to find start/end points.
- Prefer clips with a strong opening line (hook) that grabs attention.
- Return clips by quoting the EXACT transcript text.`;

export function buildClipDesignPrompt(
	words: SttWord[],
	minDur: number,
	maxDur: number,
	segmentsPerChunk: number,
	existingClipRanges?: Array<{ start_sec: number; end_sec: number }>,
	audienceHint?: string,
	steerHint?: string,
	ideaBrief?: string,
	claimTone?: string,
): string {
	const transcriptText = transcriptWithPauseMarkers(words);
	const totalDuration = words.length > 0
		? (words[words.length - 1].end - words[0].start).toFixed(1)
		: "0";
	const ranges = (existingClipRanges ?? [])
		.filter((range) => range.end_sec > range.start_sec)
		.map((range) => `${formatTimestamp(range.start_sec)}-${formatTimestamp(range.end_sec)}`);
	const avoid = ranges.length ? `\n\nAlready chosen. Do not overlap: ${ranges.join(", ")}.` : "";
	const audience = audienceHint?.trim()
		? `\n\nAudience: ${audienceHint.trim().slice(0, 400)}.`
		: "";
	const brief = ideaBrief?.trim()
		? `\n\nBrief:\n${ideaBrief.trim().slice(0, 2000)}`
		: "";
	const steer = steerHint?.trim().slice(0, 400).trim() ?? "";
	const trendNote = steer ? `\n\nPrefer openings in this style: ${steer}` : "";
	const claim = toneOnly(claimTone);
	const tone = claim ? `\n\n${claim}` : "";
	return `Choose up to ${segmentsPerChunk} moments that would stand alone as clips between ${minDur} and ${maxDur} seconds.
End with a short outline. Name each moment by its opening words and why it works.${avoid}${audience}${brief}${trendNote}${tone}

TRANSCRIPT (${totalDuration}s, ${words.length} words):
${transcriptText}`;
}

/** Asks for clips as quotes: nothing in the answer is the model's own writing. */
export function buildQuotePrompt(
	words: SttWord[],
	minDur: number,
	maxDur: number,
	segmentsPerChunk: number,
	existingClipRanges?: Array<{ start_sec: number; end_sec: number }>,
	audienceHint?: string,
	steerHint?: string,
	ideaBrief?: string,
	designOutline?: string,
	claimTone?: string,
): string {
	// Pause markers tell the model how long a stretch is. The quote itself stays plain words.
	const transcriptText = transcriptWithPauseMarkers(words);

	const totalDuration = words.length > 0
		? (words[words.length - 1].end - words[0].start).toFixed(1)
		: "0";

	// Build avoidance instruction if there are existing clips
	let avoidInstruction = "";
	if (existingClipRanges && existingClipRanges.length > 0) {
		const ranges = existingClipRanges
			.map((r) => `${formatTimestamp(r.start_sec)}-${formatTimestamp(r.end_sec)}`)
			.join(", ");
		avoidInstruction = `\n\nIMPORTANT: Clips have already been found in these time ranges: ${ranges}. Find DIFFERENT clips that do NOT overlap with these ranges. Look for content that was previously missed.`;
	}

	const audienceInstruction = audienceHint?.trim()
		? `\n\nAudience: prefer clips that would land with this creator's audience (${audienceHint.trim().slice(0, 400)}).`
		: "";

	const briefInstruction = ideaBrief?.trim()
		? `\n\nBrief (choose a moment and a title that follow it; do not invent facts that are not in the footage):\n${ideaBrief.trim().slice(0, 2000)}`
		: "";

	const steerCapped = steerHint?.trim().slice(0, 400).trim() ?? "";
	const trendInstruction = steerCapped
		? `\n\nThe creator's chosen style (prefer moments that can open this way; do not quote other videos): ${steerCapped}`
		: "";

	const claim = toneOnly(claimTone);
	const toneInstruction = claim ? `\n\n${claim} This applies to every title.` : "";
	const designInstruction = designOutline?.trim()
		? `\n\nA design pass chose these moments. Quote those spans verbatim when they fit the duration rules:\n${designOutline.trim()}`
		: "";

	const minWords = Math.ceil(minDur * 2.5); // ~2.5 words per second of speech
	const idealDur = Math.min(maxDur, Math.max(minDur, 40));

	return `Analyze this video transcript and identify up to ${segmentsPerChunk} segments that would make great standalone clips.

Duration: each clip MUST be between ${minDur} and ${maxDur} seconds (approximately ${minWords}+ words). Prefer clips near ${idealDur}s that capture a COMPLETE thought. Do not propose clips shorter than ${minDur}s or longer than ${maxDur}s.

IMPORTANT: Do NOT quote short fragments of only 1-3 sentences. Each clip should be a SUBSTANTIAL excerpt — a complete story, argument, or idea with beginning, middle, and end.

For each clip, quote the EXACT transcript text between ---CLIP--- and ---END--- markers. Copy the words EXACTLY as they appear — do not rephrase, add punctuation, or change anything.

Example format:
---CLIP---
the exact words from the transcript that should be in this clip copied verbatim
---END---
---CLIP---
another clip also copied verbatim from the transcript
---END---

CRITICAL RULES:
- Each clip MUST be at least ${minWords} words long. Short clips of 5-15 words are NEVER acceptable.
- NEVER start a clip mid-sentence. The clip MUST begin at the start of a sentence.
- NEVER end a clip mid-sentence. The clip MUST end at the end of a complete sentence.
- Copy the spoken words EXACTLY. Do not add or remove words.
- Lines may start with a time marker like [0:18]. That marks a pause. Do not copy the marker into the quote.
- Each clip should express a COMPLETE thought, story, or idea.
- Find as many good clips as possible (up to ${segmentsPerChunk}). More clips = better.
- Stay inside ${minDur}-${maxDur} seconds. A clip that overshoots the maximum is unusable.
- If the transcript is low-quality or unintelligible, return no clips.${avoidInstruction}${audienceInstruction}${briefInstruction}${trendInstruction}${designInstruction}${toneInstruction}

TRANSCRIPT (${totalDuration}s, ${words.length} words):
${transcriptText}`;
}

/** Gap that starts a new pause marker. Same idea as a sentence break in speech. */
export const PAUSE_MARKER_GAP_SEC = 0.4;

export function formatTimestamp(sec: number): string {
	const total = Math.max(0, Math.round(sec));
	const m = Math.floor(total / 60);
	const s = total % 60;
	return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Keep a short pause from dropping a marker on every word. */
const MIN_WORDS_BETWEEN_MARKERS = 12;
/** A real break still gets a marker even when few words have passed. */
const LONG_PAUSE_SEC = 1.2;

/** Transcript text with [m:ss] at the first word and at pauses that still fit the context. */
export function transcriptWithPauseMarkers(words: SttWord[]): string {
	const parts: string[] = [];
	let wordsSinceMarker = MIN_WORDS_BETWEEN_MARKERS;
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		const prev = i > 0 ? words[i - 1] : null;
		const gap = prev ? word.start - prev.end : LONG_PAUSE_SEC;
		const paused = !prev || gap >= PAUSE_MARKER_GAP_SEC;
		const longPause = !prev || gap >= LONG_PAUSE_SEC;
		if (paused && (longPause || wordsSinceMarker >= MIN_WORDS_BETWEEN_MARKERS)) {
			parts.push(`[${formatTimestamp(Math.max(0, word.start))}]`);
			wordsSinceMarker = 0;
		}
		parts.push(word.text);
		wordsSinceMarker += 1;
	}
	return parts.join(" ");
}

/** Drop pause markers so a quote can match the word list. */
export function stripPauseMarkers(quote: string): string {
	return quote
		.replace(/\[\d+:\d{2}\]\s*/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

// ─── Quote Extraction ────────────────────────────────────────────────────────

/**
 * Extract clip quotes from the LLM response using ---CLIP--- / ---END--- delimiters.
 * Very forgiving — handles variations in delimiter formatting.
 */
function extractClipQuotes(raw: string): string[] {
	const quotes: string[] = [];

	// Primary: split on ---CLIP--- / ---END--- (case-insensitive, flexible dashes)
	const clipPattern = /-{2,}\s*CLIP\s*-{2,}([\s\S]*?)-{2,}\s*END\s*-{2,}/gi;
	let match: RegExpExecArray | null;

	while ((match = clipPattern.exec(raw)) !== null) {
		const text = stripPauseMarkers(match[1]);
		if (text.length > 50) {  // Skip clips too short to be meaningful (~8+ words)
			quotes.push(text);
		}
	}

	// Fallback: if no delimited clips found, try numbered list format
	// e.g., "1. some transcript text\n2. more text"
	if (quotes.length === 0) {
		const lines = raw.split("\n").filter((l) => l.trim());
		let currentBlock = "";

		for (const line of lines) {
			const numbered = line.match(/^\d+[\.\)]\s*(.+)/);
			if (numbered) {
				if (currentBlock.length > 50) {
					quotes.push(stripPauseMarkers(currentBlock));
				}
				currentBlock = numbered[1];
			} else if (currentBlock) {
				currentBlock += " " + line.trim();
			}
		}
		if (currentBlock.length > 50) {
			quotes.push(stripPauseMarkers(currentBlock));
		}
	}

	// Fallback 2: if the LLM just returned blocks separated by blank lines
	if (quotes.length === 0) {
		const blocks = raw.split(/\n\s*\n/).map((b) => b.trim()).filter((b) => b.length > 20);
		// Only use this if we get 2+ blocks (single block is probably just the transcript echoed back)
		if (blocks.length >= 2) {
			quotes.push(...blocks.map((block) => stripPauseMarkers(block)));
		}
	}

	console.log(`[ClipDetectionLLM] Extracted ${quotes.length} clip quotes from response (${raw.length} chars)`);
	return quotes;
}

// ─── Quote-to-Words Matching ─────────────────────────────────────────────────

/**
 * Match extracted clip quotes to word-level timestamps.
 */
function matchQuotesToWords(
	quotes: string[],
	words: SttWord[],
	searchRange?: { start: number; end: number },
): MatchResult[] {
	const results: MatchResult[] = [];

	for (const quote of quotes) {
		const match = matchTranscriptQuote(quote, words, {
			minSimilarity: 0.65,
			searchRange,
		});

		if (match) {
			// Reject matches with too few words — these produce 0-3s junk clips
			const matchedWordCount = match.endWordIdx - match.startWordIdx;
			if (matchedWordCount < 15) {
				console.warn(
					`[ClipDetectionLLM] Rejecting match with only ${matchedWordCount} words (need ≥15): "${match.matchedText.slice(0, 60)}…"`,
				);
				continue;
			}
			console.log(
				`[ClipDetectionLLM] Matched quote (${match.similarity.toFixed(2)} similarity, ${matchedWordCount} words): ` +
				`words[${match.startWordIdx}..${match.endWordIdx}] = "${match.matchedText.slice(0, 60)}…"`,
			);
			results.push(match);
		} else {
			console.warn(
				`[ClipDetectionLLM] Failed to match quote: "${quote.slice(0, 80)}…"`,
			);
		}
	}

	return results;
}




/**
 * Wrap a transcript match as an unscored clip so it can be duration-filtered,
 * ranked and deduplicated before we spend any LLM calls on it.
 */
function provisionalSegmentFromMatch(
	match: MatchResult,
	passNumber: number,
): LLMDetectedSegment {
	return {
		start_sec: match.start_sec,
		end_sec: match.end_sec,
		text: match.matchedText,
		// Stand-in for the composite score until scoring runs. Also 0-1, so the
		// greedy dedup ordering still means "keep the better clip".
		score: match.similarity,
		word_count: match.endWordIdx - match.startWordIdx,
		title: "Auto-detected clip",
		reason: "",
		hook_quality: 5,
		completeness: 5,
		engagement: 5,
		suggested_platform: "all",
		detection_method: "llm",
		startWordIdx: match.startWordIdx,
		endWordIdx: match.endWordIdx,
		pass: passNumber,
		provisional: true,
	};
}

/**
 * Keep `cap` of the deduplicated picks for scoring. Unscored clip-board picks
 * all carry the same stand-in score, so ranking them kept transcript order and
 * the cap kept the first ones: every idea from a 62-min webinar came from
 * 4:40-6:50, a podcast's from 2:18-5:40 (QA 2026-11-09, job 99ab7e0d). While
 * the picks are unscored, take them across the whole video instead: one from
 * each equal stretch of it (the best ranked there), the rest by rank.
 * Scored picks keep their order.
 */
/** How many unscored picks per wanted idea are spread across the video and scored. */
export const SPREAD_POOL = 2;

export function spreadUnscoredPicks<T extends { start_sec: number; end_sec: number; score: number; provisional?: boolean }>(
	ranked: readonly T[],
	cap: number,
): T[] {
	if (ranked.length <= cap) return [...ranked];
	if (!ranked.some((s) => s.provisional)) return ranked.slice(0, cap);
	const from = Math.min(...ranked.map((s) => s.start_sec));
	const to = Math.max(...ranked.map((s) => s.end_sec));
	const width = (to - from) / cap;
	const kept = new Set<T>();
	if (width > 0) {
		for (let b = 0; b < cap; b++) {
			const lo = from + b * width;
			const hi = b === cap - 1 ? Number.POSITIVE_INFINITY : lo + width;
			// `ranked` is best first, so the first one starting in the stretch is its best.
			const pick = ranked.find((s) => !kept.has(s) && s.start_sec >= lo && s.start_sec < hi);
			if (pick) kept.add(pick);
		}
	}
	for (const s of ranked) {
		if (kept.size >= cap) break;
		kept.add(s);
	}
	return ranked.filter((s) => kept.has(s));
}

/** A clip-board pick, held unscored until dedup. The pick's hook and title stand in for the scored ones. */
function provisionalSegmentFromSpan(
	span: { start_sec: number; end_sec: number; startWordIdx: number; endWordIdx: number; text: string; hook: string; title: string },
	passNumber: number,
): LLMDetectedSegment {
	return {
		start_sec: span.start_sec,
		end_sec: span.end_sec,
		text: span.text,
		// A fixed stand-in: picks carry no match similarity, and dedup only needs an order.
		score: 0.7,
		word_count: span.endWordIdx - span.startWordIdx,
		title: span.title || "Auto-detected clip",
		reason: span.hook,
		hook_quality: 5,
		completeness: 5,
		engagement: 5,
		suggested_platform: "all",
		detection_method: "llm",
		startWordIdx: span.startWordIdx,
		endWordIdx: span.endWordIdx,
		pass: passNumber,
		provisional: true,
	};
}

/** One schema call fills every field of a clip's score. Defaults stay when the model cannot. */
async function scoreClipStructured(
	segment: LLMDetectedSegment,
	visionFrames?: unknown,
	claimTone?: string,
	language?: string,
): Promise<LLMDetectedSegment> {
	const duration = segment.end_sec - segment.start_sec;
	const scene = sceneLinesForSpan(visionFrames, segment.start_sec, segment.end_sec);
	try {
		const score = await completeStructuredWith(askStructured, {
			prompt: buildClipScorePrompt({ text: segment.text, durationSec: duration, sceneLines: scene, title: segment.title, claimTone, language }),
			systemPrompt: CLIP_SCORE_SYSTEM,
			maxTokens: roomFor(220, language),
			temperature: 0.3,
			schema: CLIP_SCORE_SCHEMA,
			validate: validateClipScore,
		});
		const { provisional: _p, ...rest } = segment;
		// An empty reason (none given, or the reply example echoed) keeps the pick's own.
		return { ...rest, ...score, reason: score.reason || segment.reason, score: compositeClipScore(score) };
	} catch (err) {
		if (isLlmPause(err)) throw err;
		const { provisional: _p, ...rest } = segment;
		return { ...rest, title: segment.title || "Untitled Clip", score: compositeClipScore(segment) };
	}
}

/** The duration-filtered picks with every unscored one ranked by its pre-score. Scored clips pass through. */
export function prescoreProvisional(
	segments: LLMDetectedSegment[],
	words: SttWord[],
	context: PrescoreContext = {},
): LLMDetectedSegment[] {
	const unscored = segments.filter((s) => s.provisional);
	if (unscored.length === 0) return [...segments];
	const scores = prescorePicks(unscored, words, context);
	const byPick = new Map(unscored.map((s, i) => [s, scores[i]]));
	return segments.map((s) => (byPick.has(s) ? { ...s, score: byPick.get(s) as number } : s));
}

/**
 * How many of the scored pool go through the quality passes: the wanted
 * count plus a quarter more (at least one) in reserve, never more than the
 * pool. Without the passes there is nothing to hold a reserve for.
 */
export function qualityPoolSize(capN: number, pool: number, qualityRuns: boolean): number {
	if (!capN || pool <= capN || !qualityRuns) return capN;
	return Math.min(pool, capN + Math.max(1, Math.ceil(capN / 4)));
}

/** Fewer fresh clips than this are not worth a comparison call. */
const MIN_CLIPS_TO_COMPARE = 3;

/**
 * Rank the clips this run just scored against each other. `before` and
 * `after` are the same list around scoring, so the fresh ones are those that
 * were provisional. The model orders them in small groups and each clip's
 * score moves toward its standing (clip-board.ts, blendComparedScores). A
 * group whose order cannot be read is left out; clips from earlier passes are
 * never touched.
 */
async function rankByComparison(
	before: LLMDetectedSegment[],
	after: LLMDetectedSegment[],
	onProgress?: (scoredCount: number) => void,
): Promise<LLMDetectedSegment[]> {
	const fresh = after
		.map((segment, index) => ({ segment, index }))
		.filter(({ segment, index }) => before[index]?.provisional && !segment.provisional)
		// Video order: the place in a group says nothing about the earlier score.
		.sort((a, b) => a.segment.start_sec - b.segment.start_sec);
	if (fresh.length < MIN_CLIPS_TO_COMPARE) return after;
	const composites = fresh.map((f) => f.segment.score);
	const results: Array<{ group: number[]; order: number[] }> = [];
	for (const round of compareRounds(composites)) {
		for (const group of round) {
			try {
				const order = await completeStructuredWith(askStructured, {
					prompt: buildClipComparePrompt({
						clips: group.map((i) => ({
							title: fresh[i].segment.title,
							text: fresh[i].segment.text,
							durationSec: fresh[i].segment.end_sec - fresh[i].segment.start_sec,
						})),
					}),
					systemPrompt: CLIP_COMPARE_SYSTEM,
					maxTokens: 80,
					temperature: 0.2,
					schema: clipCompareSchema(group.length),
					validate: (raw) => validateClipOrder(raw, group.length),
				});
				results.push({ group, order });
			} catch (err) {
				if (isLlmPause(err)) throw err;
				console.warn("[ClipDetectionLLM] A comparison group gave no order; its clips keep their own scores:", err);
			}
			onProgress?.(fresh.length);
		}
	}
	if (results.length === 0) return after;
	const blended = blendComparedScores(composites, compareStanding(fresh.length, results));
	const out = [...after];
	fresh.forEach((f, i) => {
		out[f.index] = { ...f.segment, score: blended[i] };
	});
	console.log(
		`[ClipDetectionLLM] Compared ${fresh.length} clip(s) in ${results.length} group(s): ${fresh
			.map((f, i) => `${f.segment.score.toFixed(2)}→${blended[i].toFixed(2)}`)
			.join(", ")}`,
	);
	return out;
}

/** Recover the match a provisional segment was built from, so it can be scored. */
function matchFromSegment(segment: LLMDetectedSegment): MatchResult {
	return {
		startWordIdx: segment.startWordIdx ?? 0,
		endWordIdx: segment.endWordIdx ?? 0,
		start_sec: segment.start_sec,
		end_sec: segment.end_sec,
		similarity: segment.score,
		matchedText: segment.text,
	};
}

/**
 * Score the segments still flagged provisional, leaving already-scored ones
 * (e.g. seeded from a previous pass or a resumed run) untouched. Order is
 * preserved so callers can dedup first and score second.
 */
async function scoreProvisionalSegments(
	segments: LLMDetectedSegment[],
	words: SttWord[],
	passNumber: number,
	minDurationSec: number,
	visionFrames?: unknown,
	onProgress?: (done: number, total: number) => void,
	structured = false,
	claimTone?: string,
	language?: string,
): Promise<LLMDetectedSegment[]> {
	const pending = segments.filter((s) => s.provisional);
	if (pending.length === 0) return segments;

	const scored = new Map<LLMDetectedSegment, LLMDetectedSegment>();
	let done = 0;
	onProgress?.(0, pending.length);

	for (const segment of pending) {
		const [result] = structured
			? [await scoreClipStructured(segment, visionFrames, claimTone, language)]
			: await scoreMatchedClips(
					[matchFromSegment(segment)],
					words,
					segment.pass ?? passNumber,
					minDurationSec,
					visionFrames,
					claimTone,
					language,
				);
		if (result) scored.set(segment, result);
		done += 1;
		onProgress?.(done, pending.length);
	}

	return segments.map((s) => scored.get(s) ?? s);
}

/**
 * Score matched clips with 6 individual LLM calls per clip for metadata.
 *
 * Fields: title, reason, hook_quality, completeness, engagement, suggested_platform
 * Each field is asked in a separate LLM call to maximize reliability with local models.
 *
 * Clips shorter than minDurationSec get default scores (no LLM calls) since they'll
 * be filtered out later anyway.
 */
async function scoreMatchedClips(
	matches: MatchResult[],
	words: SttWord[],
	passNumber: number,
	minDurationSec = 0,
	visionFrames?: unknown,
	claimTone?: string,
	language?: string,
): Promise<LLMDetectedSegment[]> {
	const segments: LLMDetectedSegment[] = [];

	for (const match of matches) {
		const clipText = match.matchedText;
		const duration = match.end_sec - match.start_sec;
		const scene = sceneLinesForSpan(visionFrames, match.start_sec, match.end_sec);

		// Skip full scoring for clips that are too short — they'll be filtered out
		// by the duration filter anyway, so don't waste 6 LLM calls on them
		if (minDurationSec > 0 && duration < minDurationSec) {
			console.log(`[ClipDetectionLLM] Skipping scoring for ${duration.toFixed(1)}s clip (below ${minDurationSec}s min)`);
			segments.push({
				start_sec: match.start_sec,
				end_sec: match.end_sec,
				text: clipText,
				score: 0.1,
				word_count: match.endWordIdx - match.startWordIdx,
				title: "Auto-detected clip",
				reason: "",
				hook_quality: 3,
				completeness: 3,
				engagement: 3,
				suggested_platform: "all",
				detection_method: "llm",
				startWordIdx: match.startWordIdx,
				endWordIdx: match.endWordIdx,
				pass: passNumber,
			});
			continue;
		}

		// Run all 6 scoring calls (individual calls — local models can't
		// reliably produce structured multi-field responses)
		const [title, reason, hookQuality, completeness, engagement, platform] = await Promise.all([
			scoreField_title(clipText, duration, scene, claimTone, language),
			scoreField_reason(clipText, duration, language),
			scoreField_hookQuality(clipText, scene),
			scoreField_completeness(clipText),
			scoreField_engagement(clipText, duration),
			scoreField_suggestedPlatform(clipText, duration),
		]);

		// Compute composite score — completeness is the PRIMARY factor
		const hook = clamp(hookQuality, 1, 10);
		const comp = clamp(completeness, 1, 10);
		const eng = clamp(engagement, 1, 10);
		const score = (comp * 0.40 + hook * 0.25 + eng * 0.35) / 10;

		segments.push({
			start_sec: match.start_sec,
			end_sec: match.end_sec,
			text: clipText,
			score,
			word_count: match.endWordIdx - match.startWordIdx,
			title,
			reason,
			hook_quality: hook,
			completeness: comp,
			engagement: eng,
			suggested_platform: platform,
			detection_method: "llm",
			startWordIdx: match.startWordIdx,
			endWordIdx: match.endWordIdx,
			pass: passNumber,
		});
	}

	return segments;
}

// ─── Individual Field Scoring ────────────────────────────────────────────────

const SCORING_SYSTEM_PROMPT = `You are a video editor and social media strategist. You evaluate video clip segments for their potential as social media content. Reply with ONLY what is asked — nothing else.`;

async function scoreField_title(
	clipText: string,
	durationSec: number,
	sceneLines = "",
	claimTone = "",
	language = "",
): Promise<string> {
	try {
		const scene = sceneLines.trim()
			? `\n\nON SCREEN (only this clip):\n${sceneLines.trim()}`
			: "";
		const tone = claimTone.trim() ? `\n\n${claimTone.trim()}` : "";
		const raw = await askModel(
			`Write a short, catchy title${language && ` ${language}`} (max 60 characters) for this ${Math.round(durationSec)}s video clip.\n\nCLIP TEXT: "${clipText.slice(0, 500)}"${scene}${tone}\n\nReply with ONLY the title — no quotes, no explanation.`,
			{ maxTokens: roomFor(30, language), temperature: 0.4, systemPrompt: SCORING_SYSTEM_PROMPT },
		);
		return raw.trim().replace(/^["']|["']$/g, "").slice(0, 80) || "Untitled Clip";
	} catch (err) {
		if (isLlmPause(err)) throw err;
		return "Untitled Clip";
	}
}

async function scoreField_reason(
	clipText: string,
	durationSec: number,
	language = "",
): Promise<string> {
	try {
		const raw = await askModel(
			`In ONE sentence${language && ` ${language}`}, explain why this ${Math.round(durationSec)}s clip would make a great social media post.\n\nCLIP TEXT: "${clipText.slice(0, 500)}"\n\nReply with ONE sentence only.`,
			{ maxTokens: roomFor(50, language), temperature: 0.4, systemPrompt: SCORING_SYSTEM_PROMPT },
		);
		return raw.trim().replace(/^["']|["']$/g, "").slice(0, 200) || "";
	} catch (err) {
		if (isLlmPause(err)) throw err;
		return "";
	}
}

async function scoreField_hookQuality(
	clipText: string,
	sceneLines = "",
): Promise<number> {
	try {
		const firstWords = clipText.split(/\s+/).slice(0, 15).join(" ");
		const scene = sceneLines.trim()
			? `\n\nON SCREEN AT THE OPEN:\n${sceneLines.trim().split("\n").slice(0, 4).join("\n")}`
			: "";
		const raw = await askModel(
			`Rate the opening hook of this video clip on a 1-10 scale. A strong hook (8-10) makes viewers stop scrolling immediately. A weak hook (1-4) starts with filler or boring context.\n\nOPENING (first ~15 words): "${firstWords}"${scene}\n\nReply with ONLY a number from 1 to 10.`,
			{ maxTokens: 5, temperature: 0.2, systemPrompt: SCORING_SYSTEM_PROMPT },
		);
		const parsed = parseInt(raw.replace(/\D/g, ""), 10);
		return (parsed >= 1 && parsed <= 10) ? parsed : 5;
	} catch (err) {
		if (isLlmPause(err)) throw err;
		return 5;
	}
}

async function scoreField_completeness(clipText: string): Promise<number> {
	try {
		const raw = await askModel(
			`Rate the completeness of this video clip on a 1-10 scale. 10 = the clip expresses a fully complete thought/story with proper sentence boundaries. 1 = cut mid-sentence or missing context.\n\nCLIP TEXT: "${clipText.slice(0, 600)}"\n\nReply with ONLY a number from 1 to 10.`,
			{ maxTokens: 5, temperature: 0.2, systemPrompt: SCORING_SYSTEM_PROMPT },
		);
		const parsed = parseInt(raw.replace(/\D/g, ""), 10);
		return (parsed >= 1 && parsed <= 10) ? parsed : 5;
	} catch (err) {
		if (isLlmPause(err)) throw err;
		return 5;
	}
}

async function scoreField_engagement(
	clipText: string,
	durationSec: number,
): Promise<number> {
	try {
		const raw = await askModel(
			`Rate how engaging this ${Math.round(durationSec)}s video clip would be as a social media post on a 1-10 scale. 10 = extremely viral and shareable. 1 = boring and forgettable.\n\nCLIP TEXT: "${clipText.slice(0, 500)}"\n\nReply with ONLY a number from 1 to 10.`,
			{ maxTokens: 5, temperature: 0.2, systemPrompt: SCORING_SYSTEM_PROMPT },
		);
		const parsed = parseInt(raw.replace(/\D/g, ""), 10);
		return (parsed >= 1 && parsed <= 10) ? parsed : 5;
	} catch (err) {
		if (isLlmPause(err)) throw err;
		return 5;
	}
}

async function scoreField_suggestedPlatform(
	clipText: string,
	durationSec: number,
): Promise<string> {
	const VALID_PLATFORMS = ["tiktok", "reels", "shorts", "all"];
	try {
		const raw = await askModel(
			`Which social media platform is this ${Math.round(durationSec)}s clip best suited for?\n\nCLIP TEXT: "${clipText.slice(0, 300)}"\n\nReply with ONLY one of: tiktok, reels, shorts, all`,
			{ maxTokens: 5, temperature: 0.2, systemPrompt: SCORING_SYSTEM_PROMPT },
		);
		const cleaned = raw.trim().toLowerCase().replace(/[^a-z]/g, "");
		return VALID_PLATFORMS.includes(cleaned) ? cleaned : "all";
	} catch (err) {
		if (isLlmPause(err)) throw err;
		return "all";
	}
}

// ─── Chunking ────────────────────────────────────────────────────────────────

interface Chunk {
	words: SttWord[];
	globalOffset: number;
}

function createChunks(words: SttWord[], chunkSize: number, overlap: number, startOffset = 0): Chunk[] {
	// Apply start offset
	if (startOffset > 0 && startOffset < words.length) {
		const offsetWords = words.slice(startOffset);
		if (offsetWords.length < chunkSize * 0.3) return []; // too small to bother
		const chunks = createChunks(offsetWords, chunkSize, overlap);
		return chunks.map((c) => ({ ...c, globalOffset: c.globalOffset + startOffset }));
	}

	if (words.length <= chunkSize) {
		return [{ words, globalOffset: 0 }];
	}

	const chunks: Chunk[] = [];
	let offset = 0;

	while (offset < words.length) {
		const end = Math.min(offset + chunkSize, words.length);
		chunks.push({
			words: words.slice(offset, end),
			globalOffset: offset,
		});

		if (end >= words.length) break;
		offset += chunkSize - overlap;
	}

	return chunks;
}

/**
 * Create two sets of overlapping chunks to catch clips that span boundaries:
 *   Set 1: Aligned chunks (0, 800, 1600...)
 *   Set 2: Offset chunks shifted by 50% (400, 1200, 2000...)
 *
 * This ensures that any clip, no matter where it falls, will be fully
 * contained in at least one chunk.
 */
function createOverlappingChunkSets(
	words: SttWord[],
	chunkSize: number,
	overlap: number,
): Chunk[] {
	const aligned = createChunks(words, chunkSize, overlap);

	// Only create offset chunks if there are enough chunks to matter
	if (aligned.length <= 1) return aligned;

	const halfChunk = Math.floor(chunkSize / 2);
	const offset = createChunks(words, chunkSize, overlap, halfChunk);

	// Interleave: aligned first, then offset, so early chunks are processed first
	// Mark offset chunks for logging
	console.log(
		`[ClipDetectionLLM] Created ${aligned.length} aligned + ${offset.length} offset chunks ` +
		`(${aligned.length + offset.length} total) for ${words.length} words`,
	);

	return [...aligned, ...offset];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

/**
 * Drop clips that are the same moment as a better one. Input is ranked best
 * first and comes back in that order. A clip more than half inside an earlier
 * pass's range is skipped; between clips here, more than half of the shorter
 * one shared (a clip inside a longer one included) or reaching into two kept
 * clips means only the better one stays. Containment used to be allowed, so a
 * long clip came back alongside the two short ones it covered.
 */
function deduplicateSegments(
	segments: LLMDetectedSegment[],
	existingRanges?: Array<{ start_sec: number; end_sec: number }>,
): LLMDetectedSegment[] {
	const fresh = existingRanges?.length
		? segments.filter((seg) => {
				const segDuration = seg.end_sec - seg.start_sec;
				return !existingRanges.some((existing) => {
					const overlapDuration = Math.max(
						0,
						Math.min(seg.end_sec, existing.end_sec) - Math.max(seg.start_sec, existing.start_sec),
					);
					return overlapDuration > 0 && overlapDuration / segDuration > 0.5;
				});
			})
		: segments;
	return dedupeOverlappingIdeas(fresh);
}

const VISION_PLAN_SYSTEM = `You are a video editor. You pick short social clips from a timed scene list. Reply only in the requested blocks.`;

/** Scene lines the speechless plan reads; each can run to 1000 characters. */
const MAX_PLAN_SCENE_LINES = 120;

/**
 * Speechless files: the vision box already wrote a timed scene list.
 * This asks the language model for the span, title, and reason.
 */
export async function planVisionClipsLLM(
	frames: Array<{ t: number; description: string }>,
	options?: {
		maxSegments?: number;
		minDurationSec?: number;
		maxDurationSec?: number;
		ideaBrief?: string;
		avoidRanges?: Array<{ start_sec: number; end_sec: number }>;
		/** The pipeline's claim-strength line for titles (lib/pipeline/agent/claim-strength.ts). */
		claimTone?: string;
		/** The language the pipeline writes its post texts in ("hi"). Nobody speaks here to go by. */
		language?: string;
	},
): Promise<LLMDetectedSegment[]> {
	const language = titleLanguage(options?.language, "");
	// The whole file's captions can run past a thousand lines: the plan reads an even sample.
	const step = Math.max(1, frames.length / MAX_PLAN_SCENE_LINES);
	const sampled = frames.length > MAX_PLAN_SCENE_LINES
		? Array.from({ length: MAX_PLAN_SCENE_LINES }, (_, i) => frames[Math.floor(i * step)])
		: frames;
	const lines = formatSceneLines(sampled);
	if (!lines.trim()) return [];
	const maxSegments = options?.maxSegments ?? 5;
	const minDur = options?.minDurationSec ?? 8;
	const maxDur = options?.maxDurationSec ?? 90;
	const brief =
		(options?.ideaBrief?.trim()
			? `\n\nBrief (choose a moment and a title that follow it; do not invent facts that are not in the footage):\n${options.ideaBrief.trim().slice(0, 2000)}`
			: "") + `\n\n${withFactsGiven(options?.claimTone)} This applies to every title.`;
	const avoid = (options?.avoidRanges ?? [])
		.filter((range) => range.end_sec > range.start_sec)
		.map((range) => `${Math.round(range.start_sec)}s–${Math.round(range.end_sec)}s`);
	const avoidNote = avoid.length
		? `\n\nAlready chosen. Do not overlap these spans: ${avoid.join(", ")}.`
		: "";
	const designOutline = await clipDesignOutline(
		`This video has no usable speech. Each line is a time and what is on screen.

${lines}

Choose up to ${maxSegments} moments between ${minDur} and ${maxDur} seconds. End with a short outline: a start, an end, and why that moment stands alone.${brief}${avoidNote}`,
	);
	const designNote = designOutline
		? `\n\nA design pass chose these moments. Use them when they fit:\n${designOutline}`
		: "";
	const raw = await askModel(
		`This video has no usable speech. Each line is a time and what is on screen.

${lines}

Pick up to ${maxSegments} clips. Each clip must be between ${minDur} and ${maxDur} seconds.
Use times that appear in the list.${brief}${avoidNote}${designNote}

For each clip reply exactly:
---CLIP---
START: <seconds>
END: <seconds>
TITLE: <max 60 characters${language && `, ${language}`}>
REASON: <one sentence${language && `, ${language}`}>
HOOK: <number 1-10>
---END---`,
		{ maxTokens: roomFor(700, language), temperature: 0.3, systemPrompt: VISION_PLAN_SYSTEM },
	);
	return parseVisionPlan(raw, frames, minDur, maxDur, maxSegments, options?.avoidRanges);
}

function parseVisionPlan(
	raw: string,
	frames: Array<{ t: number; description: string }>,
	minDur: number,
	maxDur: number,
	maxSegments: number,
	avoidRanges?: Array<{ start_sec: number; end_sec: number }>,
): LLMDetectedSegment[] {
	const out: LLMDetectedSegment[] = [];
	const blockRe = /-{2,}\s*CLIP\s*-{2,}([\s\S]*?)-{2,}\s*END\s*-{2,}/gi;
	let match: RegExpExecArray | null;
	while ((match = blockRe.exec(raw)) !== null && out.length < maxSegments) {
		const body = match[1];
		const start = Number(/START:\s*([0-9.]+)/i.exec(body)?.[1]);
		const end = Number(/END:\s*([0-9.]+)/i.exec(body)?.[1]);
		const title = (/TITLE:\s*(.+)/i.exec(body)?.[1] ?? "").trim().slice(0, 80);
		const reason = (/REASON:\s*(.+)/i.exec(body)?.[1] ?? "").trim().slice(0, 200);
		const hook = Number(/HOOK:\s*([0-9.]+)/i.exec(body)?.[1]);
		if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) continue;
		const duration = end - start;
		if (duration < minDur || duration > maxDur) continue;
		if (spanOverlaps(start, end, avoidRanges) || spanOverlaps(start, end, out)) continue;
		const text = sceneLinesForSpan(frames, start, end);
		out.push({
			start_sec: start,
			end_sec: end,
			text,
			score: 0.7,
			word_count: 0,
			title: title || "Untitled Clip",
			reason,
			hook_quality: hook >= 1 && hook <= 10 ? hook : 5,
			completeness: 7,
			engagement: 5,
			suggested_platform: "all",
			detection_method: "llm",
		});
	}
	return out;
}

function spanOverlaps(
	start: number,
	end: number,
	ranges: Array<{ start_sec: number; end_sec: number }> | undefined,
): boolean {
	const duration = end - start;
	if (!(duration > 0) || !ranges?.length) return false;
	return ranges.some((range) => {
		const overlap = Math.min(end, range.end_sec) - Math.max(start, range.start_sec);
		return overlap > duration * 0.5;
	});
}

// ─── A clip joined from several moments ─────────────────────────────────────

/** A clip idea whose footage is several stretches of the file, in play order. */
export type JoinedClipIdea = LLMDetectedSegment & {
	spans: ClipSpan[];
	/** Each stretch's role and the moments that could take its place (bulk-generate/clip-slots.ts). */
	slots?: ClipSlot[];
};

function clockLabel(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Pure: the idea a brand plan's parts make. Its start and end are the body's,
 * so every reader that knows one span still lands on the main stretch; `spans`
 * carries all of them. Null when the plan kept fewer than two stretches (a
 * single stretch is an ordinary idea the detector already has).
 */
export function joinedIdeaFromParts(
	parts: readonly BrandClipPart[],
	ideas: readonly LLMDetectedSegment[],
	caption = "",
): JoinedClipIdea | null {
	const body = parts.find((p) => p.beat === "body");
	const spans = normalizeClipSpans(parts.map((p) => ({ startSec: p.fromSec, endSec: p.toSec })));
	if (!body || !spans) return null;
	// The idea the body came from lends its scores; a body from the transcript alone gets the pool's median.
	const from = ideas.find((i) => Math.min(i.end_sec, body.toSec) - Math.max(i.start_sec, body.fromSec) > 0.5 * (body.toSec - body.fromSec));
	const sorted = [...ideas].sort((a, b) => a.score - b.score);
	const base = from ?? sorted[Math.floor(sorted.length / 2)];
	const hook = parts.find((p) => p.beat === "hook");
	const text = parts.map((p) => p.text.trim()).filter(Boolean).join(" … ");
	const title = (caption.trim() || hook?.text.trim() || from?.title || body.text).replace(/\s+/g, " ").slice(0, 90);
	// One slot per stretch that survived as a span: the moment in play first, then its alternates.
	const played = parts.filter((p) => p.toSec - p.fromSec >= 0.5);
	const slots =
		played.length === spans.length
			? normalizeClipSlots(
					played.map((p) => ({
						role: p.beat,
						chosen: 0,
						options: [
							{ startSec: p.fromSec, endSec: p.toSec, text: p.text },
							...(p.alternates ?? []).map((a) => ({ startSec: a.fromSec, endSec: a.toSec, text: a.text, why: a.why })),
						],
					})),
				)
			: undefined;
	return {
		start_sec: body.fromSec,
		end_sec: body.toSec,
		text,
		word_count: text.split(/\s+/).filter(Boolean).length,
		score: base?.score ?? 0.5,
		title,
		reason: `Joined from ${parts.length} moments: ${parts.map((p) => `${p.beat} at ${clockLabel(p.fromSec)}`).join(", ")}.`,
		hook_quality: base?.hook_quality ?? 0.5,
		completeness: base?.completeness ?? 0.5,
		engagement: base?.engagement ?? 0.5,
		suggested_platform: base?.suggested_platform ?? "tiktok",
		detection_method: "llm",
		spans,
		...(slots ? { slots } : {}),
	};
}

/**
 * One clip joined from a hook, a body and a payoff found in different places
 * of the file (ai-director/brand-clip-board.ts), with the ideas already found
 * as body candidates and the voice turns pairing a question with its answer.
 * Null when the model is unavailable, the footage has no body, or the plan is
 * one stretch.
 */
export async function planJoinedIdea(
	words: readonly SttWord[],
	ideas: readonly LLMDetectedSegment[],
	opts: {
		fileName?: string;
		targetSeconds?: number;
		claimTone?: string;
		claimStrength?: number;
		speakerTurns?: PrescoreContext["speakerTurns"];
	} = {},
): Promise<JoinedClipIdea | null> {
	if (words.length === 0) return null;
	try {
		const plan = await planBrandClip({
			sources: [
				{
					file: { fileId: "file", provider: "file", name: opts.fileName || "the video" },
					words: words.map((w) => ({ text: w.text, start: w.start, end: w.end })),
					textLines: [],
					visionHits: [],
					entities: [],
				},
			],
			targetSeconds: opts.targetSeconds,
			claimTone: opts.claimTone,
			claimStrength: opts.claimStrength,
			ideas: ideas.filter((i) => !("spans" in i)).map((i) => ({ startSec: i.start_sec, endSec: i.end_sec, score: i.score, title: i.title })),
			speakerTurns: opts.speakerTurns?.length ? [opts.speakerTurns] : undefined,
			complete: askStructured,
		});
		// A pick the model could not give is not worth a card: the detector's own ideas stand.
		if (plan.review !== "model") return null;
		// Titled with the hook as spoken, so a figure in the title is one the clip says.
		return joinedIdeaFromParts(plan.parts, ideas);
	} catch (err) {
		if (isLlmPause(err)) throw err;
		console.warn("[clip-detect] joined idea skipped:", err instanceof Error ? err.message : err);
		return null;
	}
}
