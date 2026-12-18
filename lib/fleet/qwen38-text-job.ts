import { SPAN_TIMELINE_ARG, VISION_GAVE_UP_ARG } from "@/lib/fleet/vision-wait";
import "@/lib/llm/complete-slot-node";
import { answerKeyHash } from "@/lib/fleet/text-llm-answers";
import {
	typeClipLinkPairs,
	askRunModelStructured,
} from "@/lib/clip/segment-detection-llm";
import {
	VisionTimelineWait,
	isVisionTimelineWait,
	loadClipSource,
	momentsFileFor,
	persistSceneFrames,
	saveClipAnalysis,
	resolveClipMix,
	framesFromVisionJob,
	runningJobId,
	framesFromUnknown,
	type ClipSource,
	type ServiceClient,
} from "@/lib/clip/ideas-data";
export { isVisionTimelineWait, VisionTimelineWait } from "@/lib/clip/ideas-data";
import { prepareSocialMetaJob, saveSocialMetaJob } from "@/lib/social/social-job-data";
import { type ClipIdeasPort, runClipIdeasOnTranscript, runSpeechlessClipIdeas } from "@/lib/clip/ideas-run";
import { rebuildFileLinks } from "@/lib/clip/links/store";
import { labelFileCards } from "@/lib/cards/store";
import { isQwen38TextTool } from "@/lib/fleet/features";
import {
	isLlmPause,
	LlmPause,
	completeWithSlot,
	runWithLlmComplete,
	type LlmCompleteOpts,
} from "@/lib/llm/complete-slot";
import { hasWorkflowKeyArg, ownKeyOffNoteFromArgs } from "@/lib/llm/own-keys/job-tools";
import { OWN_KEY_CONTEXT_SIZE } from "@/lib/llm/own-keys/uses";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { generateSocialMeta, type GenerateSocialMetaOptions } from "@/lib/social/meta-llm";
import { getServiceSupabase } from "@/lib/supabase/service";
import { readSpeakerTurns } from "@/lib/source/vision/speakers";
import { readSegmentCentrality } from "@/lib/source/vision/centrality";
import {
	clipSourceGate,
	normalizeVisionFrames,
	sceneLinesForSpan,
} from "@/lib/vision/clip-fallback";

/** Qwen 3.8 context on the language box. Same floor the quote clip prompts require. */
const QWEN38_CONTEXT = 4096;


export type Qwen38Completion = {
	prompt: string;
	systemPrompt?: string | null;
	maxTokens?: number | null;
	temperature?: number | null;
	thinking?: boolean | null;
	schema?: Record<string, unknown> | null;
	text: string;
};

export type Qwen38Step =
	| {
			done: false;
			prompt: string;
			systemPrompt?: string;
			maxTokens?: number;
			temperature?: number;
			thinking?: boolean;
			/** JSON Schema the box passes to llama-server as `response_format`. */
			schema?: Record<string, unknown>;
			/** The answer's key (text-llm-answers.ts): the box posts it back with the text. */
			promptKey: string;
	  }
	| { done: false; defer: true; visionJobId: string }
	| { done: true; result: Record<string, unknown> };















/**
 * One step of a clip-idea or social-copy job. Cached answers are replayed.
 * The first missing prompt is returned so the language box can call llama-server
 * on localhost and come back.
 */
