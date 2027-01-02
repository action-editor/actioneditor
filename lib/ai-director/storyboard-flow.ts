/**
 * The storyboard flow: plan → card → patch → build, with code owning every
 * tool call.
 *
 * A slideshow request becomes a written deck (`writeSlideDeck`), proposed
 * through `slide_plan commit:false`, and shown as an editable card. Answers
 * from the card's controls (voice, karaoke, shape, length, Build) are read by
 * regex. A typed change becomes a `Patch` under its schema and is applied with
 * `applyPatch`. Build commits the plan, starts `generate_run`, and queues QC on
 * the render when the background job comes back. The model writes words; it
 * never picks a tool here.
 */

import { browserAiText } from "@/lib/i18n/page-text";
import {
	parseSlideNarration,
	parseSlidePlan,
	slideNeeds,
	slidePlanScenes,
	type SlideNarration,
	type SlidePlanItem,
	type SlidePlanPending,
	withScripts,
} from "../template/components/slide-plan";
import { backgroundJobsFromDetails, renderedVideosFromNote, type DirectorBackgroundJob, type RenderedVideo } from "./background-jobs";
import { gatherEvidence, withoutDraftMeta } from "./evidence";
import { storyboardSeconds, sourceSpansFromSlides } from "./beat-board";
import {
	BRAND_CLIP_DEFAULT_SECONDS,
	type BrandIdea,
	type BrandTopicHit,
	brandClipTopic,
	defaultBrandClipSpec,
	wantsBrandCompoundClip,
} from "./brand-clip-board";
import { type FootageSpan, footageSpansFromOverview } from "./footage-kinds";
import {
	describeRecipeLead,
	parseRecipeDraftMeta,
	planRecipeVideo,
	recipeAsk,
	recipeDraftMeta,
	type SlotLink,
	swapRecipeSlot,
	swapRequestSlot,
	wantsRecipeVideo,
} from "./recipe-plan";
import { HOOK_BODY_PAYOFF_ID, savedRecipesFromSetting } from "./style-recipes";
import type { ClipLink } from "@/lib/clip/links/types";
import type { VisionOverview } from "@/lib/source/vision/details-shape";
import { claimStrengthDirectiveFromAgent, normalizeClaimStrength } from "../pipeline/agent/claim-strength";
import { deckSeconds, ensureCtaSlide, longerTarget, trimDeckToTarget } from "./deck-length";
import { type DirectorClipFile, directorMediaKind } from "./clip-sources";
import type { DirectorAskKind } from "./choice-prompts";
import {
	completeDirectorPrompt,
	directorDeckProfile,
	type DirectorCompleteOpts,
} from "./director-complete";
import { detectIntentHeuristic } from "./intent";
import { invokeDirectorServerTool, runDirectorMcpTool } from "./run-mcp-tool";
import { getEditorHost } from "@/packages/editor-host";
import { kokoroVoiceLang } from "../speech/script-lang";
import {
	DECK_LENGTH_MARKER,
	DECK_LENGTH_QUESTION,
	type DeckProfile,
	type DeckTextSource,
	type DeckTranscript,
	deckDraftNotes,
	deckLengthFromAnswer,
	deckLengthNotes,
	deckTargetSeconds,
	pendingDeckRequest,
	type SlideDeck,
	wantsSlideDeck,
	writeSlideDeck,
} from "./slide-deck";
import {
	aiShotsPending,
	filePending,
	finishShot,
	resetShotMedia,
	setBuildWhenReady,
	shotMediaStates,
	shouldBuildWhenReady,
	takeShotJob,
	clearShot,
	recordNamedAsset,
} from "./storyboard-media";
import { applyPatch, PATCH_SCHEMA, type Patch, type PatchStep, validatePatch } from "./storyboard-schema";
import { startMediaStageInOrder } from "./topic-video-jobs";
import { completeStructuredWith, parseLooseJson, StructuredOutputError } from "./structured";
import type { DirectorAgentTurn, PublishCard, StoryboardCard, StoryboardSettings } from "./turn";
import { lookReply, faceCompareReply, mediaSearchOutputOf } from "./look";
import type { PrescoreTurn } from "../clip/prescore";
import { aiPicturesLead, describeUpgrade, gateDirector, loadDirectorEntitlements } from "./entitlement-gate";
import {
	applyPublishOps,
	describePublishCard,
	openPublishCard,
	platformRatios,
	publishAnswer,
	publishOpsFromModel,
} from "./publish-flow";

const TRANSCRIPT_LIMIT = 5000;

function clipTranscript(text: string): string {
	const trimmed = text.trim();
	return trimmed.length <= TRANSCRIPT_LIMIT ? trimmed : trimmed.slice(-TRANSCRIPT_LIMIT);
}

export interface StoryboardTurnOpts {
	/** The user's message with file, brand, and WORKING IN notes. */
	message: string;
	/** What the user typed. */
	request: string;
	files?: DirectorClipFile[];
	/** Whether the user picked `files` or they were only selected on the pipeline. */
	filesFrom?: "picked" | "pipeline" | "none";
	/** Pages, feed items, documents, or pasted text gathered for this request. */
	texts?: DeckTextSource[];
	pipelineId?: string | null;
	groupId?: string | null;
	transcript?: string;
	slideDraft?: Record<string, unknown> | null;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}

/** The last slideshow request, so "make it 45 seconds" can rewrite the same deck. */
let lastDeckRequest = "";

/** Review items the last build produced, newest first, and the group it built into. */
let lastRendered: { queueItemIds: string[]; groupId: string | null; videos: RenderedVideo[] } = { queueItemIds: [], groupId: null, videos: [] };
/** The publish section currently shown, so typed publish requests act on it. */
let lastPublish: PublishCard | null = null;

/** The chat's card edits (account checkboxes, saved copy) keep the flow's copy current. */
export function rememberPublishCard(card: PublishCard | null): void {
	lastPublish = card;
}

/** The spans of the clip that was just built, recorded on its review item. */
let lastBuildSpans: ReturnType<typeof sourceSpansFromSlides> | null = null;

export { rememberShotJob } from "./storyboard-media";

/** The pipeline's agent settings (generation_settings.agent); null without a pipeline or when the read fails. */
async function pipelineAgentSettings(pipelineId?: string | null): Promise<unknown> {
	if (!pipelineId) return null;
	try {
		const run = await invokeDirectorServerTool("pipeline_get_settings", { pipelineId });
		if (!run.ok || !run.result || typeof run.result !== "object") return null;
		const r = run.result as { generationSettings?: { agent?: unknown }; generation_settings?: { agent?: unknown }; agent?: unknown };
		return r.agent ?? r.generationSettings?.agent ?? r.generation_settings?.agent ?? null;
	} catch {
		return null;
	}
}

/** The pipeline's claim strength line (agent.claimStrength); the standard one without a pipeline. */
async function pipelineClaimTone(pipelineId?: string | null): Promise<string> {
	return claimStrengthDirectiveFromAgent(await pipelineAgentSettings(pipelineId));
}

/** Word-level transcript for a source file, through the server tool. */
export async function loadDirectorTranscript(file: DirectorClipFile): Promise<DeckTranscript | null> {
	const run = await invokeDirectorServerTool("source_get_transcript", {
		provider: file.provider,
		fileId: file.fileId,
		...(file.sourceId ? { sourceId: file.sourceId } : {}),
		format: "words",
	});
	if (!run.ok || !run.result || typeof run.result !== "object") return null;
	const data = run.result as { words?: DeckTranscript["words"]; durationSec?: number };
	return { words: Array.isArray(data.words) ? data.words : [], durationSec: data.durationSec };
}

/**
 * The slide_plan call that builds a draft. The draft keeps the pipeline and
 * group it was planned in, but the user may have switched pipelines since,
 * and compose stores the slideshow templates wherever the commit points: once
 * they landed in the old pipeline's group while generate_run ran on the new
 * pipeline, whose group had no template. The place the Director works in now
 * wins, and a group id never travels to another pipeline.
 */
export function commitSlidePlanArgs(
	draft: Record<string, unknown>,
	extras: Record<string, unknown>,
	place: { pipelineId?: string | null; groupId?: string | null },
): Record<string, unknown> {
	const args: Record<string, unknown> = { ...withoutDraftMeta(draft), ...extras, commit: true };
	if (!place.pipelineId) return args;
	if (args.pipelineId !== place.pipelineId) delete args.groupId;
	args.pipelineId = place.pipelineId;
	if (place.groupId) args.groupId = place.groupId;
	return args;
}

/** slide_plan args for a written deck. The plan is proposed, not built. */
export function deckSlidePlanArgs(
	deck: { title: string; slides: unknown[] },
	pipelineId?: string | null,
	keep: Partial<{ groupId: string | null; narration: string; voiceId: string; karaoke: boolean; ratios: string[] }> &
		Partial<Record<(typeof KEPT_KEYS)[number], string>> = {},
): Record<string, unknown> {
	const extras: Record<string, unknown> = {};
	for (const key of KEPT_KEYS) if (typeof keep[key] === "string") extras[key] = keep[key];
	return {
		name: deck.title,
		slides: deck.slides,
		commit: false,
		narration: keep.narration ?? "explain",
		karaoke: keep.karaoke ?? true,
		...(keep.voiceId ? { voiceId: keep.voiceId } : {}),
		...(keep.ratios ? { ratios: keep.ratios } : {}),
		...(pipelineId ? { pipelineId } : {}),
		...(keep.groupId ? { groupId: keep.groupId } : {}),
		...extras,
	};
}

