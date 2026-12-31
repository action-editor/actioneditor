/**
 * One clip-ideas run over a file's transcript: the same steps wherever it runs.
 *
 * Everything that reads or writes stored data goes through a `ClipIdeasPort`:
 * a browser machine's port calls small data routes checked against its job
 * (lib/clip/ideas-job-data.ts). No run happens on the server.
 * Every model call here goes through the ambient completion (`detectSegmentsLLM`,
 * `askRunModelStructured`), so it is answered by whatever runs the job: a
 * page's model or an own key's pass.
 *
 * Browser-safe: no database, no Node.
 */

import type { Card } from "@/lib/cards/types";
import type { ClipLink as CardLink } from "@/lib/clip/links/types";
import { ideasFromCards } from "@/lib/cards/ideas";
import { finalizeIdeaSet } from "@/lib/clip/idea-finalize";
import {
	askRunModelStructured,
	type ChunkProgressInfo,
	clipIdeasProvenance,
	detectSegmentsLLM,
	planJoinedIdea,
	planVisionClipsLLM,
} from "@/lib/clip/segment-detection-llm";
import { titleLanguage } from "@/lib/clip/title-language";
import { isLlmPause } from "@/lib/llm/complete-slot";
import { asExtra } from "@/lib/llm/own-keys/job-key";
import { onlyWhatIsAsked, workflowWriterFailed } from "@/lib/llm/workflow-writer";
import {
	coarseSampleTimes,
	ideasFromSceneLines,
	mergeVisionFrames,
	normalizeVisionFrames,
	timesInsideSpans,
	type VisionFrame,
} from "@/lib/vision/clip-fallback";
import { priorVisionWaits } from "@/lib/fleet/vision-wait";
import { ideasPassOf, repeatsTakenMoment } from "@/lib/clip/ideas-pass";

export type ClipWord = { text: string; start: number; end: number };

/** What the run reads about the file. */
export interface ClipIdeasSource {
	status?: string;
	text: string;
	words: ClipWord[];
	vision: unknown;
	durationSec: number;
	filename: string;
	transcriptJson: unknown;
	/** Ideas already saved for the file, so new ones do not repeat them. */
	priorRanges: Array<{ start_sec: number; end_sec: number }>;
	/**
	 * Those saved ideas whole. A later pass (lib/clip/ideas-pass.ts) keeps them
	 * and adds its own after them; a first pass replaces them.
	 */
	priorIdeas?: unknown[];
}

/** The pipeline's settings the run follows. */
export interface ClipIdeasMix {
	minDurationSec?: number;
	maxDurationSec?: number;
	maxClips?: number;
	maxClipsBrand?: number;
	claimTone?: string;
	claimStrength?: number;
	/** The language its post texts are written in ("hi"), for titles too. Unset = the one the video speaks. */
	language?: string;
	joinedClipIdeas?: boolean;
	cardIdeas?: boolean;
	steerHint?: string;
}

type Segment = Awaited<ReturnType<typeof detectSegmentsLLM>>[number];
type DetectOptions = NonNullable<Parameters<typeof detectSegmentsLLM>[1]>;
export type ClipSignals = NonNullable<DetectOptions["signals"]>;

/** Where the run's stored data comes from and goes to. */
export interface ClipIdeasPort {
	/** Told which part of the transcript, and then which clip, the model is at: for the run's progress line. */
	onFinding?(at: ChunkProgressInfo): void;
	/** A scene timeline's frames once its job is done; throws while it runs or when it failed. */
	timelineFrames(jobId: string): Promise<VisionFrame[]>;
	/** Keeps scene frames on the file, merged with what is stored now. */
	saveFrames(frames: VisionFrame[]): Promise<void>;
	/**
	 * Scene lines for the spans the scorer is about to read, or undefined to score without.
	 * May throw a wait (the server's step loop) to come back when the timeline is done.
	 */
	spanTimeline(times: number[]): Promise<VisionFrame[] | undefined>;
	/** What the vision index already knows: who talks when, and how central each part is. */
	readSignals(): Promise<ClipSignals>;
	/** The file's cards, cut and labelled (the model is asked through `askRunModelStructured`). */
	labelCards(words: ClipWord[]): Promise<{ cards: readonly Card[]; links: readonly CardLink[] }>;
	/** Saves the ideas (and the frames that scored them) on the file. */
	saveAnalysis(tagged: Segment[], frames: VisionFrame[] | undefined): Promise<void>;
	/** Relates the ideas to each other and to the person's other files; never fails the run. */
	rebuildLinks(tagged: Segment[]): Promise<{ links: unknown }>;
	/**
	 * Scene lines for the whole file (no speech to read), at these times or the reader's own.
	 * May throw a wait (the server's step loop) to come back when the timeline is done.
	 */
	fileTimeline(times: number[] | undefined): Promise<VisionFrame[]>;
}