export async function stepQwen38TextJob(input: {
	tool: string;
	args: Record<string, unknown>;
	userId: string;
	completions: Qwen38Completion[];
	/** Answers the server kept for this job, by answerKeyHash. */
	answers?: ReadonlyMap<string, string>;
	visionJobId?: string | null;
	/**
	 * The account's own AI key answers (lib/mcp/own-key-jobs.ts): a prompt with
	 * no stored answer is asked here, on the server, and the run goes on with
	 * what comes back. `answer` keeps the answer itself and throws an LlmPause
	 * to stop the run (out of time, or the key failed). No box is asked.
	 */
	ownKey?: {
		answer: (prompt: string, opts?: LlmCompleteOpts) => Promise<string>;
		/** The key's model, recorded where the copy names what wrote it. */
		model: string;
	};
}): Promise<Qwen38Step> {
	if (!isQwen38TextTool(input.tool)) {
		throw new Error(`Not a Qwen 3.8 text job: ${input.tool}`);
	}
	// One map by key hash: stored answers, then any the box posted whole
	// (a box on an older pack, or answers saved in args at a yield).
	const done = new Map<string, string>(input.answers ?? []);
	const seeded = Array.isArray(input.args.__qwenCompletions)
		? (input.args.__qwenCompletions as Qwen38Completion[])
		: [];
	for (const row of [...seeded, ...input.completions]) {
		if (!row || typeof row.prompt !== "string") continue;
		done.set(
			answerKeyHash(row.prompt, {
				systemPrompt: row.systemPrompt ?? undefined,
				maxTokens: row.maxTokens ?? undefined,
				temperature: row.temperature ?? undefined,
				thinking: row.thinking === true,
				schema: row.schema ?? undefined,
			}),
			String(row.text ?? ""),
		);
	}
	const complete = async (prompt: string, opts?: LlmCompleteOpts) => {
		const key = answerKeyHash(prompt, opts);
		const hit = done.get(key);
		if (hit !== undefined) return hit;
		if (input.ownKey) {
			const text = await input.ownKey.answer(prompt, opts);
			done.set(key, text);
			return text;
		}
		throw new LlmPause({
			prompt,
			systemPrompt: opts?.systemPrompt,
			maxTokens: opts?.maxTokens,
			temperature: opts?.temperature,
			thinking: opts?.thinking === true,
			schema: opts?.schema,
		});
	};
	try {
		const result = await runWithLlmComplete(
			complete,
			input.ownKey ? OWN_KEY_CONTEXT_SIZE : QWEN38_CONTEXT,
			() => runTool(input.tool, input.args, input.userId, input.visionJobId ?? null),
			input.ownKey?.model,
		);
		// A job whose key was given up part way says so where the person reads the result.
		const keyNote = ownKeyOffNoteFromArgs(input.args);
		if (keyNote) {
			const said = typeof result.note === "string" && result.note.trim() ? `${result.note.trim()} ` : "";
			return { done: true, result: { ...result, note: `${said}${keyNote}` } };
		}
		return { done: true, result };
	} catch (err) {
		if (isVisionTimelineWait(err)) {
			return { done: false, defer: true, visionJobId: err.jobId };
		}
		if (!isLlmPause(err)) throw err;
		return {
			done: false,
			promptKey: answerKeyHash(err.prompt, {
				systemPrompt: err.systemPrompt,
				maxTokens: err.maxTokens,
				temperature: err.temperature,
				thinking: err.thinking === true,
				schema: err.schema,
			}),
			prompt: err.prompt,
			systemPrompt: err.systemPrompt,
			maxTokens: err.maxTokens,
			temperature: err.temperature,
			thinking: err.thinking === true,
			...(err.schema ? { schema: err.schema } : {}),
		};
	}
}

async function runTool(
	tool: string,
	args: Record<string, unknown>,
	userId: string,
	visionJobId: string | null,
): Promise<Record<string, unknown>> {
	if (tool === "clip_generate_ideas") return runClipIdeas(args, userId, visionJobId);
	if (tool === "generate_social_meta") return runSocialMeta(args, userId);
	if (tool === "director_ask") return runDirectorAsk(args);
	throw new Error(`Not a Qwen 3.8 text job: ${tool}`);
}

/** One chat question. The worker calls llama-server, then the next user's question. */
async function runDirectorAsk(args: Record<string, unknown>): Promise<Record<string, unknown>> {
	const prompt = String(args.prompt ?? "").trim();
	if (!prompt) throw new Error("prompt is required");
	const systemPrompt = typeof args.systemPrompt === "string" ? args.systemPrompt : undefined;
	const maxTokens = typeof args.maxTokens === "number" ? args.maxTokens : 480;
	const temperature = typeof args.temperature === "number" ? args.temperature : 0.4;
	const thinking = args.thinking === true;
	const schema =
		args.schema && typeof args.schema === "object" && !Array.isArray(args.schema)
			? (args.schema as Record<string, unknown>)
			: undefined;
	const ask = (useThinking: boolean) =>
		completeWithSlot(
			async () => {
				throw new Error("director_ask runs on the language box");
			},
			prompt,
			{ systemPrompt, maxTokens, temperature, thinking: useThinking, schema },
		);
	// A thinking reply that never leaves the trace is empty after the worker
	// strips it. Ask once more with thinking off so the design still comes back.
	let text = await ask(thinking);
	if (thinking && !text.trim()) text = await ask(false);
	if (!text.trim()) throw new Error("Built In AI returned an empty answer. Try again.");
	return { ok: true, text };
}