/** The card the chat renders, read from slide_plan args. Pure. */
export function storyboardCardFromArgs(
	args: Record<string, unknown>,
	extra: Partial<Pick<StoryboardCard, "title" | "targetSeconds" | "profile" | "review">> = {},
): StoryboardCard {
	const slides = draftSlides(args);
	const spoken = parseSlideNarration(args);
	// A voice is on the card from the start, so the build is never held for
	// the voice question; the chip still lets the user change it.
	const narration: SlideNarration =
		spoken.mode !== "off" && !spoken.voiceId ? { ...spoken, voiceId: DEFAULT_DIRECTOR_VOICE } : spoken;
	const unfinished = slides.flatMap((slide, index): SlidePlanPending[] => {
		const needs = slideNeeds(slide);
		if (!needs) return [];
		return [{ index, reason: needs === "number" ? `Slide ${index + 1} needs its number.` : `Slide ${index + 1} is empty: write something on it, or remove it.` }];
	});
	const said = withScripts(slides, narration);
	const built = slidePlanScenes(said, narration);
	const estimated = deckSeconds(said, narration);
	const ratios = Array.isArray(args.ratios)
		? (args.ratios as unknown[]).filter((r): r is string => typeof r === "string")
		: ["9:16", "16:9"];
	return {
		title: extra.title ?? (typeof args.name === "string" ? args.name : "Slideshow"),
		slides,
		narration,
		ratios: ratios.length ? ratios : ["9:16", "16:9"],
		targetSeconds:
			extra.targetSeconds ?? (typeof args.targetSeconds === "number" && args.targetSeconds > 0 ? args.targetSeconds : Math.round(estimated)),
		estimatedSeconds: Math.round(estimated),
		pending: [...unfinished, ...built.pending.filter((p) => !unfinished.some((slide) => slide.index === p.index))],
		...(extra.profile ? { profile: extra.profile } : {}),
		...(extra.review ? { review: extra.review } : {}),
		media: shotMediaStates(),
		settings: storyboardSettingsFromArgs(args),
	};
}

/** The draft's slides, by the numbers the card shows: one that somebody is still filling in is among them. */
function draftSlides(draft: Record<string, unknown>): SlidePlanItem[] {
	return parseSlidePlan(draft.slides, { unfinished: true }).slides;
}

/** What a plan still waits for, in one sentence. */
const waitsFor = (reasons: string[]): string => `${reasons.map((reason) => reason.replace(/\.$/, "")).join("; ")}.`;

/** The deck-wide choices as the card shows them, with the defaults filled in. */
/** The voice a narrated deck starts with until the user picks another. */
export const DEFAULT_DIRECTOR_VOICE = "af_heart";

export function storyboardSettingsFromArgs(args: Record<string, unknown>): StoryboardSettings {
	const str = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : "");
	const transition = str("sceneTransition");
	return {
		captionStyle: str("captionStyle") === "word-highlight" ? "word-highlight" : "karaoke",
		sceneTransition: transition === "cut" || transition === "dipToBlack" ? transition : "crossfade",
		language: str("language") || "en-US",
		visualStyle: str("visualStyle"),
		soundtrackUrl: str("soundtrackUrl"),
		musicBed: str("musicBed") === "none" ? "none" : "auto",
	};
}

function fmt(sec: number): string {
	const total = Math.max(0, Math.round(sec));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The sentence under the card. Deterministic on every tier. */
export function describeStoryboardReply(card: StoryboardCard, opts: { fresh: boolean }): string {
	const clips = card.slides.filter((s) => s.videoFrom === "source").length;
	const pictures = card.slides.filter((s) => s.imageFrom === "ai").length;
	const shots = card.slides.filter((s) => s.videoFrom === "ai").length;
	const parts: string[] = [];
	if (clips) parts.push(`${clips} use${clips === 1 ? "s" : ""} a clip from your videos`);
	if (pictures) parts.push(`${pictures} ${pictures === 1 ? "gets" : "get"} an AI picture`);
	if (shots) parts.push(`${shots} ${shots === 1 ? "is" : "are"} a short AI shot`);
	const media = parts.length ? ` ${parts.join(", ")}.` : "";
	const lead = opts.fresh
		? `Here's a ${card.slides.length}-slide plan for about ${fmt(card.estimatedSeconds)}: "${card.title}".${media}`
		: `Updated: ${card.slides.length} slides, about ${fmt(card.estimatedSeconds)}.${media}`;
	const aiPending = aiShotsPending(card.slides).length;
	const generating = Object.values(card.media ?? {}).filter((m) => m.status === "generating" || m.status === "queued").length;
	const files = filePending(card.slides);
	const waiting = card.pending.filter((p) => slideNeeds(card.slides[p.index]) || files.some((f) => f.index === p.index));
	const pending = waiting.length ? ` Before it can build: ${waitsFor(waiting.slice(0, 3).map((p) => p.reason))}` : "";
	const mediaNote = generating
		? ` ${generating} AI ${generating === 1 ? "shot is" : "shots are"} generating; Build starts when they land.`
		: aiPending
			? ` ${aiPending} AI ${aiPending === 1 ? "shot" : "shots"} will be generated when you press Build.`
			: "";
	const next = nextAsk(card)
		? " Should an AI voice explain each slide, or just read the lines?"
		: ` Change anything on the card, then press ${aiPending && !generating ? "Generate & build" : "Build"}.`;
	return `${lead}${pending}${mediaNote}${next}`;
}

/** The control to show: the voice question until a voice is chosen. */
function nextAsk(card: StoryboardCard): DirectorAskKind | undefined {
	return card.narration.mode !== "off" && !card.narration.voiceId ? "voice" : undefined;
}

const complete = (opts: StoryboardTurnOpts) => (step: DirectorCompleteOpts) =>
	completeDirectorPrompt({ ...step, signal: step.signal ?? opts.signal, onStatus: opts.onStatus });

/**
 * The storyboard's turn, or null when this message is not about a storyboard.
 * A draft in progress takes answers, changes, Build, and background jobs; a
 * new slideshow request starts one.
 */
export async function runStoryboardTurn(opts: StoryboardTurnOpts): Promise<DirectorAgentTurn | null> {
	const transcript = clipTranscript(opts.transcript ?? "");
	const request = opts.request.trim();
	if (/^BACKGROUND JOB/.test(opts.message.trim())) {
		return handleJobNote(opts, opts.slideDraft ?? null, transcript);
	}
	const published = await runPublishTurn(opts, transcript);
	if (published) return published;
	if (opts.slideDraft && Array.isArray(opts.slideDraft.slides)) {
		const recipeFollowUp = await continueRecipeDraft(opts, opts.slideDraft, transcript);
		if (recipeFollowUp) return recipeFollowUp;
		const followUp = await continueStoryboard(opts, opts.slideDraft, transcript);
		if (followUp) return followUp;
	}

	const recipe = await runRecipeTurn(opts, transcript);
	if (recipe) return recipe;

	const waitingDeck = pendingDeckRequest(opts.transcript);
	if (waitingDeck) {
		const said = deckTargetSeconds(request);
		const short = request.split(/\s+/).length <= 6;
		if (said || short) {
			const kept = clipTranscript(
				transcript.split("\n").filter((line) => !line.startsWith(DECK_LENGTH_MARKER)).join("\n"),
			);
			return writeAndPresent(opts, waitingDeck, said ?? deckLengthFromAnswer(request), kept, {});
		}
		return null;
	}
	if (!wantsSlideDeck(request, opts.transcript, { textSources: (opts.texts?.length ?? 0) > 0 })) {
		return null;
	}
	const said = deckTargetSeconds(request);
	if (!said) {
		return {
			reply: DECK_LENGTH_QUESTION,
			transcript: deckLengthNotes(request),
			waiting: true,
			slideDraft: null,
			ask: "length",
		};
	}
	return writeAndPresent(opts, request, said, transcript, {});
}

interface Kept {
	narration?: string;
	voiceId?: string;
	karaoke?: boolean;
	ratios?: string[];
	captionStyle?: string;
	sceneTransition?: string;
	language?: string;
	visualStyle?: string;
	soundtrackUrl?: string;
	musicBed?: string;
}

/** Draft keys a rewrite keeps: the choices the user already made on the card. */
const KEPT_KEYS = ["captionStyle", "sceneTransition", "language", "visualStyle", "soundtrackUrl", "musicBed"] as const;

function keptFrom(draft: Record<string, unknown>): Kept {
	const kept: Kept = {
		...(typeof draft.narration === "string" ? { narration: draft.narration } : {}),
		...(typeof draft.voiceId === "string" ? { voiceId: draft.voiceId } : {}),
		...(typeof draft.karaoke === "boolean" ? { karaoke: draft.karaoke } : {}),
		...(Array.isArray(draft.ratios) ? { ratios: draft.ratios as string[] } : {}),
	};
	for (const key of KEPT_KEYS) if (typeof draft[key] === "string") kept[key] = draft[key] as string;
	return kept;
}

/** Write the deck, propose it, and show the card. */
async function writeAndPresent(
	opts: StoryboardTurnOpts,
	request: string,
	targetSeconds: number,
	transcript: string,
	keep: Kept,
): Promise<DirectorAgentTurn> {
	lastDeckRequest = request;
	resetShotMedia();
	const profile = await directorDeckProfile();
	let deck: SlideDeck;
	try {
		deck = await writeSlideDeck({
			request,
			targetSeconds,
			files: opts.files,
			filesFrom: opts.filesFrom,
			texts: opts.texts,
			complete: complete(opts),
			loadTranscript: loadDirectorTranscript,
			onStatus: opts.onStatus,
			profile,
			signal: opts.signal,
		});
	} catch (err) {
		if (opts.signal?.aborted) throw err;
		const why = err instanceof Error ? err.message : String(err);
		return {
			reply: `${why} You can also list the slides you want and I'll lay them out.`,
			transcript,
			waiting: true,
			slideDraft: null,
		};
	}
	const args = {
		...deckSlidePlanArgs({ title: deck.title, slides: ensureCtaSlide(deck.slides) }, opts.pipelineId, { groupId: opts.groupId, ...keep }),
		targetSeconds: deck.budget.targetSeconds,
	};
	return propose(opts, args, transcript, {
		title: deck.title,
		targetSeconds: deck.budget.targetSeconds,
		profile,
		review: deck.review,
		fresh: true,
		notes: deckDraftNotes(deck.slides),
	});
}

/** Run slide_plan commit:false on the args and return the card turn. */
async function propose(
	opts: StoryboardTurnOpts,
	argsIn: Record<string, unknown>,
	transcript: string,
	extra: { title?: string; targetSeconds?: number; profile?: DeckProfile; review?: "model" | "heuristic"; fresh: boolean; notes?: string; lead?: string },
): Promise<DirectorAgentTurn> {
	let args = argsIn;
	opts.onStatus?.("Laying out the slides…");
	if (extra.targetSeconds && typeof args.targetSeconds !== "number") args = { ...args, targetSeconds: extra.targetSeconds };
	const run = await runDirectorMcpTool("slide_plan", { ...withoutDraftMeta(args), commit: false });
	if (!run.ok) {
		return { reply: run.summary, transcript, waiting: true, slideDraft: args };
	}
	const card = storyboardCardFromArgs(args, extra);
	const described = describeStoryboardReply(card, { fresh: extra.fresh });
	return {
		reply: extra.lead ? `${extra.lead} ${described}` : described,
		transcript: clipTranscript([transcript, extra.notes ?? ""].filter(Boolean).join("\n")),
		waiting: true,
		slideDraft: args,
		storyboard: card,
		ask: nextAsk(card),
	};
}

// ─── Brand clips joined from several moments ────────────────────────────────

/**
 * What is already known about one file that sharpens the board: its saved
 * clip ideas and who talks when. Either read failing leaves that part empty.
 */
async function brandFileKnowledge(file: DirectorClipFile): Promise<{ ideas: BrandIdea[] } & FileVision> {
	const [ideas, vision] = await Promise.all([
		invokeDirectorServerTool("clip_list_ideas", { provider: file.provider, fileId: file.fileId })
			.then((run) => {
				const list = run.ok && run.result && typeof run.result === "object" ? (run.result as { ideas?: unknown }).ideas : null;
				const out: BrandIdea[] = [];
				for (const raw of Array.isArray(list) ? list : []) {
					const r = (raw ?? {}) as Record<string, unknown>;
					const startSec = Number(r.start_sec);
					const endSec = Number(r.end_sec);
					// A joined idea is three stretches; only an ordinary one is a body.
					if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec || Array.isArray(r.spans)) continue;
					const score = Number(r.hook_quality ?? r.score);
					out.push({
						startSec,
						endSec,
						...(Number.isFinite(score) ? { score: score > 1 ? score / 10 : score } : {}),
						...(typeof r.title === "string" ? { title: r.title } : {}),
					});
				}
				return out;
			})
			.catch(() => [] as BrandIdea[]),
		fileVision(file),
	]);
	return { ideas, ...vision };
}

