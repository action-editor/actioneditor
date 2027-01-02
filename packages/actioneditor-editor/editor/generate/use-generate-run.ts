"use client";

/**
 * use-generate-run.ts — rendering, queueing and webhook delivery for a run.
 *
 * Lifted out of the retired planner with the composition step swapped: where it
 * used to combine stacked slides per row, it now hands each job to
 * `runMergeGenerate`, which fills one template per ratio. Everything downstream
 * — export via WebCodecs, GHL-first upload, the review queue entry with its
 * transcript, the per-row webhook (one POST with a URL per size) — is unchanged
 * in how the template was composed.
 */

import { useCallback, useRef, useState } from "react";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { loadTemplateIntoStore } from "@/lib/ai-director/load-template-into-store";
import { isLocalPipelineId, isLocalTemplateId } from "@/lib/editor/session";
import { useUIStore } from "../../stores/ui-store";
import { exportWithFallback, type FallbackExportResult } from "@/lib/render/export-strategy";
import { fontsMissingWarning } from "@/lib/fonts/web-fonts";
import { captionFontScaleForCanvas } from "@/lib/caption/chunks";

import { hydrateProjectMediaBlobs, requirePictures } from "@/lib/media/hydrate-project-blobs";
import { withGenerationLock } from "@/lib/editor/generation-queue";
import { SOCIAL_LOUDNESS, waitForEditorReady } from "@/lib/editor/automation";
import { exportAndUpload } from "@/lib/editor/export-bridge";
import {
	isWebCodecsSupported,
	WEBCODECS_UNSUPPORTED_MESSAGE,
} from "@/lib/render/use-export-capabilities";
import type { CaptionWord } from "@/lib/bulk-generate/combine";
import type { FootageGap } from "@/lib/clip/timing";
import { runSttOnVideo } from "@/lib/clip/pipeline";
import { keepStill } from "@/lib/clip/still";
import { spanHasOwnFile } from "@/lib/bulk-generate/clip-spans";
import { resolveWindowToPart } from "@/lib/bulk-generate/source-parts";
import { reframeClipToRatios } from "@/lib/bulk-generate/reframe-clip";
import { describeFraming } from "@/lib/bulk-generate/reframe-framing";
import {
	resolveLikedClipSourceUrl,
	type LikedClip,
} from "@/lib/bulk-generate/liked-clips";
import {
	MissingRatioTemplateError,
	expandGenerateJobs,
	mergeLikedClipsWithRows,
	runMergeGenerate,
	runNeedsClipList,
	type GenerateJob,
	type GenerateLikedClip,
} from "@/lib/bulk-generate/run-merge";
import { useMergeDataStore } from "../../stores/merge-data-store";
import {
	normalizeBulkGenerate,
	selectedGroup,
	type ApiExportConfig,
	type BulkGenerateConfig,
	type RatioOutput,
	type ReframeSettings,
	type TemplateGroup,
} from "@/lib/bulk-generate/types";
import { clipsUnreadReason, emptyRunReason } from "@/lib/bulk-generate/empty-run";
import type { GenerateSlot } from "@/lib/bulk-generate/generate-selection";
import {
	groupWantsSlideNarration,
	narrationDurations,
	plannedSlidesForNarration,
	scenesWantKaraoke,
	slideDurationsFromTimeline,
	voiceIdFromScenes,
} from "@/lib/bulk-generate/narrate-group-deck";
import {
	folderGenerateError,
	selectedRatioIdsForGroup,
	slotKey,
} from "@/lib/bulk-generate/generate-selection";
import {
	flattenVideosInTreeOrder,
	isFolder,
} from "@/lib/bulk-generate/template-group-tree";
import type { MergeData } from "@/lib/bulk-generate/merge-data";
import {
	composeMergeData,
	composeMergeDataForIds,
} from "@/lib/bulk-generate/merge-imports";
import {
	buildRowWebhookPayload,
	expectedRatioCountForRow,
	resolveRowApiExport,
} from "@/lib/bulk-generate/row-webhook";
import type { DeckVoice } from "@/lib/video-template/generate-video-template";
import type { McpProgress } from "@/packages/actioneditor-editor/services/mcp-relay-client";
import { phasePercent, runProgressPercent } from "@/lib/bulk-generate/run-progress";
import {
	footageGapWarning,
	type RenderExpectations,
	type RenderGateVerdict,
	renderGateMessage,
	renderGateVerdict,
} from "@/lib/render/gate";
import type { StoredRunInputs } from "../../services/stored-run-inputs";
import type { EditorApiContext } from "./controls";
import {
	projectHasCaptions,
	projectHasSpokenAudio,
	spokenMediaClips,
	wordsFromEditedClip,
	wordsFromScript,
	wordsInCaptions,
} from "@/lib/pipeline/agent/karaoke";
import {
	buildCaptionStyleFromSettings,
	DEFAULT_SUBTITLE_SETTINGS,
	type SubtitleSettings,
} from "@/lib/caption/subtitle-builder";

/** A finished output surfaced back to callers (MCP relay result, etc.). */
export interface ProducedVideo {
	title: string;
	videoUrl: string;
	templateId?: string;
	ratioId?: string;
	queueItemId?: string;
	durationSec?: number;
	/** The file's size, read back from it; not the ratio's when the encoder held it smaller. */
	width?: number;
	height?: number;
	quality?: string;
	/** Present when the encoder ceiling made the file smaller or slower than the ratio asked. */
	capped?: true;
	cappedReason?: string;
	requestedWidth?: number;
	requestedHeight?: number;
	/** Families this video drew in a fallback font, and what to do about them. */
	fontsMissing?: string[];
	fontsWarning?: string;
	/** Where the clip was over before its place in the template, and what to do about it. */
	footageGaps?: FootageGap[];
	footageWarning?: string;
}

export interface RenderedVideoResult {
	jobIndex: number;
	jobLabel: string;
	groupId?: string;
	ratioId?: string;
	templateId: string;
	videoUrl: string;
	/** The job's merge values, for the webhook and results CSV. */
	values: Record<string, string>;
	sourceRef?: { provider: string; providerFileId: string };
	/** The liked clip this video was cut from, so a review item leads back to its idea. */
	clipId?: string;
	genStartSec?: number;
	genEndSec?: number;
	/** The render gate's measurements, kept on the queue item for QC. */
	renderCheck?: RenderCheckRecord;
	/** Families the render drew in a fallback font (lib/fonts/render-fonts.ts); the panel names them. */
	fontsMissing?: string[];
	/** A guest's render, kept in this browser instead of uploaded. */
	videoBlob?: Blob;
	/** The group's template for this size (the run renders an instance of it). */
	masterTemplateId?: string;
	/** The file's size, read back from it. */
	width?: number;
	height?: number;
}

/**
 * What the render gate measured on a finished file, stored on the queue item
 * as `social_meta.render_check` so queue_qc_render holds the file to the same
 * expectations (lib/render/gate.ts qcExpectationsFromSocialMeta).
 */