async function runClipIdeas(
	args: Record<string, unknown>,
	userId: string,
	visionJobId: string | null,
): Promise<Record<string, unknown>> {
	const provider = String(args.provider ?? "");
	const fileId = String(args.fileId ?? "");
	if (!provider || !fileId) throw new Error("provider and fileId are required");
	const supabase = getServiceSupabase();
	const source = await loadClipSource(supabase, provider, fileId);
	const text = source.text;
	const words = source.words;
	const videoUrl = String(args.sourceVideoUrl ?? args.videoUrl ?? "").trim();
	const gate = clipSourceGate({
		status: source.status,
		text,
		wordCount: words.length,
		visionFrameCount: normalizeVisionFrames(source.vision).length,
	});
	// A HighLevel workflow runs with nobody at a computer: its file must already be transcribed. Reading
	// scenes instead is browser work (a person's tab or desktop), which a workflow never waits on.
	const workflow = hasWorkflowKeyArg(args);
	if (workflow && gate === "missing") {
		throw new Error("This file has no completed transcript yet. Transcribe it in Action Editor first, then run this step again.");
	}
	if (gate === "vision" || (gate === "missing" && videoUrl)) {
		return runSpeechlessClipIdeas({
			args,
			source,
			mix: await resolveClipMix(supabase, args, userId),
			workflow,
			waited: visionJobId ?? (typeof args.__visionWait === "string" ? args.__visionWait : null),
			videoUrl,
			port: serverClipIdeasPort({ supabase, userId, provider, fileId, args, source, videoUrl }),
		});
	}
	if (gate !== "use") {
		throw new Error("This file has no completed transcript yet. Transcribe it first.");
	}
	if (words.length === 0) {
		throw new Error("Transcript has no word-level timings to analyze.");
	}

	const mix = await resolveClipMix(supabase, args, userId);
	const waited = visionJobId ?? (typeof args.__visionWait === "string" ? args.__visionWait : null);
	const gaveUp = typeof args[VISION_GAVE_UP_ARG] === "string" ? (args[VISION_GAVE_UP_ARG] as string) : null;
	return runClipIdeasOnTranscript({
		args,
		source,
		mix,
		workflow,
		waited,
		gaveUp,
		videoUrl,
		port: serverClipIdeasPort({ supabase, userId, provider, fileId, args, source, videoUrl }),
	});
}

/**
 * The clip-ideas run's stored data, read and written here on the server
 * (lib/clip/ideas-run.ts). A browser machine's port does the same through
 * data routes. Stage 4d retires this once every run happens on a page.
 */