/** What a file's vision index adds to a plan: who talks when, what each stretch shows, and its stored stills. */
interface FileVision {
	turns: PrescoreTurn[];
	footage: FootageSpan[];
	stills: Array<[number, string]>;
}

/** Read from the vision index; all empty for guests, a file with no index, or a failed read. */
async function fileVision(file: DirectorClipFile): Promise<FileVision> {
	const none: FileVision = { turns: [], footage: [], stills: [] };
	if (typeof fetch !== "function" || typeof window === "undefined") return none;
	try {
		const query = new URLSearchParams({ provider: file.provider, fileId: file.fileId, ...(file.sourceId ? { sourceId: file.sourceId } : {}) });
		const res = await fetch(`/api/source-vision/details?${query}`, { credentials: "include" });
		if (!res.ok) return none;
		const body = (await res.json()) as { overview?: VisionOverview | null };
		const overview = body.overview;
		if (!overview) return none;
		const turns: PrescoreTurn[] = [];
		for (const row of Array.isArray(overview.turns) ? overview.turns : []) {
			if (!Array.isArray(row)) continue;
			const [voice, start, end] = row.map(Number);
			if (Number.isFinite(voice) && Number.isFinite(start) && end > start) turns.push({ voice, start, end });
		}
		const stills = (Array.isArray(overview.stillUrls) ? overview.stillUrls : []).filter(
			(row): row is [number, string] => Array.isArray(row) && Number.isFinite(row[0]) && typeof row[1] === "string" && !!row[1],
		);
		return { turns, footage: footageSpansFromOverview(overview), stills };
	} catch {
		return none;
	}
}

/**
 * The saved links between moments of the picked files (lib/clip/links), so a
 * slot that follows another plays the moment a build linked to it. None for
 * guests or when the read fails.
 */
async function sourceLinks(files: DirectorClipFile[], opts: StoryboardTurnOpts): Promise<SlotLink[]> {
	if (typeof fetch !== "function" || typeof window === "undefined" || files.length === 0) return [];
	const indexOf = (provider: string, fileId: string) => files.findIndex((f) => f.provider === provider && f.fileId === fileId);
	const out: SlotLink[] = [];
	const seen = new Set<string>();
	await Promise.all(
		files.slice(0, 6).map(async (file) => {
			try {
				const query = new URLSearchParams({
					provider: file.provider,
					fileId: file.fileId,
					scope: opts.pipelineId ? "pipeline" : "account",
					...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}),
				});
				const res = await fetch(`/api/clip-links/file?${query}`, { credentials: "include" });
				if (!res.ok) return;
				const body = (await res.json()) as { links?: ClipLink[] };
				for (const l of Array.isArray(body.links) ? body.links : []) {
					const a = indexOf(l.a.provider, l.a.fileId);
					const b = indexOf(l.b.provider, l.b.fileId);
					if (a < 0 || b < 0) continue;
					const key = `${a}:${l.a.t0}:${b}:${l.b.t0}:${l.kind}`;
					if (seen.has(key)) continue;
					seen.add(key);
					out.push({
						a: { source: a, fromSec: l.a.t0, toSec: l.a.t1 },
						b: { source: b, fromSec: l.b.t0, toSec: l.b.t1 },
						kind: l.kind,
						strength: l.strength,
					});
				}
			} catch {
				// A plan without links still stands.
			}
		}),
	);
	return out;
}