export interface ClipIdeasRunInput {
	args: Record<string, unknown>;
	source: ClipIdeasSource;
	mix: ClipIdeasMix;
	port: ClipIdeasPort;
	/** A HighLevel workflow: nobody at a computer, so no scene timeline is started. */
	workflow: boolean;
	/** A scene timeline job this run already waited on (its frames are read, never waited for again). */
	waited: string | null;
	/** A timeline the run stopped waiting on: used if it has finished since. */
	gaveUp: string | null;
	videoUrl: string;
	/**
	 * The model writes only a few words a second (a machine with no graphics card): the run asks it for
	 * the ideas and ends. The file's topics are sorted when something asks for them.
	 */
	slowModel?: boolean;
}

/**
 * A HighLevel workflow's job whose key failed on a prompt, or whose machine's model did, stops here
 * with that line (lib/llm/workflow-writer.ts): ideas cut at pauses in place of an answer are never
 * saved for a workflow. Every other run goes on with what it has, as before.
 */
function stopOnWorkflowWriterFailure(ideas?: readonly Pick<Segment, "detection_method">[]): void {
	const failed = workflowWriterFailed("clipping", ideas?.every((idea) => idea.detection_method === "heuristic"));
	if (failed) throw failed;
}

/** The ideas for a file with a usable transcript, saved, with their links. */
export async function runClipIdeasOnTranscript(input: ClipIdeasRunInput): Promise<Record<string, unknown>> {
	const { args, source, mix, port } = input;
	const words = source.words;
	// A later pass over the file: the moments its saved ideas use are taken.
	const morePass = ideasPassOf(args) > 1;
	const taken = morePass ? source.priorRanges : [];
	let sceneFrames = normalizeVisionFrames(source.vision);
	if (!input.waited && input.gaveUp) {
		try {
			const late = await port.timelineFrames(input.gaveUp);
			if (late.length > 0) {
				sceneFrames = mergeVisionFrames(sceneFrames, late);
				await port.saveFrames(sceneFrames);
			}
		} catch {
			// Still running, failed or gone: score with what is stored.
		}
	}
	if (input.waited) {
		const loaded = await port.timelineFrames(input.waited);
		sceneFrames = mergeVisionFrames(sceneFrames, loaded);
		if (loaded.length > 0) await port.saveFrames(sceneFrames);
	}
	const beforeScore = async (spans: Array<{ start_sec: number; end_sec: number }>) => {
		const times = timesInsideSpans(spans, sceneFrames);
		if (times.length === 0 || !input.videoUrl) return undefined;
		// Optional for scoring, and browser work: a HighLevel workflow scores with the frames it has.
		if (input.workflow) return undefined;
		// One timeline wait per run: a later pass scores with the frames the first wait stored.
		if (priorVisionWaits(args) >= 1) return undefined;
		return port.spanTimeline(times);
	};

	// What the vision index already knows about the file, for the pre-score.
	const signals = await port.readSignals();
	const speakerTurns = signals.speakerTurns;

	const tagged: Segment[] = [];
	let cardsRead = false;
	let fromCards: Segment[] = [];
	if (mix.cardIdeas && (mix.maxClipsBrand ?? 0) > 0) {
		try {
			const set = await port.labelCards(words);
			cardsRead = true;
			const made = await ideasFromCards(set.cards, set.links, mix.maxClipsBrand ?? 0, askRunModelStructured, {
				minSec: mix.minDurationSec,
				maxSec: mix.maxDurationSec,
				joined: mix.joinedClipIdeas,
				claimTone: mix.claimTone,
				language: titleLanguage(mix.language, words.map((w) => w.text).join(" ")),
				taken: [...source.priorRanges, ...tagged.map((s) => ({ start_sec: s.start_sec, end_sec: s.end_sec }))],
			});
			fromCards = made.ideas as unknown as Segment[];
		} catch (err) {
			// A pause asks the language box for this prompt; swallowing it would skip card ideas on every resume.
			if (isLlmPause(err)) throw err;
			stopOnWorkflowWriterFailure();
			console.warn("[clip ideas] card ideas skipped, reading the transcript instead", err);
		}
		for (const segment of fromCards) tagged.push(segment);
	}
	if ((mix.maxClipsBrand ?? 0) > 0 && fromCards.length === 0) {
		const brandSegs = await detectSegmentsLLM(words, {
			maxSegments: mix.maxClipsBrand,
			minDurationSec: mix.minDurationSec,
			maxDurationSec: mix.maxDurationSec,
			claimTone: mix.claimTone,
			language: mix.language,
			steerHint: mix.steerHint,
			visionFrames: sceneFrames,
			signals,
			beforeScore,
			slowModel: input.slowModel,
			onChunkProgress: port.onFinding,
			existingClipRanges: [...taken, ...tagged.map((segment) => ({ start_sec: segment.start_sec, end_sec: segment.end_sec }))],
		});
		tagged.push(...brandSegs);
	}

	// One last pass keeps the better of overlapping ideas and gives each its own reason.
	const finalTagged = finalizeIdeaSet(tagged).filter((segment) => !repeatsTakenMoment(segment, taken));
	tagged.length = 0;
	tagged.push(...finalTagged);
	// One more idea, joined from a hook, a body and a payoff in different places. The first pass only:
	// its parts come from anywhere in the file, so a later one would tell the earlier ideas again.
	if (mix.joinedClipIdeas && tagged.length > 0 && fromCards.length === 0 && !morePass) {
		const joined = await planJoinedIdea(words, tagged, {
			fileName: source.filename,
			targetSeconds: mix.maxDurationSec,
			claimTone: mix.claimTone,
			claimStrength: mix.claimStrength,
			speakerTurns,
		});
		if (joined) tagged.push(joined);
	}
	// A later pass keeps the file's earlier ideas and links them with the new ones; its result is the new ones.
	const kept = morePass ? [...((source.priorIdeas ?? []) as Segment[]), ...tagged] : tagged;
	stopOnWorkflowWriterFailure(tagged);
	await port.saveAnalysis(kept, sceneFrames.length > 0 ? sceneFrames : undefined);
	const links = await port.rebuildLinks(kept);
	// The ideas are saved; the next request finds the cards labelled. A workflow's run that pays for each question, or has no key, asks nothing more once they are.
	if (!cardsRead && !input.slowModel && !onlyWhatIsAsked("clipping", input.workflow)) {
		await asExtra("clipping", () => port.labelCards(words)).catch((err) => {
			if (isLlmPause(err)) throw err;
			console.warn("[clip ideas] card labels skipped", err);
		});
	}
	return {
		count: tagged.length,
		links: links.links,
		// Pause-fallback ideas say so, with why the model path did not run.
		...clipIdeasProvenance(tagged),
		ideas: tagged.map((segment, index) => ({
			index,
			title: segment.title,
			reason: segment.reason,
			score: segment.hook_quality,
			start_sec: segment.start_sec,
			end_sec: segment.end_sec,
			suggested_platform: segment.suggested_platform,
			detection_method: segment.detection_method,
			...("spans" in segment && Array.isArray(segment.spans) ? { spans: segment.spans } : {}),
			...("slots" in segment && Array.isArray(segment.slots) ? { slots: segment.slots } : {}),
		})),
	};
}