export interface RenderCheckRecord {
	pass: boolean;
	durationSec: number | null;
	timelineSec: number | null;
	clipSpanSec: number | null;
	footageSec: number | null;
	expectsFootage: boolean;
	expectsAudio: boolean;
	blackFraction: number | null;
	hasAudioTrack: boolean | null;
	audioPeak: number | null;
	issues: string[];
	/** Where the video has no footage, its clip being shorter than its place in the template (lib/clip/timing.ts). The review card says so. */
	footageGaps?: FootageGap[];
	checkedAt: string;
}

/** A render the gate refused: black, silent or the wrong length. Not queued. */
export class RenderGateError extends Error {
	constructor(
		message: string,
		public readonly verdict: RenderGateVerdict,
	) {
		super(message);
		this.name = "RenderGateError";
	}
}

function clipSrcForSlots(
	merge: MergeData,
	slots: GenerateSlot[] | undefined,
	groupId: string,
): MergeData {
	const clipSrc = slots?.find((slot) => slot.groupId === groupId && slot.clipSrc)?.clipSrc;
	if (!clipSrc) return merge;
	const rows = merge.rows ?? [];
	if (rows.length === 0) return merge;
	const [first, ...rest] = rows;
	return {
		...merge,
		rows: [{ ...first, values: { ...first.values, CLIP_SRC: clipSrc } }, ...rest],
	};
}

/** Range and/or Templates checkbox slots. `from`/`to` stay valid for Job N / MCP. */
export type GenerateRunRequest = {
	from?: number;
	to?: number;
	slots?: GenerateSlot[];
	narrateSlides?: boolean;
	voiceId?: string;
	voice?: DeckVoice;
	/** A video whose picture cannot be loaded is not made. */
	requirePictures?: boolean;
	/** Generate these imports for this run only (does not change checkboxes). */
	importIds?: string[];
	/**
	 * What the pipeline holds now, read just before a run an AI app asked for. In place of the
	 * liked clips and Auto settings this page opened the pipeline with, which may be hours old.
	 */
	stored?: StoredRunInputs;
	/** A queued job's run: its videos' text and check start when the job ends (lib/pipeline/agent/finish-render.ts). */
	queued?: boolean;
};

/** Map concrete output dimensions to a quality-tier label for MCP reporting. */
function jobTranscriptKey(groupId: string, jobIndex: number): string {
	return `${groupId}:${jobIndex}`;
}

function pickTemplatesByRatio(
	map: Record<string, string>,
	ratioIds: string[],
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const id of ratioIds) {
		const tid = (map[id] ?? "").trim();
		if (tid) out[id] = tid;
	}
	return out;
}

function ratiosForIds(all: RatioOutput[], ids: string[]): RatioOutput[] {
	return ids.map((id) => all.find((r) => r.id === id) ?? { id, width: 0, height: 0 });
}

function orderedGroups(groups: TemplateGroup[]): TemplateGroup[] {
	return flattenVideosInTreeOrder(groups);
}

function qualityLabelForDims(w?: number, h?: number): string | undefined {
	if (!w || !h) return undefined;
	const short = Math.min(w, h);
	if (short >= 2000) return "4k";
	if (short >= 1360) return "1440p";
	if (short >= 1040) return "1080p";
	if (short >= 700) return "720p";
	return `${short}p`;
}

type ProducedSize = Pick<
	ProducedVideo,
	"width" | "height" | "quality" | "capped" | "cappedReason" | "requestedWidth" | "requestedHeight"
>;

/**
 * A produced video's size as written: read back from the file, else the
 * engine's account. The ratio's size is only what was asked; the encoder
 * holds a long timeline to 1080p30.
 */
function producedSize(exported: FallbackExportResult): ProducedSize {
	const width = exported.written?.width ?? exported.effectiveWidth;
	const height = exported.written?.height ?? exported.effectiveHeight;
	return {
		width,
		height,
		quality: qualityLabelForDims(width, height),
		...(exported.capped
			? {
					capped: true as const,
					cappedReason: exported.capReasons.join("; "),
					requestedWidth: exported.requested.width,
					requestedHeight: exported.requested.height,
				}
			: {}),
	};
}

/**
 * Liked clips as the engine wants them, with a multi-part source collapsed to
 * the single part that contains the window.
 *
 * A deep clip in a multi-GB source only decodes reliably when the reframe reads
 * the small part it lives in, so the mapping happens before the engine ever
 * sees a URL.
 */
/** Fetch the web fonts the open project draws with, and wait for them. */
async function ensureProjectFonts(
	karaoke: SubtitleSettings,
	onPhase: (phase: string) => void,
): Promise<void> {
	try {
		const [{ ensureWebFonts }, { useEngineStore }, { useProjectStore }] = await Promise.all([
			import("@/lib/fonts/web-fonts"),
			import("@/packages/actioneditor-editor/stores/engine-store"),
			import("@/packages/actioneditor-editor/stores/project-store"),
		]);
		const families = new Set<string>();
		const engine = useEngineStore.getState().getTitleEngine();
		const clips = engine?.getAllTextClips() ?? useProjectStore.getState().project?.textClips ?? [];
		for (const clip of clips as Array<{ style?: { fontFamily?: string } }>) {
			if (clip.style?.fontFamily) families.add(clip.style.fontFamily);
		}
		if (karaoke.fontFamily) families.add(karaoke.fontFamily);
		families.add("Open Sans");
		if (families.size === 0) return;
		onPhase("Loading fonts…");
		await ensureWebFonts(families, { timeoutMs: 8000 });
	} catch (err) {
		console.warn("[generate] fonts did not load; rendering with fallbacks:", err);
	}
}

export function toGenerateClips(clips: LikedClip[]): GenerateLikedClip[] {
	return clips.map((clip) => {
		const base: GenerateLikedClip = {
			id: clip.id,
			title: clip.title,
			text: clip.text,
			sourceUrl: clip.sourceUrl,
			startSec: clip.startSec,
			endSec: clip.endSec,
			provider: clip.provider,
			providerFileId: clip.providerFileId,
			sourceId: clip.sourceId,
			editedWords: clip.editedWords,
		};
		if (clip.parts && clip.parts.length > 1) {
			const resolved = resolveWindowToPart(clip.parts, clip.startSec, clip.endSec);
			if (resolved?.part.url) {
				// A joined clip keeps its stretches only when every one is in the
				// body's part; across parts it is cut as the body alone.
				const local = (clip.spans ?? []).map((span) => {
					// A stretch from another file keeps that file's own clock.
					if (spanHasOwnFile(span)) return span;
					const at = resolveWindowToPart(clip.parts ?? [], span.startSec, span.endSec);
					return at && at.part.url === resolved.part.url ? { startSec: at.localStartSec, endSec: at.localEndSec } : null;
				});
				const spans = local.length >= 2 && local.every((s) => s !== null) ? (local as NonNullable<(typeof local)[number]>[]) : undefined;
				return {
					...base,
					sourceUrl: resolved.part.url,
					startSec: resolved.localStartSec,
					endSec: resolved.localEndSec,
					...(spans ? { spans } : {}),
				};
			}
		}
		return clip.spans ? { ...base, spans: clip.spans } : base;
	});
}