/** Moment-search hits for the topic the request named, over the picked files. */
async function brandTopicHits(topic: string, files: DirectorClipFile[]): Promise<BrandTopicHit[]> {
	if (!topic) return [];
	try {
		const run = await invokeDirectorServerTool("media_search", { q: topic, fileIds: [...new Set(files.map((f) => f.fileId))] });
		if (!run.ok) return [];
		const moments = mediaSearchOutputOf(run.result).moments.filter((m) => !m.standing);
		const top = Math.max(0, ...moments.map((m) => m.score));
		if (top <= 0) return [];
		const out: BrandTopicHit[] = [];
		for (const m of moments) {
			const source = files.findIndex((f) => f.fileId === m.fileId && f.provider === m.provider);
			if (source >= 0) out.push({ source, t0: m.t0, t1: m.t1, score: m.score / top });
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * "Make a hook-body-payoff clip from this": the built-in three-beat spec over
 * the picked video's transcript (brand-clip-board.ts), shown as a storyboard.
 * The file's saved clip ideas, its voice turns and moment-search hits for a
 * topic the message names go on the board with the transcript's own lines.
 * Null when the message asks for something else or a draft is open.
 */
// ─── Videos in a style ───────────────────────────────────────────────────────

const MAKE_VIDEO = /\b(make|create|build|cut|give me|turn)\b[^.?!]{0,60}\b(video|clip|reel|short)s?\b/i;

function draftClock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * A video in a style (style-recipes.ts): one the request names, the one set
 * on the pipeline, or one the model chooses or writes for the request. Each
 * slot is a moment of the sources, a text slide or a generated shot; clip
 * slots keep alternates for "swap the hook".
 */
export async function runRecipeTurn(
	opts: StoryboardTurnOpts,
	transcript: string,
): Promise<DirectorAgentTurn | null> {
	const text = opts.request.trim();
	if (opts.slideDraft && Array.isArray(opts.slideDraft.slides)) return null;
	const builtIn = wantsRecipeVideo(text);
	// "A hook-body-payoff clip" is a style like the others: the pipeline's when one is set, the three-beat one when not.
	const joined = wantsBrandCompoundClip(text);
	if (!builtIn && !joined && !(opts.pipelineId && MAKE_VIDEO.test(text))) return null;
	const agent = await pipelineAgentSettings(opts.pipelineId);
	const settings = agent && typeof agent === "object" ? (agent as Record<string, unknown>) : {};
	const saved = savedRecipesFromSetting(settings.savedStyles);
	const pipelineStyle = typeof settings.style === "string" ? settings.style.trim().toLowerCase() : "";
	const styleSet = !!pipelineStyle && pipelineStyle !== "auto" && pipelineStyle !== HOOK_BODY_PAYOFF_ID;
	const ask = recipeAsk(text, saved);
	if (!ask && !joined) return null;
	// The style: the one the request names (read by the planner), else the pipeline's, else the model's choice.
	const recipeId = ask === "choose" ? null : !ask && !styleSet ? HOOK_BODY_PAYOFF_ID : pipelineStyle;

	const videos = (opts.files ?? []).filter((f) => directorMediaKind(f) === "video");
	if (videos.length === 0 && !ask) {
		return {
			reply: "Pick the video to cut from under Sources and I'll join a hook, a body and a payoff from it.",
			transcript,
			waiting: true,
			slideDraft: null,
			ask: "file",
		};
	}
	if (videos.length === 0) {
		// No footage: a style asked for outright is made of text slides and generated shots.
		// A sales video from pages or documents is the slideshow flow's, which reads them.
		if (!ask || ask === "sales" || (opts.texts?.length ?? 0) > 0) return null;
	}
	const targetSeconds = deckTargetSeconds(text) ?? BRAND_CLIP_DEFAULT_SECONDS;
	const sources =
		videos.length === 0
			? []
			: (await gatherEvidence(videos, defaultBrandClipSpec(targetSeconds), loadDirectorTranscript, opts.onStatus)).filter(
					(s) => s.words.length > 0,
				);
	if (videos.length > 0 && sources.length === 0) {
		return {
			reply: `${videos.length === 1 ? `${videos[0].name} has` : "These files have"} no transcript yet. Transcribe ${videos.length === 1 ? "it" : "them"} and ask again.`,
			transcript,
			waiting: true,
			slideDraft: null,
		};
	}
	const topic = brandClipTopic(text);
	const [known, topicHits, links] = await Promise.all([
		Promise.all(sources.map((s) => brandFileKnowledge(s.file))),
		brandTopicHits(topic, sources.map((s) => s.file)),
		sourceLinks(sources.map((s) => s.file), opts),
	]);
	let plan: Awaited<ReturnType<typeof planRecipeVideo>>;
	try {
		plan = await planRecipeVideo({
			sources,
			request: text,
			recipeId,
			saved,
			generated: true,
			links,
			footage: known.map((k) => k.footage),
			stills: known.map((k) => k.stills),
			targetSeconds,
			ideas: known.flatMap((k, source) => k.ideas.map((idea) => ({ ...idea, source }))),
			speakerTurns: known.map((k) => k.turns),
			topicHits,
			topic,
			claimTone: claimStrengthDirectiveFromAgent(agent),
			claimStrength: normalizeClaimStrength(settings.claimStrength),
			complete: complete(opts),
			onStatus: opts.onStatus,
			signal: opts.signal,
		});
	} catch (err) {
		if (opts.signal?.aborted) throw err;
		return { reply: err instanceof Error ? err.message : String(err), transcript, waiting: true, slideDraft: null };
	}
	const name = sources[0]?.file.name.replace(/\.[a-z0-9]{2,5}$/i, "") ?? "";
	const threeBeat = plan.recipe.id === HOOK_BODY_PAYOFF_ID;
	const title = threeBeat && name ? `${name} highlight` : name ? `${name}: ${plan.recipe.name}` : plan.recipe.name;
	const args: Record<string, unknown> = {
		name: title,
		slides: plan.slides,
		commit: false,
		narration: "off",
		karaoke: true,
		ratios: ["9:16"],
		...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}),
		...(opts.groupId ? { groupId: opts.groupId } : {}),
		recipe: recipeDraftMeta(plan, sources),
		...(threeBeat ? { brandClip: true } : {}),
	};
	return propose(opts, args, transcript, {
		title,
		targetSeconds: Math.round(storyboardSeconds(plan.slides)) || targetSeconds,
		review: plan.review,
		fresh: true,
		lead: describeRecipeLead(plan),
	});
}

/** On a style draft: "swap the hook" plays that slot's next alternate; "save this style" keeps an invented format. */
async function continueRecipeDraft(
	opts: StoryboardTurnOpts,
	draft: Record<string, unknown>,
	transcript: string,
): Promise<DirectorAgentTurn | null> {
	const meta = parseRecipeDraftMeta(draft.recipe);
	if (!meta || !Array.isArray(draft.slides)) return null;
	const text = opts.request.trim();

	if (/\b(save|keep)\b[^.?!]{0,24}\b(style|format)\b/i.test(text)) {
		const stay = { transcript, waiting: true as const, slideDraft: draft };
		if (!meta.invented) {
			return { ...stay, reply: `"${meta.name}" is a built-in style, so it is already there: choose it under Video style on the pipeline.` };
		}
		if (!opts.pipelineId) return { ...stay, reply: "Open a pipeline first; a style is saved on one." };
		const agent = await pipelineAgentSettings(opts.pipelineId);
		const had = savedRecipesFromSetting(agent && typeof agent === "object" ? (agent as Record<string, unknown>).savedStyles : null);
		if (had.some((r) => r.name.toLowerCase() === meta.name.toLowerCase())) {
			return { ...stay, reply: `"${meta.name}" is already saved on this pipeline.` };
		}
		const run = await runDirectorMcpTool("pipeline_update_setting", {
			pipelineId: opts.pipelineId,
			path: "agent.savedStyles",
			value: [...had, meta.invented].map((r) => JSON.stringify(r)),
		});
		return {
			...stay,
			reply: run.ok
				? `Saved "${meta.name}" on this pipeline. Ask for it by name, or choose it under Video style.`
				: `I couldn't save the style: ${run.summary}`,
		};
	}

	const slot = swapRequestSlot(text, meta);
	if (slot < 0) return null;
	const role = meta.slots[slot].role;
	const swapped = swapRecipeSlot(draft.slides as SlidePlanItem[], meta, slot);
	if (!swapped) {
		return { reply: `There is no other moment for the ${role} in these sources.`, transcript, waiting: true, slideDraft: draft };
	}
	const where = `${draftClock(swapped.now.fromSec)} of ${swapped.now.name ?? "the video"}`;
	return propose(opts, { ...draft, slides: swapped.slides, recipe: swapped.meta }, transcript, {
		fresh: false,
		lead: `The ${role} now plays ${where}${swapped.now.text ? `: "${swapped.now.text.slice(0, 80)}"` : ""}. Press Build to render this version; a video already built from this plan stays in review beside it.`,
	});
}

// ─── Answers and changes to a draft ─────────────────────────────────────────

const VOICE_ID = /\b((?:af|am|bf|bm|ef|em|ff|hf|hm|if|im|jf|jm|pf|pm|zf|zm)_[a-z]+|clone:[\w-]+)\b/i;

function voiceAnswer(text: string): SlideNarration["mode"] | null {
	const t = text.toLowerCase();
	if (/^no voice\b|\bno (voice|narration)\b|\bwithout (a )?voice\b|\bsilent\b/.test(t)) return "off";
	if (/\bread the slides\b|\bjust read\b|\bread (the|them|it) (out|aloud)\b/.test(t)) return "read";
	if (/\bexplain more\b|\bexplain (each|the) slide/.test(t) || /^explain\b/.test(t)) return "explain";
	return null;
}

function karaokeAnswer(text: string): boolean | null {
	const t = text.toLowerCase();
	if (/\bhighlight each spoken word\b|\bkaraoke\b(?! off)|\bword highlighting on\b/.test(t)) return true;
	if (/\bno word highlighting\b|\bno karaoke\b|\bkaraoke off\b/.test(t)) return false;
	return null;
}

function ratioAnswer(text: string): string[] | null {
	const t = text.toLowerCase();
	if (/\bboth\b.*9:16.*16:9|\b9:16 and 16:9\b/.test(t)) return ["9:16", "16:9"];
	const found = [...t.matchAll(/\b(9:16|16:9|1:1|4:5)\b/g)].map((m) => m[1]);
	if (found.length) return [...new Set(found)];
	// "make it for TikTok and YouTube" → the platforms' shapes.
	const platforms = platformRatios(t);
	if (platforms.length && /\b(for|on)\b/.test(t) && /\b(shape|ratio|format|make it|size|version|post|publish)\b/.test(t)) return platforms;
	if (/\b(vertical|portrait|tiktok|reels|shorts)\b/.test(t) && /\b(shape|ratio|format|make it|only)\b/.test(t)) return ["9:16"];
	if (/\b(widescreen|landscape|youtube)\b/.test(t) && /\b(shape|ratio|format|make it|only)\b/.test(t)) return ["16:9"];
	if (/\bsquare\b/.test(t) && /\b(shape|ratio|format|make it|only)\b/.test(t)) return ["1:1"];
	return null;
}

/**
 * After a video rendered: typed publish requests fill the publish form, and
 * "also make it 16:9" adds a size to the built group. Null when neither.
 */
async function runPublishTurn(opts: StoryboardTurnOpts, transcript: string): Promise<DirectorAgentTurn | null> {
	const text = opts.request.trim();
	if (!text) return null;
	// Another size of what was just built.
	if (lastRendered.groupId && opts.pipelineId && /\b(also|too|as well|another|a)\b.*\b(version|size|shape|one)\b|\balso make\b/i.test(text)) {
		const ratios = ratioAnswer(text);
		if (ratios?.length) {
			opts.onStatus?.(`Making the ${ratios.join(" and ")} version…`);
			const runs = await Promise.all(
				ratios.map((ratio) => runDirectorMcpTool("pipeline_adapt_ratio", { pipelineId: opts.pipelineId, groupId: lastRendered.groupId, ratio })),
			);
			const failed = runs.filter((r) => !r.ok);
			return {
				reply: failed.length
					? `I couldn't make the ${ratios.join(" and ")} version: ${failed.map((f) => f.summary).join("; ")}`
					: `Added the ${ratios.join(" and ")} ${ratios.length === 1 ? "version" : "versions"} to the same group. Say "render it" to build ${ratios.length === 1 ? "it" : "them"} too.`,
				transcript: clipTranscript([transcript, ...runs.map((r) => r.detail)].join("\n")),
				waiting: false,
				slideDraft: opts.slideDraft ?? null,
			};
		}
	}
	// Publishing the rendered video.
	const regex = publishAnswer(text);
	const mentions = /\b(post|publish|schedule|approve|reject|caption|hashtags?)\b/i.test(text);
	if (!regex && !mentions) return null;
	let card = lastPublish;
	if (!card) {
		const queueItemId = lastRendered.queueItemIds[0] ?? null;
		const latest = queueItemId ? null : await latestReviewItem(opts.pipelineId);
		const id = queueItemId ?? latest?.id;
		if (!id) return null;
		const videos = videosForItem(id, latest?.videoUrl);
		card = await openPublishCard(id, { pipelineId: opts.pipelineId, qcPassed: true, videos, onStatus: opts.onStatus });
	}
	const ops = regex ?? (await publishOpsFromModel(text, complete(opts)));
	if (!ops) {
		lastPublish = card;
		return { reply: describePublishCard(card), transcript, waiting: false, slideDraft: opts.slideDraft ?? null, publish: card, ...(card.videos?.length ? { videos: card.videos } : {}) };
	}
	const next = await applyPublishOps(card, ops, { onStatus: opts.onStatus });
	lastPublish = next.status === "posted" || next.status === "rejected" ? null : next;
	return {
		reply: next.notes.length ? next.notes.join(" ") : describePublishCard(next),
		transcript,
		waiting: false,
		slideDraft: opts.slideDraft ?? null,
		publish: next,
	};
}

/**
 * The Publish section for the newest video that waits for the person's yes, or null when none does. A model in the
 * browser that chose to schedule one wrote an id and a date nobody had named (Qwen3 4B, 2026-12-30).
 */
export async function publishCardTurn(opts: Pick<StoryboardTurnOpts, "pipelineId" | "onStatus" | "slideDraft">, transcript: string): Promise<DirectorAgentTurn | null> {
	const latest = await latestReviewItem(opts.pipelineId);
	if (!latest) return null;
	const videos = videosForItem(latest.id, latest.videoUrl);
	lastPublish = await openPublishCard(latest.id, { pipelineId: opts.pipelineId, qcPassed: true, videos, onStatus: opts.onStatus });
	return { reply: describePublishCard(lastPublish), transcript, waiting: false, slideDraft: opts.slideDraft ?? null, publish: lastPublish, ...(lastPublish.videos?.length ? { videos: lastPublish.videos } : {}) };
}

/** The rendered files for one review item: the ones this chat built, else the item's own file. */
function videosForItem(queueItemId: string, fallbackUrl?: string | null): RenderedVideo[] {
	const own = lastRendered.videos.filter((v) => v.queueItemId === queueItemId);
	if (own.length) return own;
	if (lastRendered.videos.length && lastRendered.queueItemIds.includes(queueItemId)) return lastRendered.videos;
	return fallbackUrl ? [{ url: fallbackUrl, queueItemId }] : [];
}

/** The newest item waiting in review on this pipeline, or null. */
async function latestReviewItem(pipelineId?: string | null): Promise<{ id: string; videoUrl: string | null } | null> {
	const run = await invokeDirectorServerTool("queue_list", { status: "reviewing,approved", limit: 1, ...(pipelineId ? { pipelineId } : {}) });
	const items =
		run.ok && run.result && typeof run.result === "object"
			? (run.result as { items?: Array<{ id?: unknown; trimmed_video_url?: unknown; source_video_url?: unknown }> }).items
			: null;
	const item = items?.[0];
	if (!item || typeof item.id !== "string") return null;
	const url = [item.trimmed_video_url, item.source_video_url].find((u) => typeof u === "string" && /^https?:\/\//.test(u));
	return { id: item.id, videoUrl: typeof url === "string" ? url : null };
}

function buildRequested(text: string): boolean {
	return /^(build( it)?|go ahead|yes,? build( it)?|make it|render( it)?|looks good|do it|that works|approve the plan|build the video|go)\W*$/i.test(
		text.trim(),
	);
}

const VOICE_CLONE_MARKER = "VOICE CLONE WAITING";

const LANGUAGE_NAME: Record<string, string> = {
	"en-US": "English",
	"en-GB": "British English",
	es: "Spanish",
	fr: "French",
	it: "Italian",
	pt: "Portuguese",
	hi: "Hindi",
	ja: "Japanese",
	zh: "Chinese",
};

const LANGUAGE_WORDS: Record<string, string> = {
	english: "en-US",
	american: "en-US",
	british: "en-GB",
	spanish: "es",
	french: "fr",
	italian: "it",
	portuguese: "pt",
	brazilian: "pt",
	hindi: "hi",
	japanese: "ja",
	chinese: "zh",
	mandarin: "zh",
};

function languageAnswer(text: string): string | null {
	const m = /\b(?:in|into|to|speak|narrat\w+ in)\s+(english|american english|british english|spanish|french|italian|portuguese|brazilian portuguese|hindi|japanese|chinese|mandarin)\b/i.exec(text);
	if (!m) return null;
	const word = m[1].toLowerCase().split(" ")[0];
	return LANGUAGE_WORDS[word] ?? null;
}

function transitionAnswer(text: string): "cut" | "crossfade" | "dipToBlack" | null {
	const t = text.toLowerCase();
	if (/\b(cross-?fade|dissolve)s?\b/.test(t)) return "crossfade";
	if (/\b(dip|fade) to black\b/.test(t)) return "dipToBlack";
	if (/\b(hard cuts?|no transitions?|just cuts?|straight cuts?)\b/.test(t)) return "cut";
	return null;
}

function captionsAnswer(text: string): "none" | "word-highlight" | "karaoke" | null {
	const t = text.toLowerCase();
	if (/\bno (captions?|subtitles?)\b/.test(t)) return "none";
	if (/\b(bold|kinetic|impact|word[- ]by[- ]word|punchy) (captions?|subtitles?)\b/.test(t)) return "word-highlight";
	if (/\b(karaoke|minimal|plain) (captions?|subtitles?)\b/.test(t)) return "karaoke";
	return null;
}

function lookAnswer(text: string): string | null {
	const m = /\b(?:in|with) an? ([a-z][a-z\s-]{2,40}?) (?:style|look|aesthetic)\b/i.exec(text);
	if (!m) return null;
	const look = m[1].trim();
	return /\b(slide|clip|video|voice)\b/i.test(look) ? null : look;
}

function musicAnswer(text: string): "none" | "ask" | string | null {
	const t = text.toLowerCase();
	if (/\bno (music|soundtrack|background music)\b/.test(t)) return "none";
	const url = /https?:\/\/\S+\.(?:mp3|wav|m4a|ogg|aac)(?:\?\S*)?/i.exec(text)?.[0];
	if (url) return url;
	if (/\b(add|with|put|under|some) (background )?(music|soundtrack|a track)\b/.test(t)) return "ask";
	return null;
}

/** The first voice that speaks a language, from the voice list. */
async function voiceForLanguage(language: string): Promise<string | null> {
	if (!getEditorHost().director.accountTools) {
		// A guest's voices are Kokoro's, which this tab already knows.
		const { KOKORO_VOICES } = await import("@/packages/actioneditor-editor/editor/inspector/tts-constants");
		const code = language.split("-")[0].toLowerCase();
		return KOKORO_VOICES.find((v) => kokoroVoiceLang(v.id) === code)?.id ?? null;
	}
	const run = await invokeDirectorServerTool("ai_list_voices", { language });
	const voices = run.ok && run.result && typeof run.result === "object" ? (run.result as { voices?: Array<{ id?: string }> }).voices : null;
	const first = Array.isArray(voices) ? voices.find((v) => typeof v?.id === "string" && !v.id.startsWith("clone:")) : null;
	return first?.id ?? null;
}

/** Translate a deck's words into the chosen language, one call per text block. */
async function translateSlides(slides: SlidePlanItem[], language: string, onStatus?: (text: string) => void): Promise<SlidePlanItem[]> {
	const target = language.split("-")[0];
	if (target === "en") return slides;
	const out: SlidePlanItem[] = [];
	for (const [i, slide] of slides.entries()) {
		onStatus?.(browserAiText("translate.slideProgress", { n: i + 1, total: slides.length }));
		const block = [slide.title, ...slide.lines].join("\n");
		const [words, spoken] = await Promise.all([
			block.trim() ? translateText(block, target) : Promise.resolve(block),
			slide.spoken?.trim() ? translateText(slide.spoken, target) : Promise.resolve(slide.spoken),
		]);
		const parts = words.split("\n");
		out.push({
			...slide,
			title: (parts[0] ?? slide.title).slice(0, 80),
			lines: parts.slice(1).filter(Boolean).slice(0, 4),
			...(spoken !== undefined ? { spoken, spokenSec: undefined } : {}),
		});
	}
	return out;
}

async function translateText(text: string, target: string): Promise<string> {
	if (!getEditorHost().director.accountTools) {
		// In this tab, with the language read off the text itself.
		try {
			const { translateText: translateHere } = await import("@/lib/translate/text");
			const out = await translateHere({ text, target });
			return out.text || text;
		} catch {
			return text;
		}
	}
	const run = await invokeDirectorServerTool("translate", { text, target });
	const result = run.ok && run.result && typeof run.result === "object" ? (run.result as { text?: unknown }).text : null;
	return typeof result === "string" && result.trim() ? result : text;
}

function lengthAnswer(text: string): number | null {
	const said = deckTargetSeconds(text);
	if (!said) return null;
	return /\b(make it|change|instead|seconds?|minutes?|long|shorter|longer)\b/i.test(text) ? said : null;
}

async function continueStoryboard(
	opts: StoryboardTurnOpts,
	draft: Record<string, unknown>,
	transcript: string,
): Promise<DirectorAgentTurn | null> {
	const text = opts.request.trim();
	const slides = draftSlides(draft);
	if (slides.length === 0) return null;

	const voice = voiceAnswer(text);
	if (voice) {
		const voiceId = voice === "off" ? undefined : (VOICE_ID.exec(text)?.[1] ?? (draft.voiceId as string | undefined) ?? DEFAULT_DIRECTOR_VOICE);
		const args: Record<string, unknown> = {
			...draft,
			narration: voice,
			karaoke: voice !== "off" && draft.karaoke !== false,
		};
		if (voiceId) args.voiceId = voiceId;
		else delete args.voiceId;
		const lead = voice === "off" ? "No voice, then." : voice === "read" ? "The voice will read each slide's lines." : "The voice will explain each slide beyond its lines.";
		return propose(opts, args, transcript, { fresh: false, lead });
	}
	const karaoke = karaokeAnswer(text);
	if (karaoke !== null) {
		return propose(opts, { ...draft, karaoke }, transcript, {
			fresh: false,
			lead: karaoke ? "Each spoken word will be highlighted." : "No word highlighting.",
		});
	}
	const ratios = ratioAnswer(text);
	if (ratios) {
		return propose(opts, { ...draft, ratios }, transcript, { fresh: false, lead: `Shape: ${ratios.join(" and ")}.` });
	}
	if (/\b(make|turn|switch)\b.*\b(them|those|the shots?|it)\b.*\b(pictures?|images?|stills?)\b/i.test(text)) {
		const slides = draftSlides(draft).map((s) =>
			s.videoFrom === "ai" && !s.videoUrl
				? { ...s, videoFrom: undefined, videoPrompt: undefined, imageFrom: "ai" as const, imagePrompt: s.imagePrompt ?? s.videoPrompt }
				: s,
		);
		// A plan with AI generation renders these on a cloud GPU; say so instead of
		// promising the local model it never uses.
		const lead = aiPicturesLead(await loadDirectorEntitlements().catch(() => null));
		return propose(opts, { ...draft, slides }, transcript, { fresh: false, lead });
	}
	const transition = transitionAnswer(text);
	if (transition) {
		return propose(opts, { ...draft, sceneTransition: transition }, transcript, {
			fresh: false,
			lead: transition === "cut" ? "Hard cuts between slides." : transition === "crossfade" ? "Slides crossfade into each other." : "Slides dip to black between each other.",
		});
	}
	const captions = captionsAnswer(text);
	if (captions) {
		const args = { ...draft, karaoke: captions !== "none", ...(captions === "none" ? {} : { captionStyle: captions }) };
		return propose(opts, args, transcript, {
			fresh: false,
			lead: captions === "none" ? "No captions." : captions === "word-highlight" ? "Bold word-by-word captions." : "Karaoke captions.",
		});
	}
	const look = lookAnswer(text);
	if (look) {
		return propose(opts, { ...draft, visualStyle: look }, transcript, { fresh: false, lead: `Every AI picture gets the ${look} look.` });
	}
	const music = musicAnswer(text);
	if (music) {
		if (music === "none") {
			const { soundtrackUrl: _dropped, ...rest } = draft;
			return propose(opts, { ...rest, musicBed: "none" }, transcript, { fresh: false, lead: "No music." });
		}
		if (music === "ask") {
			return {
				reply: "Paste a link to an mp3 or wav and I'll put it under the whole video. The music catalog is in the editor after Build (Add sound).",
				transcript,
				waiting: true,
				slideDraft: draft,
				storyboard: storyboardCardFromArgs(draft),
			};
		}
		return propose(opts, { ...draft, soundtrackUrl: music, musicBed: "auto" }, transcript, { fresh: false, lead: "Music bed added under the video." });
	}
	const language = languageAnswer(text);
	if (language) {
		const voiceId = await voiceForLanguage(language);
		const args = { ...draft, language, ...(voiceId ? { voiceId } : {}), ...(draft.narration === "off" ? { narration: "explain" } : {}) };
		return propose(opts, args, transcript, {
			fresh: false,
			lead: `The video will be in ${LANGUAGE_NAME[language] ?? language}${voiceId ? ` with the ${voiceId.replace(/^[a-z]{2}_/, "")} voice` : ""}; the words are translated when it builds.`,
		});
	}
	if (/\bclone my voice\b/i.test(text)) {
		return {
			reply: "Pick a recording of your voice: about 10 seconds of clean, continuous speech. I'll clone it in your browser and use it for the narration.",
			transcript: clipTranscript([transcript, VOICE_CLONE_MARKER].filter(Boolean).join("\n")),
			waiting: true,
			slideDraft: draft,
			storyboard: storyboardCardFromArgs(draft),
			ask: "file",
		};
	}
	if (transcript.includes(VOICE_CLONE_MARKER) && /^use\s+/i.test(text) && opts.files?.length) {
		const file = opts.files[opts.files.length - 1];
		const kept = transcript.split("\n").filter((line) => line !== VOICE_CLONE_MARKER).join("\n");
		if (!file.url) {
			return { reply: `${file.name} has no direct link I can read. Upload it to My Files and pick it again.`, transcript, waiting: true, slideDraft: draft, ask: "file" };
		}
		opts.onStatus?.("Cloning your voice…");
		const run = await runDirectorMcpTool("ai_create_cloned_voice", { name: "My voice", sampleUrls: [file.url] });
		const voiceId = /"voiceId"\s*:\s*"(clone:[^"]+)"/.exec(run.detail)?.[1];
		if (!run.ok || !voiceId) {
			return { reply: `The clone did not finish: ${run.summary}`, transcript: kept, waiting: true, slideDraft: draft, storyboard: storyboardCardFromArgs(draft) };
		}
		const args = { ...draft, voiceId, ...(draft.narration === "off" ? { narration: "explain" } : {}) };
		return propose(opts, args, kept, { fresh: false, lead: "Your cloned voice narrates the video." });
	}
	if (buildRequested(text)) return buildStoryboard(opts, draft, transcript);
	const regen = /\b(?:regenerate|redo|re-?make|try again on|new)\b[^\d]{0,20}(?:slide|shot|picture|image)\s*(\d{1,2})/i.exec(text);
	if (regen) {
		const index = Number(regen[1]) - 1;
		const target = slides[index];
		if (!target) return null;
		if (target.imageFrom === "ai") target.mediaUrl = undefined;
		if (target.videoFrom === "ai") target.videoUrl = undefined;
		clearShot(index);
		const stage = await startMediaStageInOrder({
			slides,
			ratios: Array.isArray(draft.ratios) ? (draft.ratios as string[]) : ["9:16", "16:9"],
			pipelineId: opts.pipelineId,
			visualStyle: typeof draft.visualStyle === "string" ? draft.visualStyle : undefined,
			indexes: [index],
			onStatus: opts.onStatus,
		});
		const turn = await propose(opts, { ...draft, slides }, transcript, {
			fresh: false,
			lead: stage.started ? `Generating slide ${index + 1} again.` : `I couldn't restart slide ${index + 1}: ${stage.skipped[0]?.reason ?? "no AI media on that slide"}`,
		});
		return stage.backgroundJobs.length ? { ...turn, backgroundJobs: stage.backgroundJobs } : turn;
	}
	// The card's button names the slide it was pressed on.
	const useFile = /^use\s+(.+?)(?:\s+for slide (\d+))?$/i.exec(text);
	if (useFile && opts.files?.length) {
		const name = useFile[1].replace(/\s+as the .*$/i, "").trim().toLowerCase();
		const file = opts.files.find((f) => f.name.toLowerCase() === name) ?? opts.files[opts.files.length - 1];
		const isVideo = directorMediaKind(file) === "video";
		const open = filePending(slides).filter((p) => p.kind === (isVideo ? "video" : "image"));
		const slot = open.find((p) => p.index === Number(useFile[2]) - 1) ?? open[0];
		if (slot) {
			if (!file.url) {
				return {
					reply: `${file.name} has no direct link I can place yet. Upload it to My Files, or pick another file.`,
					transcript,
					waiting: true,
					slideDraft: draft,
					storyboard: storyboardCardFromArgs(draft),
					ask: "file",
				};
			}
			const target = slides[slot.index];
			if (isVideo) {
				target.videoFrom = "source";
				target.videoUrl = file.url;
				if (target.format === "clip" && target.fromSec == null) {
					target.fromSec = 0;
					target.toSec = 5;
				}
				target.sourceRef = { provider: file.provider, fileId: file.fileId, name: file.name };
			} else {
				target.imageFrom = "source";
				target.mediaUrl = file.url;
			}
			clearShot(slot.index);
			return propose(opts, { ...draft, slides }, transcript, {
				fresh: false,
				lead: `Slide ${slot.index + 1} uses ${file.name}.`,
			});
		}
	}
	const seconds = lengthAnswer(text);
	if (seconds && lastDeckRequest) {
		return writeAndPresent(opts, lastDeckRequest, seconds, transcript, keptFrom(draft));
	}

	const intent = detectIntentHeuristic(text, { hasFiles: (opts.files?.length ?? 0) > 0 });
	if (intent && ["clip", "publish", "question", "help"].includes(intent.intent)) {
		return null;
	}

	opts.onStatus?.("Reading your change…");
	let patch: Patch;
	try {
		patch = await completeStructuredWith(complete(opts), {
			prompt: buildPatchPrompt(slides, text),
			systemPrompt: PATCH_SYSTEM,
			maxTokens: 500,
			temperature: 0.2,
			schema: PATCH_SCHEMA,
			validate: validatePatch,
		});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		return {
			reply: "I couldn't turn that into a change to the plan. Edit the card directly, or say which slide to change and how.",
			transcript,
			waiting: true,
			slideDraft: draft,
			storyboard: storyboardCardFromArgs(draft),
		};
	}
	const applied = applyPatch(slides, patch);
	if (applied.targetSeconds && lastDeckRequest) {
		return writeAndPresent(opts, lastDeckRequest, applied.targetSeconds, transcript, keptFrom(draft));
	}
	const lead = [summarizePatch(applied.done), ...applied.skipped.map((s) => `Skipped ${s}.`)].filter(Boolean).join(" ");
	const args: Record<string, unknown> = { ...draft, slides: applied.slides };
	// With a slide more the plan is longer, as from the card's own button (`withNewSlide`).
	if (applied.slides.length > slides.length && typeof draft.targetSeconds === "number") {
		const before = storyboardCardFromArgs(draft);
		args.targetSeconds = longerTarget(before, storyboardCardFromArgs(args).estimatedSeconds - before.estimatedSeconds);
	}
	return propose(opts, args, transcript, { fresh: false, lead });
}