/**
 * Ideas for a file with no speech, from what its scenes show. Reads the scenes
 * first when none are stored (a timeline this run waited on, else a new one).
 */
export async function runSpeechlessClipIdeas(
	input: Pick<ClipIdeasRunInput, "args" | "source" | "mix" | "port" | "workflow" | "waited" | "videoUrl">,
): Promise<Record<string, unknown>> {
	const { source, mix, port } = input;
	const morePass = ideasPassOf(input.args) > 1;
	const taken = morePass ? source.priorRanges : [];
	const stored = normalizeVisionFrames(source.vision);
	let frames = stored;
	if (frames.length < 2 && input.waited) {
		frames = await port.timelineFrames(input.waited);
		if (frames.length < 2) throw new Error("The vision box returned no scene lines for this file.");
	}
	if (frames.length < 2 && input.workflow) {
		// Reading the scenes is browser work (a person's tab or desktop), which a HighLevel workflow never waits on.
		throw new Error(
			"This file has no speech, and its scenes have not been read yet. Open it in Action Editor and read its scenes, then run this step again.",
		);
	}
	if (frames.length < 2) {
		if (!input.videoUrl) throw new Error("This file has no speech and no scene timeline yet.");
		frames = await port.fileTimeline(source.durationSec > 0 ? coarseSampleTimes(source.durationSec) : undefined);
		if (frames.length < 2) throw new Error("The vision box returned no scene lines for this file.");
	}
	if (stored.length < 2) await port.saveFrames(frames);

	const minDurationSec = mix.minDurationSec ?? 8;
	const maxDurationSec = mix.maxDurationSec ?? 90;
	let brandCount = mix.maxClipsBrand ?? 0;
	if (brandCount === 0) brandCount = mix.maxClips ?? 4;
	let planned = await planVisionClipsLLM(frames, {
		maxSegments: brandCount,
		minDurationSec,
		maxDurationSec,
		claimTone: mix.claimTone,
		language: mix.language,
		avoidRanges: taken,
	});
	if (planned.length === 0) {
		planned = ideasFromSceneLines(frames, { minDurationSec, maxDurationSec, maxSegments: brandCount, durationSec: source.durationSec });
	}
	planned = planned.filter((segment) => !repeatsTakenMoment(segment, taken));
	stopOnWorkflowWriterFailure(planned as unknown as Segment[]);
	const kept = morePass ? [...((source.priorIdeas ?? []) as Segment[]), ...(planned as unknown as Segment[])] : (planned as unknown as Segment[]);
	await port.saveAnalysis(kept, frames);
	return {
		count: planned.length,
		...clipIdeasProvenance(planned, "scene-fallback"),
		ideas: planned.map((segment, index) => ({
			index,
			title: segment.title,
			reason: segment.reason,
			score: segment.hook_quality,
			start_sec: segment.start_sec,
			end_sec: segment.end_sec,
			suggested_platform: segment.suggested_platform,
		})),
	};
}