function serverClipIdeasPort(ctx: {
	supabase: ServiceClient;
	userId: string;
	provider: string;
	fileId: string;
	args: Record<string, unknown>;
	source: ClipSource;
	videoUrl: string;
}): ClipIdeasPort {
	const { supabase, userId, provider, fileId, args, source, videoUrl } = ctx;
	const cardFile = { provider, fileId, name: source.filename };
	// Checked once, when a span timeline is first needed.
	let timelineFile: ReturnType<typeof momentsFileFor> | undefined;
	return {
		timelineFrames: (jobId) => framesFromVisionJob(supabase, jobId, 0),
		saveFrames: (frames) => persistSceneFrames({ supabase, provider, fileId, source, frames }),
		spanTimeline: async (times) => {
			let out: unknown;
			try {
				timelineFile ??= momentsFileFor(supabase, userId, { provider, fileId, sourceId: args.sourceId, name: source.filename });
				const file = await timelineFile;
				out = await dispatchBrowserJob({
					userId,
					tool: "media_understand",
					args: {
						mode: "describe",
						clipTimeline: true,
						videoUrl,
						times,
						keepImages: false,
						...(file ? { file } : {}),
						// Optional for scoring: the run stops waiting after the cap.
						[SPAN_TIMELINE_ARG]: true,
					},
					handoff: true,
					claimTimeoutMs: 0,
				});
			} catch (err) {
				console.warn("[qwen38] span timeline skipped", err);
				return undefined;
			}
			const jobId = runningJobId(out);
			if (jobId) throw new VisionTimelineWait(jobId);
			return framesFromUnknown(out);
		},
		readSignals: async () => {
			// Either read failing leaves it out.
			const [speakerTurns, centrality] = await Promise.all([
				readSpeakerTurns(supabase, { provider, fileId }, {}).catch(() => []),
				readSegmentCentrality(supabase, { provider, fileId }),
			]);
			return { speakerTurns, centrality };
		},
		labelCards: async (words) => {
			const cardWords = words.map((w) => ({ text: String(w.text ?? ""), start: w.start, end: w.end }));
			const set = await labelFileCards(supabase, userId, cardFile, askRunModelStructured, { words: cardWords });
			return { cards: set.cards, links: set.links };
		},
		saveAnalysis: (tagged, frames) => saveClipAnalysis({ supabase, provider, fileId, source, tagged, frames }),
		rebuildLinks: async (tagged) =>
			rebuildFileLinks(supabase, userId, { provider, fileId, name: source.filename }, { ideas: tagged, typePairs: typeClipLinkPairs }),
		fileTimeline: async (times) => {
			timelineFile ??= momentsFileFor(supabase, userId, { provider, fileId, sourceId: args.sourceId, name: source.filename });
			const file = await timelineFile;
			const out = await dispatchBrowserJob({
				userId,
				tool: "media_understand",
				args: {
					mode: "describe",
					clipTimeline: true,
					videoUrl,
					...(times ? { times } : {}),
					keepImages: false,
					...(file ? { file } : {}),
				},
				handoff: true,
				claimTimeoutMs: 0,
			});
			const jobId = runningJobId(out);
			if (jobId) throw new VisionTimelineWait(jobId);
			return framesFromUnknown(out);
		},
	};
}



function inlineSocialOptions(
	args: Record<string, unknown>,
): GenerateSocialMetaOptions & { targetPlatforms?: string[] } {
	return {
		transcript: String(args.transcript ?? ""),
		durationSec: Number(args.durationSec) || 0,
		sourceName: typeof args.sourceName === "string" ? args.sourceName : undefined,
		suggestedPlatform:
			typeof args.suggestedPlatform === "string" ? args.suggestedPlatform : undefined,
		clipTitle: typeof args.clipTitle === "string" ? args.clipTitle : undefined,
		aiSettings: args.aiSettings as GenerateSocialMetaOptions["aiSettings"],
		requiredTextRules:
			args.requiredTextRules as GenerateSocialMetaOptions["requiredTextRules"],
		targetPlatforms: Array.isArray(args.targetPlatforms)
			? args.targetPlatforms.map((platform) => String(platform))
			: undefined,
		brandCopy: typeof args.brandCopy === "string" ? args.brandCopy : undefined,
		agentCta: args.agentCta as GenerateSocialMetaOptions["agentCta"],
		claimTone: typeof args.claimTone === "string" ? args.claimTone : undefined,
		visual: typeof args.visual === "string" ? args.visual : undefined,
		aspectRatio: typeof args.aspectRatio === "string" ? args.aspectRatio : undefined,
		grounding: args.grounding as GenerateSocialMetaOptions["grounding"],
	};
}

async function runSocialMeta(
	args: Record<string, unknown>,
	userId: string,
): Promise<Record<string, unknown>> {
	if (args.inline === true) {
		const meta = await generateSocialMeta(inlineSocialOptions(args));
		return { ok: true, socialMeta: meta };
	}
	const prepared = await prepareSocialMetaJob(getServiceSupabase(), userId, args);
	const meta = await generateSocialMeta(prepared.options);
	return saveSocialMetaJob(getServiceSupabase(), userId, prepared, meta as unknown as Record<string, unknown>);
}