const PATCH_SYSTEM =
	"You edit a slideshow plan from the user's words. Reply with JSON only: a list of small, typed changes. Change only what they asked.";

export function buildPatchPrompt(slides: SlidePlanItem[], request: string): string {
	const plan = slides
		.map((s, i) => {
			const media = s.videoFrom === "source" ? " [clip]" : s.videoFrom === "ai" ? " [AI shot]" : s.imageFrom ? " [picture]" : "";
			return `${i + 1}. ${s.format}${media} "${s.title}" — ${s.lines.join(" / ")}`;
		})
		.join("\n");
	return `PLAN:
${plan}

USER: ${request}

Ops: reorder (index, to), rewrite (index, title, lines, spoken), set_format (index, format), remove (index), add (index to insert before or omit to append, title, lines, format), set_media (index, imageFrom ai|source|none, imagePrompt, videoFrom ai|source|none, videoPrompt), set_length (seconds for the whole video). Slide numbers are 1-based as shown, in every op: an op does not renumber the slides for the next one. Give a new slide everything in its add op.
Reply with JSON only: {"ops":[{"op":"rewrite","index":2,"title":"...","lines":["..."]}]}`;
}

function summarizePatch(steps: PatchStep[]): string {
	const bits = steps.map((step) => {
		switch (step.op) {
			case "reorder":
				return `moved slide ${step.index} to ${step.to}`;
			case "rewrite":
				return `rewrote slide ${step.index}`;
			case "set_format":
				return `slide ${step.index} is now ${step.format?.replace(/_/g, " ")}`;
			case "remove":
				return `removed slide ${step.index}`;
			case "add":
				return step.index ? `added a slide before ${step.index}` : "added a slide at the end";
			case "set_media":
				return `changed slide ${step.index}'s picture`;
			case "set_length":
				return `set the length to ${step.seconds}s`;
			default:
				return "";
		}
	});
	const said = bits.filter(Boolean);
	if (said.length === 0) return "";
	const text = said.join(", ");
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

// ─── Build ───────────────────────────────────────────────────────────────────

function jsonAfterPrefix(detail: string): Record<string, unknown> | null {
	const at = detail.indexOf("{");
	if (at < 0) return null;
	const parsed = parseLooseJson(detail.slice(at));
	return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
}

/**
 * AI video shots always run on the GPU fleet. When the plan does not cover
 * that and the trial is spent, say so before anything is queued, with the
 * free alternative, instead of a failed job.
 */
async function aiShotGate(card: StoryboardCard, draft: Record<string, unknown>, transcript: string): Promise<DirectorAgentTurn | null> {
	const videoShots = card.slides.filter((s) => s.videoFrom === "ai" && !s.videoUrl).length;
	if (!videoShots) return null;
	const up = await gateDirector("ai_video");
	if (!up) return null;
	return {
		reply: `${videoShots === 1 ? "The AI shot" : `The ${videoShots} AI shots`} ${videoShots === 1 ? "needs" : "need"} the GPU fleet. ${describeUpgrade(up)} Say "make them pictures" and I'll switch those slides.`,
		transcript,
		waiting: true,
		slideDraft: draft,
		storyboard: card,
		upgrade: up,
	};
}

/** Commit the plan, then render it. QC runs when the render's background job returns. */
export async function buildStoryboard(
	opts: StoryboardTurnOpts,
	draftIn: Record<string, unknown>,
	transcript: string,
): Promise<DirectorAgentTurn> {
	let draft = draftIn;
	const card = storyboardCardFromArgs(draft);
	// Asked before any picture is made: nothing is built until each slide has its words.
	const unfinished = card.pending.filter((p) => slideNeeds(card.slides[p.index]));
	if (unfinished.length > 0) {
		return { reply: `Before I can build: ${waitsFor(unfinished.map((p) => p.reason))}`, transcript, waiting: true, slideDraft: draft, storyboard: card };
	}
	const needFiles = filePending(card.slides);
	if (needFiles.length > 0) {
		const reasons = card.pending.filter((p) => needFiles.some((f) => f.index === p.index)).map((p) => p.reason);
		return {
			reply: `Before I can build: ${waitsFor(reasons)} Pick a file below, or press "Use a file" on that slide.`,
			transcript,
			waiting: true,
			slideDraft: draft,
			storyboard: card,
			ask: "file",
		};
	}
	if (aiShotsPending(card.slides).length > 0) {
		const gated = await aiShotGate(card, draft, transcript);
		if (gated) return gated;
		const stage = await startMediaStageInOrder({
			slides: card.slides,
			ratios: card.ratios,
			pipelineId: opts.pipelineId,
			visualStyle: typeof draft.visualStyle === "string" ? draft.visualStyle : undefined,
			onStatus: opts.onStatus,
		});
		setBuildWhenReady(stage.skipped.length === 0);
		const after = storyboardCardFromArgs(draft, { title: card.title, targetSeconds: card.targetSeconds, profile: card.profile, review: card.review });
		const generating = Object.values(after.media ?? {}).filter((m) => m.status === "generating").length;
		const skipped = stage.skipped.length ? ` ${stage.skipped.map((s) => s.reason).join(" ")}` : "";
		const reply = generating
			? `Generating ${generating} AI ${generating === 1 ? "shot" : "shots"}. Each one lands on its slide as it finishes${stage.skipped.length ? "" : ", then I build"}. Ask me anything else meanwhile.${skipped}`
			: stage.started
				? "The AI shots were already ready. Building now."
				: `I couldn't start the AI shots.${skipped} Change the slide to use a file, or try again.`;
		if (!generating && stage.started && stage.skipped.length === 0) {
			return buildStoryboard(opts, { ...draft, slides: after.slides }, transcript);
		}
		return {
			reply,
			transcript: clipTranscript([transcript, ...stage.details].filter(Boolean).join("\n")),
			waiting: true,
			slideDraft: draft,
			storyboard: after,
			...(stage.backgroundJobs.length ? { backgroundJobs: stage.backgroundJobs } : {}),
		};
	}
	if (card.pending.length > 0) {
		return {
			reply: `Before I can build: ${waitsFor(card.pending.map((p) => p.reason))}`,
			transcript,
			waiting: true,
			slideDraft: draft,
			storyboard: card,
		};
	}
	// Deterministic last pass: fit the narration to the target, and translate
	// when a language was chosen.
	let slides = withScripts(card.slides, card.narration);
	const leadNotes: string[] = [];
	const trimmed = trimDeckToTarget(slides, card.narration, card.targetSeconds);
	if (trimmed.removedSeconds > 0) {
		slides = trimmed.slides;
		leadNotes.push(`Trimmed about ${trimmed.removedSeconds}s of narration to fit ${fmt(card.targetSeconds)}.`);
	}
	if (typeof draft.language === "string" && draft.language && !/^en/.test(draft.language)) {
		slides = await translateSlides(slides, draft.language, opts.onStatus);
	}
	draft = { ...draft, slides };
	opts.onStatus?.("Building the slides…");
	const commitArgs = commitSlidePlanArgs(draft, {}, opts);
	const committed = await runDirectorMcpTool("slide_plan", commitArgs);
	const builtGroup = /"groupId"\s*:\s*"([^"]+)"/.exec(committed.detail)?.[1] ?? (typeof commitArgs.groupId === "string" ? commitArgs.groupId : null);
	lastRendered = { queueItemIds: [], groupId: builtGroup, videos: [] };
	const notes = [transcript, committed.detail].filter(Boolean).join("\n");
	if (!committed.ok || !/"committed"\s*:\s*true/.test(committed.detail)) {
		const body = jsonAfterPrefix(committed.detail);
		const pending = Array.isArray(body?.pending)
			? (body?.pending as Array<{ reason?: string }>).flatMap((p) => p.reason || [])
			: [];
		const reply = pending.length
			? `Before I can build: ${waitsFor(pending)}`
			: committed.ok
				? "The plan did not build. Check the card and try Build again."
				: committed.summary;
		return { reply, transcript: clipTranscript(notes), waiting: true, slideDraft: draft, storyboard: card };
	}
	const layoutNotes = jsonAfterPrefix(committed.detail)?.layoutNotes;
	if (typeof layoutNotes === "string" && layoutNotes.trim()) leadNotes.push(layoutNotes.trim());
	if (!opts.pipelineId) {
		return {
			reply: "The slides are built into templates. Choose a pipeline up top and I'll render them.",
			transcript: clipTranscript(notes),
			waiting: false,
			slideDraft: null,
			planBuilt: true,
		};
	}
	opts.onStatus?.("Starting the render…");
	const narration = card.narration;
	const rendered = await runDirectorMcpTool("generate_run", {
		pipelineId: opts.pipelineId,
		mode: "all",
		...(typeof commitArgs.groupId === "string" ? { groupId: commitArgs.groupId } : {}),
		narrateSlides: narration.mode !== "off",
		...(narration.voiceId ? { voiceId: narration.voiceId } : {}),
	});
	const all = clipTranscript([notes, rendered.detail].filter(Boolean).join("\n"));
	if (!rendered.ok) {
		return { reply: rendered.summary, transcript: all, waiting: true, slideDraft: null, planBuilt: true };
	}
	const backgroundJobs = backgroundJobsFromDetails([rendered.detail]);
	// A joined brand clip records the spans it was cut from.
	lastBuildSpans = draft.brandClip === true || parseRecipeDraftMeta(draft.recipe) ? sourceSpansFromSlides(slides) : null;
	const building = backgroundJobs.length
		? "Building it now. When the render finishes I'll check it against the rules. Ask me anything else meanwhile."
		: rendered.summary;
	return {
		reply: [...leadNotes, building].join(" "),
		transcript: all,
		waiting: false,
		slideDraft: null,
		planBuilt: true,
		...(backgroundJobs.length ? { backgroundJobs } : {}),
	};
}