export interface UseGenerateRunOptions {
	config: BulkGenerateConfig;
	ctx: EditorApiContext | null;
	fullCtx: MediaEditorContext | null;
	pipelineId?: string | null;
	pipelineName: string;
	ratios: RatioOutput[];
	reframe: ReframeSettings;
	likedClips: LikedClip[];
	onPersistRow?: (groupId: string, row: import("@/lib/bulk-generate/merge-data").MergeRow) => void;
	/** Auto setting: speak slideshows when the run does not pass narrateSlides. */
	narrateSlides?: boolean;
	/** Auto karaoke style. Applied when the loaded project has spoken audio. */
	karaoke?: SubtitleSettings;
	/** Music under a narrated slideshow when the template carries none. Default auto. */
	musicBed?: "auto" | "none";
}

export interface GenerateRunState {
	generating: boolean;
	progress: { done: number; total: number } | null;
	status: string | null;
	results: RenderedVideoResult[];
	createdTemplates: Array<{ id: string; label: string }>;
	errors: string[];
	jobs: GenerateJob[];
	run: (
		range?: GenerateRunRequest,
		report?: McpProgress,
	) => Promise<ProducedVideo[]>;
	lastErrors: () => string[];
	/** How the last run framed each clip's footage and why, one line per clip and size. */
	lastFraming: () => string[];
	/** Videos the last run set out to make: its rows and clips, once per size. */
	lastPlanned: () => number;
}

export function useGenerateRun(opts: UseGenerateRunOptions): GenerateRunState {
	const {
		config,
		ctx,
		fullCtx,
		pipelineId,
		pipelineName,
		ratios,
		reframe,
		likedClips,
		onPersistRow,
		narrateSlides: agentNarrateSlides,
		karaoke: agentKaraoke,
		musicBed = "auto",
	} = opts;

	// A guest has no server to upload to or queue on; a pipeline saved on this
	// device has no queue. Both keep their posts here (services/local-posts.ts).
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const deviceQueue = guest || isLocalPipelineId(pipelineId ?? null);
	const [generating, setGenerating] = useState(false);
	const [progress, setProgress] = useState<{ done: number; total: number } | null>(
		null,
	);
	const [status, setStatus] = useState<string | null>(null);
	const [results, setResults] = useState<RenderedVideoResult[]>([]);
	const [createdTemplates, setCreatedTemplates] = useState<
		Array<{ id: string; label: string }>
	>([]);
	const [errors, setErrors] = useState<string[]>([]);
	// State updates are async, so the MCP relay cannot read `errors` back after
	// the run resolves — it reads this instead.
	const lastErrorsRef = useRef<string[]>([]);
	const lastFramingRef = useRef<string[]>([]);
	const lastPlannedRef = useRef(0);
	// Per-job transcript from the caption pass, reused for the queue entry so a
	// rendered video is not transcribed twice.
	const transcriptsRef = useRef<
		Map<string, { words: CaptionWord[]; text: string }>
	>(new Map());

	const mergeData = config.mergeData ?? { rows: [] };
	const generateClips = mergeLikedClipsWithRows(
		toGenerateClips(likedClips),
		mergeData,
	);
	const jobs = expandGenerateJobs(mergeData, config.clipMatch, generateClips);

	const transcribeVideo = useCallback(
		async (url: string): Promise<CaptionWord[]> => {
			const res = await runSttOnVideo(url, {
				onLog: (line) => {
					if (line.startsWith("Local Browser ·")) setStatus(line);
				},
				onStatusChange: () => {},
				apiBase: "",
				projectId: "",
			});
			return (res.words ?? []).map((w) => ({
				text: w.word,
				start: w.start,
				end: w.end,
			}));
		},
		[],
	);

	/**
	 * Render a created template to an MP4. Loads it into the OpenReel store, waits
	 * for the engine and exports via WebCodecs (adaptive fallback ladder). This
	 * replaces what the shared store holds, so only renderAndUpload calls it.
	 */
	const renderInStore = useCallback(
		async (
			templateId: string,
			ratioId: string | undefined,
			onPhase: (msg: string) => void,
			narrate?: {
				group: TemplateGroup;
				values: Record<string, string>;
				narrateSlides?: boolean;
				voiceId?: string;
				voice?: DeckVoice;
				requirePictures?: boolean;
				karaoke?: SubtitleSettings;
				musicBed?: "auto" | "none";
				clip?: GenerateLikedClip;
			},
		) => {
			if (!fullCtx) throw new Error("No editor context available for rendering");
			onPhase("Loading template…");
			await loadTemplateIntoStore({ templateId, context: fullCtx });
			await waitForEditorReady();
			// loadTemplateIntoStore skips media fetch; without blobs the exporter
			// paints black and only text overlays show.
			await hydrateProjectMediaBlobs({ onProgress: onPhase });
			// A picture or scene that finished after the template was saved is drawn, not its empty block.
			await (await import("../../services/ai-recipe-jobs")).landFinishedAiRecipes();
			if (narrate?.requirePictures) await requirePictures();

			const karaoke: SubtitleSettings = {
				...DEFAULT_SUBTITLE_SETTINGS,
				...agentKaraoke,
				...narrate?.karaoke,
				...(scenesWantKaraoke(narrate?.group)
					? { enabled: true, animationStyle: "karaoke" }
					: {}),
			};
			// The caption presets are sized for a 960 px tall frame. Scale the face
			// with the canvas so a 1080p or portrait render reads on a phone.
			if (!karaoke.fontScale || karaoke.fontScale === 1) {
				const frame = ratios.find((r) => r.id === ratioId);
				karaoke.fontScale = captionFontScaleForCanvas(frame?.height ?? 1920);
			}
			const wantKaraoke = karaoke.enabled === true;
			const wantNarrate =
				narrate?.narrateSlides ?? agentNarrateSlides ?? false;

			if (narrate && groupWantsSlideNarration(narrate.group, wantNarrate)) {
				const slides = plannedSlidesForNarration(narrate.group, narrate.values);
				if (slides.length > 0) {
					onPhase("Narrating slides…");
					const { useProjectStore } = await import(
						"@/packages/actioneditor-editor/stores/project-store"
					);
					const tracks = useProjectStore.getState().project?.timeline?.tracks ?? [];
					const authored = narrationDurations(narrate.group, narrate.values);
					const fromTimeline = slideDurationsFromTimeline(tracks);
					const durations =
						authored.length === slides.length
							? authored
							: fromTimeline.length === slides.length
								? fromTimeline
								: slides.map(() => 5);
					// The deck was laid out with a crossfade between slides; the voice
					// windows have to walk the timeline the same way.
					const { inferSceneOverlap, visualContentEnd } = await import(
						"@/lib/pipeline/agent/stretch-timeline"
					);
					const overlap = inferSceneOverlap(durations, visualContentEnd(tracks));
					const { narrateCatalogDeck } = await import(
						"@/lib/video-template/generate-video-template"
					);
					const { DEFAULT_VIDEO_TEMPLATE_SETTINGS } = await import(
						"@/lib/video-template/types"
					);
					const voiceId =
						narrate.voiceId?.trim() ||
						narrate.values.AI_VOICE?.trim() ||
						voiceIdFromScenes(narrate.group) ||
						DEFAULT_VIDEO_TEMPLATE_SETTINGS.voiceId ||
						"af_heart";
					const voiceTrackId = await narrateCatalogDeck(
						slides,
						durations.length ? durations : slides.map(() => 5),
						{
							...DEFAULT_VIDEO_TEMPLATE_SETTINGS,
							narrationEnabled: true,
							captionsEnabled: wantKaraoke,
							voiceId,
						},
						(info) => {
							if (info.message) onPhase(info.message);
						},
						undefined,
						wantKaraoke ? karaoke : undefined,
						{ overlap },
						narrate.voice,
					);
					// A voice alone over still slides sounds thin. Unless the user said
					// no music or the template brought its own soundtrack, a calm
					// library track goes under the whole video, ducked under the voice.
					if (voiceTrackId && (narrate.musicBed ?? musicBed) !== "none") {
						try {
							const { addMusicBed, projectHasMusic } = await import("./music-bed");
							if (!(await projectHasMusic(voiceTrackId))) {
								await addMusicBed({ voiceTrackId, onPhase });
							}
						} catch (err) {
							console.warn("[generate] music bed failed (non-fatal):", err);
						}
					}
				}
			}

			if (wantKaraoke) {
				const { useProjectStore } = await import(
					"@/packages/actioneditor-editor/stores/project-store"
				);
				const project = useProjectStore.getState().project;
				if (
					project &&
					projectHasSpokenAudio(project) &&
					!projectHasCaptions(project)
				) {
					onPhase("Adding karaoke captions…");
					let words = wordsFromEditedClip(narrate?.clip?.editedWords);
					let clipStartSec = narrate?.clip?.startSec ?? 0;
					let clipEndSec = narrate?.clip?.endSec ?? clipStartSec;
					if (words.length > 0 && !(clipEndSec > clipStartSec)) {
						clipStartSec = words[0]!.start;
						clipEndSec = words[words.length - 1]!.end;
					}
					let timeOffset = 0;
					if (words.length === 0) {
						const spoken = spokenMediaClips(project);
						for (const media of spoken) {
							try {
								const stt = await transcribeVideo(media.url);
								if (stt.length === 0) continue;
								words = stt.map((w) => ({
									text: w.text,
									start: w.start,
									end: w.end,
								}));
								clipStartSec = 0;
								clipEndSec = media.duration;
								timeOffset = media.startTime;
								break;
							} catch (err) {
								console.warn(
									"[generate] karaoke transcribe failed (non-fatal):",
									err,
								);
							}
						}
					}
					if (words.length === 0) {
						const spoken = spokenMediaClips(project);
						const hasGeneratedVoice = (project.timeline?.tracks ?? []).some(
							(track) =>
								track.type === "audio" && (track.clips ?? []).length > 0,
						);
						const script =
							narrate?.clip?.text ||
							(hasGeneratedVoice
								? narrate?.values.AI_VOICEOVER || narrate?.values.BODY || ""
								: "");
						const media = spoken[0];
						const duration =
							media?.duration ??
							Math.max(
								0,
								(narrate?.clip?.endSec ?? 0) - (narrate?.clip?.startSec ?? 0),
							);
						if (script && duration > 0) {
							words = wordsFromScript(script, 0, duration);
							clipStartSec = 0;
							clipEndSec = duration;
							timeOffset = media?.startTime ?? 0;
						}
					}
					if (words.length > 0 && clipEndSec > clipStartSec) {
						try {
							const { addSubtitlesToProject } = await import(
								"@/lib/editor/automation"
							);
							await addSubtitlesToProject({
								words,
								clipStartSec,
								clipEndSec,
								animationStyle: karaoke.animationStyle,
								captionStyle: buildCaptionStyleFromSettings(karaoke),
								timeOffset,
							});
						} catch (err) {
							console.warn(
								"[generate] karaoke captions failed (non-fatal):",
								err,
							);
						}
					}
				}
			}

			const dims = ratios.find((r) => r.id === ratioId);
			let width = dims?.width;
			let height = dims?.height;
			if (!width || !height) {
				const { useProjectStore } = await import(
					"@/packages/actioneditor-editor/stores/project-store"
				);
				const settings = useProjectStore.getState().project?.settings;
				width = settings?.width ?? 1080;
				height = settings?.height ?? 1920;
			}

			// The exporter draws text with the canvas font API, which only has the
			// faces the page fetched. Fetch every family the project names first,
			// or the render comes out in the browser's default serif.
			await ensureProjectFonts(karaoke, onPhase);

			// What the render gate holds the file to: sound is due when the timeline
			// carries an audio clip (narration, music) — footage sound is the
			// caller's to say, since a muted b-roll video is not a mistake.
			const { useProjectStore: projectStoreForGate } = await import(
				"@/packages/actioneditor-editor/stores/project-store"
			);
			const gateProject = projectStoreForGate.getState().project;
			const audioOnTimeline = (gateProject?.timeline?.tracks ?? []).some(
				(track) => track.type === "audio" && (track.clips ?? []).some((c) => (c.duration ?? 0) > 0.2),
			);
			const frameRate = gateProject?.settings?.frameRate || 30;

			onPhase("Rendering…");
			// The render is the heaviest thing a tab does: it waits for a generation
			// or transcription to finish and blocks new ones (and model downloads)
			// while it encodes.
			const { runExclusive } = await import("@/lib/browser-ai/work-gate");
			const exported = await runExclusive("render", { priority: "interactive", label: "video export" }, () =>
				exportWithFallback(width, height, {
					format: "mp4",
					codec: "h264",
					loudness: SOCIAL_LOUDNESS,
					onProgress: (phase, pct) => onPhase(`${phase} ${Math.round(pct)}%`),
				}),
			);
			const frames = exported.stats?.framesRendered ?? 0;
			return {
				...exported,
				audioOnTimeline,
				spoken: gateProject ? wordsInCaptions(gateProject) : null,
				// The length the exporter says it encoded; the file is held to it.
				// Frames over the rate they were written at: a 60 fps project over
				// two minutes is encoded at 30, and dividing by 60 halved the length
				// and failed a good render on length_mismatch.
				renderedSec:
					exported.videoDurationSec > 0
						? exported.videoDurationSec
						: frames > 0
							? frames / (exported.effectiveFrameRate || frameRate)
							: null,
			};
		},
		[fullCtx, ratios, agentKaraoke, agentNarrateSlides, musicBed, transcribeVideo],
	);

	/**
	 * Render a created template, check the file, and upload it GHL-first,
	 * returning the hosted URL and what the check measured.
	 *
	 * The check (lib/render/gate.ts) runs on the exported blob before the upload:
	 * a render that came out black, silent, or shorter than its clip throws a
	 * RenderGateError, so it is neither uploaded nor queued and the job's
	 * errors[] says why.
	 *
	 * The render puts the instance in the store the open editor saves from, so it
	 * holds the generation lock: without it the autosave tick wrote the instance
	 * over the open master, and the editor stayed on the instance afterwards. The
	 * lock is per render, not per run, because a run's reframe step takes it too
	 * and it is not re-entrant. The upload needs only the blob, so the editor is
	 * back before it starts.
	 */
	const renderAndUpload = useCallback(
		async (
			templateId: string,
			ratioId: string | undefined,
			onPhase: (msg: string) => void,
			narrate?: Parameters<typeof renderInStore>[3],
			expect?: Pick<RenderExpectations, "clipSpanSec" | "footageSec" | "expectsFootage" | "expectsAudio"> & Pick<RenderCheckRecord, "footageGaps">,
		): Promise<{ videoUrl: string; check: RenderCheckRecord; size: ProducedSize; fontsMissing: string[]; spoken: ReturnType<typeof wordsInCaptions>; blob?: Blob }> => {
			if (!fullCtx) throw new Error("No editor context available for rendering");
			const exported = await withGenerationLock(
				() => renderInStore(templateId, ratioId, onPhase, narrate),
				{ onWaiting: () => onPhase("Waiting for another generation to finish…") },
			);

			onPhase("Checking the render…");
			const { probeRenderedVideo } = await import("@/lib/render/probe");
			const probe = await probeRenderedVideo(exported.blob);
			const expectations: RenderExpectations = {
				timelineSec: exported.renderedSec,
				clipSpanSec: expect?.clipSpanSec ?? null,
				footageSec: expect?.footageSec ?? null,
				expectsFootage: expect?.expectsFootage === true,
				expectsAudio: expect?.expectsAudio === true || exported.audioOnTimeline,
			};
			const verdict = renderGateVerdict(probe, expectations);
			const check: RenderCheckRecord = {
				pass: verdict.pass,
				durationSec: verdict.durationSec,
				timelineSec: expectations.timelineSec ?? null,
				clipSpanSec: expectations.clipSpanSec ?? null,
				footageSec: expectations.footageSec ?? null,
				expectsFootage: expectations.expectsFootage === true,
				expectsAudio: expectations.expectsAudio === true,
				blackFraction: verdict.blackFraction,
				hasAudioTrack: probe.audio ? probe.audio.hasTrack : null,
				audioPeak: probe.audio?.peak ?? null,
				issues: verdict.issues.map((i) => i.message),
				...(expect?.footageGaps?.length ? { footageGaps: expect.footageGaps } : {}),
				checkedAt: new Date().toISOString(),
			};
			if (!verdict.pass) {
				console.warn("[generate] render gate refused the render:", check);
				// Black because the clip was over long before its place was: say that, not only that it is black.
				const why = check.footageGaps && verdict.issues.some((i) => i.code === "black") ? `. ${footageGapWarning(check.footageGaps, false)}` : "";
				throw new RenderGateError(`${renderGateMessage(verdict)}${why}`, verdict);
			}

			// A guest has nowhere to upload to: the file stays in this browser and
			// becomes a post on this device.
			if (guest) {
				return {
					videoUrl: URL.createObjectURL(exported.blob),
					blob: exported.blob,
					check,
					size: producedSize(exported),
					fontsMissing: exported.fontsMissing ?? [],
					spoken: exported.spoken,
				};
			}
			let videoUrl = "";
			await exportAndUpload({
				exportBlob: exported.blob,
				format: "mp4",
				templateId,
				context: fullCtx,
				onProgress: (s) => {
					if (s.phase) onPhase(s.phase);
					if (s.fileUrl) videoUrl = s.fileUrl;
				},
			});
			if (!videoUrl) throw new Error("Upload finished but returned no URL");
			// The export names the fonts it drew in a fallback; the row keeps them.
			return { videoUrl, check, size: producedSize(exported), fontsMissing: exported.fontsMissing ?? [], spoken: exported.spoken };
		},
		[fullCtx, renderInStore, guest],
	);

	const postRowWebhook = useCallback(
		async (
			videos: RenderedVideoResult[],
			cfg: ApiExportConfig,
			group: { id: string; name: string },
		): Promise<void> => {
			if (!cfg.enabled || !cfg.endpointUrl || videos.length === 0) return;
			const payload = buildRowWebhookPayload({
				fields: cfg.fields,
				videos,
				pipelineName,
				groupId: group.id,
				groupName: group.name,
			});
			if (cfg.useServerProxy) {
				await fetch("/api/pipeline-webhook-forward", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify({ endpointUrl: cfg.endpointUrl, payload }),
				});
			} else {
				await fetch(cfg.endpointUrl, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(payload),
				});
			}
		},
		[pipelineName],
	);

	/**
	 * Add a rendered video to the pipeline review queue (status "reviewing") so
	 * it becomes a selectable clip in the Publish tab, with a transcript on
	 * `social_meta` so copy can be generated from it later.
	 */
	const addToReviewQueue = useCallback(
		async (
			r: RenderedVideoResult,
			queued: boolean,
		): Promise<{ queueItemId?: string; durationSec: number }> => {
			if (!pipelineId) return { durationSec: 0 };
			if (deviceQueue) {
				const measuredSec = r.renderCheck?.durationSec;
				const durationSec = measuredSec != null && measuredSec > 0 ? Math.round(measuredSec * 100) / 100 : 0;
				const { dropRenderedInstance, saveRenderedPost } = await import("../../services/guest-generate");
				const queueItemId = await saveRenderedPost({
					pipelineId,
					groupId: r.groupId,
					masterTemplateId: r.masterTemplateId,
					instanceTemplateId: r.templateId,
					ratioId: r.ratioId,
					label: r.jobLabel,
					values: r.values,
					...(r.videoBlob ? { video: r.videoBlob } : { videoUrl: r.videoUrl }),
					durationSec,
					width: r.width,
					height: r.height,
					footageGaps: r.renderCheck?.footageGaps,
				});
				// The instance was only for this render; the post holds the video.
				if (isLocalTemplateId(r.templateId)) await dropRenderedInstance(r.templateId);
				return { queueItemId, durationSec };
			}
			const transcriptKey = jobTranscriptKey(r.groupId ?? "", r.jobIndex);
			let entry = transcriptsRef.current.get(transcriptKey);
			// A file with no sound track has no words: asking for them failed there, and queued a
			// transcript job that failed too (2026-12-25).
			if (!entry && r.renderCheck?.hasAudioTrack === false) entry = { words: [], text: "" };
			if (!entry) {
				try {
					setStatus(`${r.jobLabel}: Transcribing for social copy…`);
					const words = await transcribeVideo(r.videoUrl);
					const text = words
						.map((w) => w.text)
						.join(" ")
						.replace(/\s+/g, " ")
						.trim();
					entry = { words, text };
					transcriptsRef.current.set(transcriptKey, entry);
				} catch {
					entry = { words: [], text: "" };
				}
			}
			// The file's own length. The last transcript word used to stand in, and
			// Whisper on a silent track returns a stray "you" at any timestamp: the
			// 2026-11-08 QA render reported 26.12 s for a 13.07 s file.
			const measured = r.renderCheck?.durationSec;
			const durationSec =
				measured != null && measured > 0
					? Math.round(measured * 100) / 100
					: entry.words.length > 0
						? entry.words[entry.words.length - 1].end
						: 0;
			const res = await fetch("/api/pipeline-queue", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					pipelineId,
					status: "reviewing",
					// No job ends after a press of Generate: the save starts what follows, where the pipeline posts by itself.
					...(queued ? {} : { followUp: true }),
					sourceVideoUrl: r.videoUrl,
					sourceVideoName: pipelineName || "Bulk Generate",
					trimmedVideoUrl: r.videoUrl,
					startSec: 0,
					endSec: durationSec,
					clipTitle: r.jobLabel,
					suggestedPlatform: "all",
					templateId: r.templateId || undefined,
					socialMeta: {
						transcript: entry.text,
						generation_words: entry.words,
						source: "bulk-generate",
						row_index: r.jobIndex - 1,
						...(r.ratioId ? { reframe_ratio: r.ratioId } : {}),
						...(r.sourceRef ? { source_ref: r.sourceRef } : {}),
						...(r.clipId ? { clip_id: r.clipId } : {}),
						...(r.genStartSec != null ? { gen_start_sec: r.genStartSec } : {}),
						...(r.genEndSec != null ? { gen_end_sec: r.genEndSec } : {}),
						...(r.groupId ? { group_id: r.groupId } : {}),
						...(r.renderCheck ? { render_check: r.renderCheck } : {}),
					},
				}),
			});
			if (!res.ok) {
				const j = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(j.error || `Queue insert failed (${res.status})`);
			}
			const body = (await res.json().catch(() => null)) as {
				item?: { id?: string };
			} | null;
			await keepStill(body?.item?.id, r.videoUrl);
			return { queueItemId: body?.item?.id, durationSec };
		},
		[pipelineId, pipelineName, transcribeVideo, deviceQueue],
	);

	/** Measure a media URL so a `length: "source"` clip resolves against it. */
	const measureDuration = useCallback(async (url: string): Promise<number | undefined> => {
		if (typeof document === "undefined") return undefined;
		return new Promise((resolve) => {
			const el = document.createElement("video");
			el.preload = "metadata";
			el.muted = true;
			const done = (value?: number) => {
				el.removeAttribute("src");
				el.load();
				resolve(value);
			};
			// A CDN that stalls must not hold the whole run; the clip falls back to
			// its authored length, which is exactly what an unmeasurable source means.
			const timer = setTimeout(() => done(undefined), 15_000);
			el.onloadedmetadata = () => {
				clearTimeout(timer);
				done(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined);
			};
			el.onerror = () => {
				clearTimeout(timer);
				done(undefined);
			};
			el.src = url;
		});
	}, []);

	const run = useCallback(
		async (
			range?: GenerateRunRequest,
			report?: McpProgress,
		): Promise<ProducedVideo[]> => {
			lastPlannedRef.current = 0;
			// Only for the caller: the page itself is showing the run that is going on.
			if (generating) {
				lastErrorsRef.current = ["Another run of this pipeline is going on in this page, so this one was not started. Run it again when that one ends."];
				return [];
			}
			if (!ctx) {
				const notOpen = "Open a template in the editor first";
				setErrors([notOpen]);
				lastErrorsRef.current = [notOpen];
				return [];
			}
			// What the caller read just now, else what this page holds.
			const clipsNow = range?.stored?.liked.clips ?? likedClips;
			const agentNow = range?.stored?.agent;
			if (!isWebCodecsSupported()) {
				setErrors([WEBCODECS_UNSUPPORTED_MESSAGE]);
				lastErrorsRef.current = [WEBCODECS_UNSUPPORTED_MESSAGE];
				return [];
			}
			const normalized = normalizeBulkGenerate(config);
			const focused = selectedGroup(normalized);
			const mergeDataFor = (group: TemplateGroup): MergeData => {
				const imports = group.mergeImports ?? [];
				if (range?.importIds && range.importIds.length > 0 && imports.length > 0) {
					return composeMergeDataForIds(imports, range.importIds);
				}
				if (imports.length > 0) {
					return group.mergeData ?? composeMergeData(imports);
				}
				if (group.id === focused.id) {
					const storeData = useMergeDataStore.getState().data;
					return storeData ?? group.mergeData ?? mergeData ?? { rows: [] };
				}
				return group.mergeData ?? { rows: [] };
			};

			type GroupTarget = {
				group: TemplateGroup;
				templatesByRatio: Record<string, string>;
				targetRatios: RatioOutput[];
				mergeData: MergeData;
				jobRange?: { from: number; to: number };
			};

			const jobRange =
				range?.from != null && range?.to != null
					? { from: range.from, to: range.to }
					: undefined;

			const targets: GroupTarget[] = [];
			if (range?.slots && range.slots.length > 0) {
				const slotSet = new Set(
					range.slots.map((s) => slotKey(s.groupId, s.ratioId)),
				);
				for (const group of orderedGroups(normalized.groups ?? [])) {
					const ratioIds = selectedRatioIdsForGroup(slotSet, group.id);
					const templatesByRatio = pickTemplatesByRatio(
						group.templatesByRatio ?? {},
						ratioIds,
					);
					if (Object.keys(templatesByRatio).length === 0) continue;
					targets.push({
						group,
						templatesByRatio,
						targetRatios: ratiosForIds(ratios, Object.keys(templatesByRatio)),
						mergeData: clipSrcForSlots(mergeDataFor(group), range.slots, group.id),
					});
				}
			} else {
				if (isFolder(focused)) {
					const folderErr = folderGenerateError(
						normalized.groups ?? [],
						focused.id,
					);
					if (folderErr) {
						setErrors([folderErr]);
						lastErrorsRef.current = [folderErr];
						return [];
					}
				}
				const runGroups = isFolder(focused)
					? flattenVideosInTreeOrder(normalized.groups ?? [], focused.id)
					: [focused];
				if (runGroups.length === 0) {
					setErrors(["Assign a template on the selected group."]);
					lastErrorsRef.current = ["Assign a template on the selected group."];
					return [];
				}
				for (const runGroup of runGroups) {
					const templatesByRatio = runGroup.templatesByRatio ?? {};
					const assignedIds = Object.keys(templatesByRatio).filter((id) =>
						templatesByRatio[id]?.trim(),
					);
					const targetRatios =
						assignedIds.length > 0
							? ratiosForIds(ratios, assignedIds)
							: ratios.length > 0
								? ratios
								: [];
					targets.push({
						group: runGroup,
						templatesByRatio,
						targetRatios,
						mergeData: mergeDataFor(runGroup),
						jobRange,
					});
				}
			}

			// A run that names slots and finds none of their groups here used to end
			// as "Generated 0 videos" with no error.
			if (targets.length === 0) {
				const none = "None of the groups chosen for this run has a template assigned on this page.";
				setErrors([none]);
				lastErrorsRef.current = [none];
				return [];
			}

			const produced: ProducedVideo[] = [];
			const runErrors: string[] = [];
			const pendingByJob = new Map<string, RenderedVideoResult[]>();
			const expectedByJob = new Map<string, number>();

			// A run can be silent for minutes per job, so the relay gets a heartbeat
			// that re-sends the last phase — without it the job looks stale even
			// though the tab is working.
			let lastPhase = "prepare";
			let lastMessage = "";
			let lastPct = 0;
			const emit = (phase: string, message: string, pct?: number) => {
				lastPhase = phase;
				lastMessage = message;
				if (pct !== undefined) lastPct = pct;
				report?.({ phase, message, progress: pct ?? lastPct });
			};
			// Outputs rendered (or failed) so far, across every group: the progress
			// field follows the reframe and export percentages through them. It
			// used to stay at 0 while the message said "Rendering footage 90%".
			let outputsDone = 0;
			let progressTotal = 1;
			const stagePct = (stage: "reframe" | "render", message: string): number | undefined => {
				const pct = phasePercent(message);
				return pct == null
					? undefined
					: Math.max(lastPct, runProgressPercent(outputsDone, progressTotal, stage, pct));
			};
			const heartbeat = setInterval(
				() => report?.({ phase: lastPhase, message: lastMessage, progress: lastPct }),
				20_000,
			);

			setGenerating(true);
			setErrors([]);
			setResults([]);
			setCreatedTemplates([]);
			setStatus(null);
			setProgress(null);
			transcriptsRef.current = new Map();
			lastErrorsRef.current = [];
			lastFramingRef.current = [];

			try {
				// The run renders each template as saved, so the one this page holds
				// is saved before anything reads it (save-before-generate.ts).
				const { saveBeforeGenerate } = await import("./save-before-generate");
				const notSaved = await saveBeforeGenerate({
					templateIds: targets.flatMap((t) => Object.values(t.templatesByRatio)),
					// The user's other pages holding these templates save first too.
					run: { pipelineId, groupId: focused.id, slots: range?.slots, importIds: range?.importIds },
					onStatus: (msg) => {
						setStatus(msg);
						emit("prepare", msg);
					},
				});
				if (notSaved) throw new Error(notSaved);
				const palette = await Promise.all(
					toGenerateClips(clipsNow).map(async (clip) => {
						const sourceUrl = await resolveLikedClipSourceUrl(clip);
						// Stretches joined in from other files play from their own URLs.
						const spans = clip.spans
							? await Promise.all(
									clip.spans.map(async (span) => {
										if (!spanHasOwnFile(span)) return span;
										const url = await resolveLikedClipSourceUrl(span);
										return url ? { ...span, sourceUrl: url } : span;
									}),
								)
							: undefined;
						return { ...clip, ...(sourceUrl ? { sourceUrl } : {}), ...(spans ? { spans } : {}) };
					}),
				);

				const clipMatchOf = (t: GroupTarget) =>
					t.group.clipMatch ?? (t.group.id === focused.id ? config.clipMatch : undefined);
				const unread = range?.stored?.liked.unread;
				if (unread && targets.some((t) => runNeedsClipList(t.mergeData, clipMatchOf(t), mergeLikedClipsWithRows(palette, t.mergeData)))) {
					throw new Error(clipsUnreadReason(unread));
				}
				const rowsByGroup: number[] = [];
				const groupTotals = targets.map((t) => {
					const clips = mergeLikedClipsWithRows(palette, t.mergeData);
					const jobsForGroup = expandGenerateJobs(t.mergeData, clipMatchOf(t), clips);
					rowsByGroup.push(jobsForGroup.length);
					const from = t.jobRange?.from ?? 1;
					const to = t.jobRange?.to ?? jobsForGroup.length;
					const jobSlice =
						jobsForGroup.length === 0
							? 0
							: Math.max(0, Math.min(jobsForGroup.length, to) - Math.max(1, from) + 1);
					return jobSlice * Math.max(1, t.targetRatios.length);
				});
				const grandTotal = groupTotals.reduce((a, b) => a + b, 0);
				progressTotal = Math.max(1, grandTotal);
				lastPlannedRef.current = grandTotal;
				if (grandTotal === 0) {
					const match = clipMatchOf(targets[0]);
					throw new Error(
						emptyRunReason({
							perClip: match?.expand === "clips×rows",
							rows: rowsByGroup[0],
							range: targets[0].jobRange,
							chosen: match?.clipIds,
							liked: palette,
							sources: range?.stored?.liked,
						}),
					);
				}
				let finishedOffset = 0;

				for (let i = 0; i < targets.length; i++) {
					const target = targets[i];
					const {
						group,
						templatesByRatio,
						targetRatios,
						mergeData: groupMerge,
						jobRange: groupRange,
					} = target;
					const ratioIds = targetRatios.map((r) => r.id);
					const webhookCfg = resolveRowApiExport(group.apiExport, config.apiExport);
					const groupClips = mergeLikedClipsWithRows(palette, groupMerge);
					const onDevice =
						guest || Object.values(templatesByRatio).some((id) => isLocalTemplateId(id));
					const deviceStore = onDevice
						? (await import("../../services/guest-generate")).deviceTemplateStore
						: undefined;
					const result = await runMergeGenerate({
						context: {
							templatesApiBase: ctx.templatesApiBase,
							templatesApiQuery: ctx.templatesApiQuery,
							...(deviceStore ? { templateStore: deviceStore } : {}),
						},
						templatesByRatio,
						ratios: targetRatios,
						mergeData: groupMerge,
						clipMatch: clipMatchOf(target),
						likedClips: groupClips,
						onRowAiUpdated: (row) => {
							useMergeDataStore.getState().patchRow(row.id, row);
							onPersistRow?.(group.id, row);
						},
						baseName: pipelineName || "Bulk Generate",
						pipelineId,
						groupId: group.id,
						jobRange: groupRange,
						measureDuration,
						keepsLength: groupWantsSlideNarration(group, range?.narrateSlides ?? agentNow?.narrateSlides ?? agentNarrateSlides),
						reframeClip: fullCtx
							? async ({ sourceUrl, startSec, endSec, provider, fileId }) => {
									// The Claude artifact: a file on this computer is saved with a blob: address from the
									// visit it was added in, which is gone after a reload. Read it afresh by its id.
									let liveUrl = sourceUrl;
									if (provider === "Local" && fileId) {
										const { isClaudeArtifact } = await import("@/lib/llm/backends/claude-plan-backend");
										if (isClaudeArtifact()) {
											const { localSourceUrl } = await import("../../services/local-sources");
											liveUrl = (await localSourceUrl(fileId)) ?? sourceUrl;
										}
									}
									const r = await reframeClipToRatios({
										sourceVideoUrl: liveUrl,
										videoName: "clip.mp4",
										startSec,
										endSec,
										sourceProvider: provider,
										sourceFileId: fileId,
										reframe,
										ratios: targetRatios,
										context: fullCtx,
										onPhase: (msg) => {
											setStatus(msg);
											emit("reframe", msg, stagePct("reframe", msg));
										},
									});
									for (const f of r.framing) {
										lastFramingRef.current.push(
											`${startSec.toFixed(1)}–${endSec.toFixed(1)} s, ${describeFraming(f)}`,
										);
									}
									return { urlsByRatio: r.urlsByRatio, durationSec: r.durationSec };
								}
							: undefined,
						onStatus: (msg) => {
							setStatus(msg);
							if (msg) emit("prepare", msg);
						},
						onProgress: (done, _total) => {
							const overallDone = finishedOffset + done;
							const total = Math.max(grandTotal, overallDone);
							progressTotal = Math.max(progressTotal, total);
							setProgress({ done: overallDone, total });
							// A template is created before it renders, so "created" is
							// not "done": the percentage counts rendered outputs.
							emit(
								"render",
								`Created ${overallDone}/${total}`,
								Math.max(lastPct, Math.min(99, Math.round((outputsDone / Math.max(1, total)) * 100))),
							);
						},
						onOutputCreated: async ({ job, ratioId, templateId, values, footageSec, footageGaps }) => {
							const label = `${job.label} · ${ratioId}`;
							setCreatedTemplates((prev) => [...prev, { id: templateId, label }]);
							const clipSpan =
								job.clip && job.clip.endSec != null && job.clip.startSec != null
									? job.clip.endSec - job.clip.startSec
									: undefined;
							try {
								const { videoUrl, check, size, fontsMissing, spoken, blob } = await renderAndUpload(
									templateId,
									ratioId,
									(msg) => {
										setStatus(`${label}: ${msg}`);
										emit("render", `${label}: ${msg}`, stagePct("render", msg));
									},
									{
										group,
										values,
										narrateSlides: range?.narrateSlides ?? agentNow?.narrateSlides,
										voiceId: range?.voiceId,
										voice: range?.voice,
										requirePictures: range?.requirePictures,
										karaoke: agentNow?.karaoke ?? agentKaraoke,
										musicBed: agentNow?.musicBed,
										clip: job.clip,
									},
									{
										// A clip idea brings footage with sound; the file is held
										// to the clip's span, or the slot the template cuts it to.
										clipSpanSec: clipSpan != null && clipSpan > 0 ? clipSpan : null,
										footageSec: footageSec ?? null,
										expectsFootage: !!job.clip,
										expectsAudio: !!job.clip,
										footageGaps,
									},
								);
								const rendered: RenderedVideoResult = {
									jobIndex: job.index,
									jobLabel: label,
									groupId: group.id,
									ratioId,
									templateId,
									videoUrl,
									values,
									...(job.clip
										? {
												genStartSec: job.clip.startSec,
												genEndSec: job.clip.endSec,
												clipId: job.clip.id,
											}
										: {}),
									renderCheck: check,
									...(fontsMissing.length > 0 ? { fontsMissing } : {}),
									...(blob ? { videoBlob: blob } : {}),
									...(templatesByRatio[ratioId] ? { masterTemplateId: templatesByRatio[ratioId] } : {}),
									...(size.width ? { width: size.width } : {}),
									...(size.height ? { height: size.height } : {}),
								};
								setResults((prev) => [...prev, rendered]);

								const mapKey = jobTranscriptKey(group.id, job.index);
								if (spoken) transcriptsRef.current.set(mapKey, { words: spoken, text: spoken.map((w) => w.text).join(" ") });
								const expected =
									expectedByJob.get(mapKey) ??
									expectedRatioCountForRow(templatesByRatio, job.row, ratioIds);
								expectedByJob.set(mapKey, expected);
								const bucket = [
									...(pendingByJob.get(mapKey) ?? []),
									rendered,
								];
								pendingByJob.set(mapKey, bucket);
								// A guest's API endpoint call would go through our forwarder, which needs an account.
								if (webhookCfg && !guest && expected > 0 && bucket.length >= expected) {
									try {
										await postRowWebhook(bucket, webhookCfg, group);
									} catch (err) {
										runErrors.push(
											`Webhook ${job.label}: ${err instanceof Error ? err.message : String(err)}`,
										);
									}
								}
								try {
									const q = await addToReviewQueue(rendered, range?.queued === true);
									produced.push({
										title: label,
										videoUrl,
										templateId,
										ratioId,
										queueItemId: q.queueItemId,
										durationSec:
											check.durationSec != null
												? Math.round(check.durationSec * 100) / 100
												: q.durationSec,
										...size,
										...(fontsMissing.length > 0
											? { fontsMissing, fontsWarning: fontsMissingWarning(fontsMissing) }
											: {}),
										...(footageGaps?.length ? { footageGaps, footageWarning: footageGapWarning(footageGaps) } : {}),
									});
									emit(
										"queued",
										deviceQueue
											? `Saved ${label} to To review on this device`
											: `Added ${label} to the review queue`,
									);
								} catch (err) {
									runErrors.push(
										`Review queue ${label}: ${err instanceof Error ? err.message : String(err)}`,
									);
								}
							} catch (err) {
								runErrors.push(
									`Render ${label}: ${err instanceof Error ? err.message : String(err)}`,
								);
								emit(
									"error",
									err instanceof RenderGateError
										? `Failed ${label}: ${err.message}`
										: `Failed ${label}`,
								);
							} finally {
								outputsDone++;
							}
						},
					});
					runErrors.push(...result.errors.map((e) => `${e.job}: ${e.message}`));
					finishedOffset += groupTotals[i] ?? 0;
				}

				setErrors(runErrors);
				lastErrorsRef.current = runErrors;
				emit(
					"done",
					runErrors.length > 0
						? `Finished with ${runErrors.length} issue${runErrors.length === 1 ? "" : "s"} (${produced.length} video${produced.length === 1 ? "" : "s"})`
						: `Generated ${produced.length} video${produced.length === 1 ? "" : "s"} into the review queue`,
					100,
				);
			} catch (err) {
				// A missing ratio template is a setup problem, not a render failure, so
				// it reads as its own sentence rather than being buried per job.
				const msg =
					err instanceof MissingRatioTemplateError
						? err.message
						: err instanceof Error
							? err.message
							: String(err);
				setErrors([msg, ...runErrors]);
				lastErrorsRef.current = [msg, ...runErrors];
				emit("error", msg);
			} finally {
				clearInterval(heartbeat);
				setGenerating(false);
				setStatus(null);
			}
			return produced;
		},
		[
			ctx,
			fullCtx,
			generating,
			config,
			mergeData,
			likedClips,
			pipelineName,
			pipelineId,
			ratios,
			reframe,
			agentNarrateSlides,
			measureDuration,
			renderAndUpload,
			postRowWebhook,
			addToReviewQueue,
			onPersistRow,
			guest,
			deviceQueue,
		],
	);

	return {
		generating,
		progress,
		status,
		results,
		createdTemplates,
		errors,
		jobs,
		run,
		lastErrors: () => lastErrorsRef.current,
		lastFraming: () => lastFramingRef.current,
		lastPlanned: () => lastPlannedRef.current,
	};
}