// ─── Background jobs ─────────────────────────────────────────────────────────

const RENDER_TOOLS = new Set([
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"template_render_video",
	"editor_export_video",
]);

/**
 * A finished job, read by code. A render queues QC on each new review item; a
 * QC result is reported; an AI shot the media stage started lands on its
 * slide. Anything else returns null and the tool loop reads the note.
 */
export async function handleJobNote(
	opts: StoryboardTurnOpts,
	draft: Record<string, unknown> | null,
	transcript: string,
): Promise<DirectorAgentTurn | null> {
	const note = opts.message.trim();
	const head = /^BACKGROUND JOB (\w+) tool=(\S+) jobId=(\S+)/.exec(note);
	if (!head) return null;
	const [, state, tool, jobId] = head;
	const keep = { transcript: clipTranscript([transcript, note].filter(Boolean).join("\n")), slideDraft: draft };
	if (state === "failed") {
		const why = note.replace(/^BACKGROUND JOB failed tool=\S+ jobId=\S+\.?\s*/, "").replace(/\s*Tell the user in one sentence\.$/, "");
		const shot = takeShotJob(jobId);
		if (shot && draft) {
			finishShot(shot.index, { error: why });
			setBuildWhenReady(false);
			return propose(opts, draft, keep.transcript, {
				fresh: false,
				lead: `Slide ${shot.index + 1}'s ${shot.kind === "image" ? "picture" : "shot"} failed: ${why} Press Regenerate on it, or use a file instead.`,
			});
		}
		return { reply: `${tool.replace(/_/g, " ")} failed: ${why}`, ...keep, waiting: false, ...(draft ? { storyboard: storyboardCardFromArgs(draft) } : {}) };
	}
	if (tool === "media_understand") {
		const body = jsonAfterPrefix(note);
		const reply = body ? lookReply(body) : "The vision model finished but its answer did not come back readable.";
		return { reply, ...keep, transcript: clipTranscript([transcript, `LOOKED: ${reply.slice(0, 400)}`].filter(Boolean).join("\n")), waiting: false };
	}
	if (tool === "editor_compare_media") {
		const body = jsonAfterPrefix(note);
		const reply = body ? faceCompareReply(body) : "The face compare finished but its answer did not come back readable.";
		return { reply, ...keep, transcript: clipTranscript([transcript, `LOOKED (faces): ${reply.slice(0, 400)}`].filter(Boolean).join("\n")), waiting: false };
	}
	if (tool === "queue_qc_render") {
		const body = jsonAfterPrefix(note);
		const verdict = (body?.verdict ?? body) as Record<string, unknown> | undefined;
		const pass = verdict?.pass === true || /"pass"\s*:\s*true/.test(note);
		const issues = Array.isArray(verdict?.issues) ? (verdict?.issues as unknown[]).map(String).slice(0, 3) : [];
		const beatsChecked = typeof verdict?.beatsChecked === "number" ? verdict.beatsChecked : 0;
		const queueItemId =
			(typeof body?.queueItemId === "string" ? body.queueItemId : null) ?? /"queueItemId"\s*:\s*"([^"]+)"/.exec(note)?.[1] ?? lastRendered.queueItemIds[0] ?? null;
		if (verdict?.skipped === true) {
			// No machine took the check. The copy still gets written; the card says
			// the render went unchecked so the user looks before approving.
			const reason = typeof verdict.reason === "string" && verdict.reason ? verdict.reason : "no checking machine came online";
			const lead = `I couldn't check the render (${reason}), so look it over before approving.`;
			if (!queueItemId) return { reply: `${lead} It's in review.`, ...keep, waiting: false };
			const videos = videosForItem(queueItemId);
			const card = await openPublishCard(queueItemId, { pipelineId: opts.pipelineId, qcPassed: true, videos, onStatus: opts.onStatus });
			const unchecked = { ...card, notes: [...card.notes, `Not checked: ${reason}. Watch it through before you approve.`] };
			lastPublish = unchecked;
			return { reply: `${lead} ${describePublishCard(unchecked)}`, ...keep, waiting: false, publish: unchecked, ...(videos.length ? { videos } : {}) };
		}
		if (!pass) {
			return {
				reply: `The render did not pass its checks${issues.length ? `: ${issues.join("; ")}` : ""}. ${beatsChecked ? "Say which beat to recut, or pick another moment on the card, and I'll build it again." : "Tell me what to change and I'll fix the plan."}`,
				...keep,
				waiting: false,
			};
		}
		const passed = beatsChecked
			? `The render passed its checks, every one of the ${beatsChecked} beats included.`
			: "The render passed its checks.";
		if (!queueItemId) return { reply: `${passed} It's in review, ready to approve.`, ...keep, waiting: false };
		const videos = videosForItem(queueItemId);
		const card = await openPublishCard(queueItemId, { pipelineId: opts.pipelineId, qcPassed: true, videos, onStatus: opts.onStatus });
		lastPublish = card;
		return { reply: `${passed} ${describePublishCard(card)}`, ...keep, waiting: false, publish: card, ...(videos.length ? { videos } : {}) };
	}
	if (RENDER_TOOLS.has(tool)) {
		const ids = [...note.matchAll(/"queueItemId"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
		const unique = [...new Set(ids)].slice(0, 6);
		const videos = renderedVideosFromNote(note);
		if (unique.length) lastRendered = { ...lastRendered, queueItemIds: unique, videos };
		lastPublish = null;
		const jobs: DirectorBackgroundJob[] = [];
		const details: string[] = [];
		for (const queueItemId of unique) {
			if (lastBuildSpans?.length) {
				await invokeDirectorServerTool("queue_set_source_spans", { id: queueItemId, spans: lastBuildSpans }).catch(() => null);
			}
			const run = await runDirectorMcpTool("queue_qc_render", {
				queueItemId,
				...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}),
			});
			details.push(run.detail);
			jobs.push(...backgroundJobsFromDetails([run.detail]));
		}
		const here = videos.length ? (videos.length === 1 ? " Here it is." : ` Here are the ${videos.length} sizes.`) : "";
		const graphicsOffer = ' Add graphics to this? Say "add graphics".';
		return {
			reply: unique.length
				? `The video finished rendering.${here} Checking it against the rules now, then I'll write the title, description and hashtags.${graphicsOffer}`
				: // No review item: an export or an unqueued render is a file, and
					// saying "It's in review" sent people to a queue it was not in.
					`The video finished rendering.${here}${tool === "editor_export_video" || tool === "template_render_video" ? "" : " It's in review."}${graphicsOffer}`,
			transcript: clipTranscript([keep.transcript, ...details].filter(Boolean).join("\n")),
			waiting: false,
			slideDraft: draft,
			...(videos.length ? { videos } : {}),
			...(jobs.length ? { backgroundJobs: jobs } : {}),
		};
	}
	const shot = takeShotJob(jobId);
	if (!shot || !draft) return null;
	const url = /\burl=(https?:\/\/\S+)/.exec(note)?.[1];
	const slides = draftSlides(draft);
	const target = slides[shot.index];
	if (!target) return null;
	if (!url) {
		finishShot(shot.index, { error: "no file came back", detail: note });
		return propose(opts, { ...draft, slides }, keep.transcript, {
			fresh: false,
			lead: `Slide ${shot.index + 1}'s ${shot.kind === "image" ? "picture" : "shot"} came back without a file. Press Regenerate on it, or use a file instead.`,
		});
	}
	finishShot(shot.index, { url, detail: note });
	let shared: number[] = [];
	if (shot.kind === "image") {
		target.mediaUrl = url;
		// A named asset ("[Coin 1]") lands on every slide that names it.
		shared = recordNamedAsset(slides, shot.index, url);
	} else {
		target.videoUrl = url;
	}
	const next = { ...draft, slides };
	if (shouldBuildWhenReady() && aiShotsPending(slides).length === 0) {
		setBuildWhenReady(false);
		return buildStoryboard(opts, next, keep.transcript);
	}
	const left = aiShotsPending(slides).length;
	const sharedNote = shared.length
		? ` Slide${shared.length === 1 ? "" : "s"} ${shared.map((i) => i + 1).join(", ")} use${shared.length === 1 ? "s" : ""} the same picture.`
		: "";
	return propose(opts, next, keep.transcript, {
		fresh: false,
		lead: `Slide ${shot.index + 1}'s ${shot.kind === "image" ? "picture" : "shot"} is ready.${sharedNote}${left ? ` ${left} to go.` : ""}`,
	});
}
