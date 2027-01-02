/**
 * video-template/generate-video-template.ts — Orchestrate AI video template
 * generation end to end.
 *
 * Mirrors the shape and guarantees of lib/clip/auto-pipeline.ts: serialized via
 * withGenerationLock, adaptive export via export-strategy, results uploaded and
 * finalized into pipeline_queue so they appear in the Review column with social
 * metadata. Unlike the clip pipeline there's no source video — slides are
 * synthesized from text/images/PDF.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { withGenerationLock } from "../editor/generation-queue";
import { resetRun, exportWithFallback } from "../render/export-strategy";
import { SOCIAL_LOUDNESS, saveProjectAsTemplate, waitForEditorReady } from "../editor/automation";
import { exportAndUpload, type ExportProgress } from "../editor/export-bridge";
import {
	claimClip,
	finalizeClaim,
	releaseClaim,
	startClaimHeartbeat,
	computeClipKey,
	sourceKeyFor,
	getDeviceId,
} from "../clip/claim";
import type { GenerateSocialMetaOptions } from "../social/meta-llm";
import type { SubtitleSettings } from "../caption/subtitle-builder";

import { ingestSourceContent, type SelectedSourceFile } from "./ingest-content";
import { PdfRagIndex } from "./pdf-rag";
import { resolveTheme } from "./themes";
import { flattenScenes } from "@/lib/template/components/expand-slideshow";
import { compileScene } from "@/lib/template/components/recipes";
import type { AtomicScene, ComponentRatio } from "@/lib/template/components/types";
import { COMPONENT_RATIOS } from "@/lib/template/components/types";
import { insertTemplateComponent } from "@/packages/actioneditor-editor/editor/insert-template-component";
import { ensureTTSLoaded, generateTTS, type GenerateTTSOptions } from "../editor/service-bridge";
import { elapsedLabel, withHeartbeat } from "./heartbeat";
import { keywordTags, truncateAtWord } from "../social/copy-text";

/** How often a narration step repeats its progress line while it waits on the voice. */
const NARRATION_HEARTBEAT_MS = 15_000;
import { type BuildSlidesResult } from "./build-slides-into-editor";
import type {
	VideoTemplateSettings,
	VideoTemplateProgress,
	PlannedSlide,
	IngestedContent,
	ResolvedTheme,
} from "./types";

// ─── Options / result ────────────────────────────────────────────────────────

export interface GenerateVideoTemplateOptions {
	/** Topic / prompt that anchors the deck. */
	topic: string;
	/** Selected source files (images / PDFs / text) from Source Content. */
	files: SelectedSourceFile[];
	/** Optional pasted free-form content. */
	pastedText?: string;
	settings: VideoTemplateSettings;
	subtitleSettings?: SubtitleSettings;
	pipelineId?: string;
	context: MediaEditorContext;
	sourceProvider?: string;
	sourceFileId?: string;
	aiSettings?: GenerateSocialMetaOptions["aiSettings"];
	requiredTextRules?: GenerateSocialMetaOptions["requiredTextRules"];
	targetPlatforms?: string[];
	/** Aspect ratio is pulled from the pipeline's Reframe target ratios. */
	reframeTargetRatios?: string[];
	onProgress: (info: VideoTemplateProgress) => void;
	signal?: AbortSignal;
}

export interface GenerateVideoTemplateResult {
	ok: boolean;
	templateId?: string;
	queueItemId?: string;
	videoUrl?: string;
	error?: string;
}

// ─── Dimensions ──────────────────────────────────────────────────────────────

/** Map a ratio id (shared with the Reframe presets) to pixel dimensions. */
function asComponentRatio(id: string): ComponentRatio {
	return (COMPONENT_RATIOS as readonly string[]).includes(id)
		? (id as ComponentRatio)
		: "9:16";
}

function atomicToPlannedSlide(scene: AtomicScene): PlannedSlide {
	const title = String(
		scene.values.TITLE ?? scene.values.QUOTE ?? scene.values.STAT ?? "",
	);
	const rawBody = scene.values.BODY ?? scene.values.SUBTITLE ?? scene.values.CTA ?? "";
	const body = Array.isArray(rawBody) ? rawBody.join("\n") : String(rawBody);
	const media = scene.values.MEDIA ?? scene.values.CLIP_SRC;
	const imageUrl = Array.isArray(media) ? media[0] : media ? String(media) : undefined;
	return {
		kind: scene.kind === "title" ? "title" : scene.kind === "cta" ? "outro" : "content",
		heading: title,
		body,
		narration: [title, body].filter(Boolean).join(". "),
		imageUrl,
		layout: scene.kind === "title" ? "title" : scene.kind === "cta" ? "outro" : "centered",
	};
}

function dimsForRatio(ratio: string): { width: number; height: number } {
	switch (ratio) {
		case "1:1":
			return { width: 1080, height: 1080 };
		case "16:9":
			return { width: 1920, height: 1080 };
		case "4:5":
			return { width: 1080, height: 1350 };
		case "4:3":
			return { width: 1440, height: 1080 };
		case "21:9":
			return { width: 2520, height: 1080 };
		default:
			return { width: 1080, height: 1920 };
	}
}

// ─── Fallback social meta ────────────────────────────────────────────────────

function buildFallbackSocialMeta(topic: string, slides: PlannedSlide[]): Record<string, unknown> {
	const title = topic || "AI Video";
	const description = truncateAtWord(slides.find((s) => s.kind === "content")?.body ?? "", 200) || title;
	// Topic keywords of the slides (no stopwords), not the title split into words.
	const tags = keywordTags(`${title} ${slides.map((s) => `${s.heading ?? ""} ${s.body ?? ""}`).join(" ")}`, 5);
	const version = () => ({ title, description, tags, call_to_action: "Follow for more" });
	const allPlatforms = ["facebook", "instagram", "youtube", "tiktok", "linkedin", "pinterest", "google_business"];
	const platforms = allPlatforms.map((p) => ({ platform: p, versions: [version()], ...version() }));
	return {
		platforms,
		platform_settings: {
			facebook: { type: "reel" },
			instagram: { type: "reel" },
			youtube: { title, privacyStatus: "public" },
			linkedin: { visibility: "PUBLIC" },
			pinterest: { title },
			google_business: { topicType: "STANDARD" },
			tiktok: { privacyLevel: "PUBLIC_TO_EVERYONE" },
		},
		generated_by: "fallback",
		generated_at: new Date().toISOString(),
	};
}

// ─── Shared ingest (run once per batch) ──────────────────────────────────────

export interface PreparedSourceContent {
	content: IngestedContent;
	rag: PdfRagIndex | null;
}

/** Ingest source files + build the PDF RAG index. Shared across batched ideas. */
export async function prepareSourceContent(
	opts: GenerateVideoTemplateOptions,
	topic: string,
	progressBase = 4,
): Promise<PreparedSourceContent> {
	const { onProgress, settings } = opts;
	onProgress({ phase: "ingesting", progress: progressBase, message: "Reading source content…" });
	const content = await ingestSourceContent({
		topic,
		files: opts.files,
		pastedText: opts.pastedText,
		includePdf: settings.pdfRagEnabled,
		onProgress: (f, m) =>
			onProgress({ phase: "ingesting", progress: progressBase + Math.round(f * 6), message: m }),
	});

	let rag: PdfRagIndex | null = null;
	if (settings.pdfRagEnabled && content.pdfText) {
		rag = new PdfRagIndex();
		rag.build(content.pdfText);
	}
	return { content, rag };
}

// ─── Per-idea core (no generation lock — caller owns it) ──────────────────────

export interface BuildOneIdeaParams {
	opts: GenerateVideoTemplateOptions;
	/** Settings for THIS idea (mode mix already applied). */
	settings: VideoTemplateSettings;
	topic: string;
	content: IngestedContent;
	rag: PdfRagIndex | null;
	aspectRatio: string;
	width: number;
	height: number;
	/** Distinguishes this idea's project/title in a batch (e.g. "Avatar take"). */
	ideaLabel?: string;
	/** Maps idea-local 0..100 progress into the caller's overall progress band. */
	mapProgress?: (info: VideoTemplateProgress) => VideoTemplateProgress;
}

/** Result of {@link buildDeckIntoLiveSession} (the front half of an idea). */
export interface BuildDeckResult {
	theme: ResolvedTheme;
	slides: PlannedSlide[];
	build: BuildSlidesResult;
	projectName: string;
}

/**
 * Front half of an idea: resolve theme → plan deck → build slides into the LIVE
 * editor session. Does NOT export, claim, or finalize, so the AI chat director
 * can build into a live preview and let the user edit before committing. The
 * caller owns the generation lock.
 */
export async function buildDeckIntoLiveSession(
	params: BuildOneIdeaParams,
): Promise<BuildDeckResult> {
	const { opts, settings, topic, content, rag, width, height } = params;
	const signal = opts.signal;
	const labelSuffix = params.ideaLabel ? ` — ${params.ideaLabel}` : "";
	const projectName = `Video: ${topic}${labelSuffix}`;
	const report = (info: VideoTemplateProgress) =>
		opts.onProgress(params.mapProgress ? params.mapProgress(info) : info);

	// ── Theme ────────────────────────────────────────────────
	report({ phase: "theming", progress: 12, message: "Choosing theme…" });
	const theme = await resolveTheme(settings, topic);

	// ── Expand one implicit slideshow through the catalog ──
	report({ phase: "planning", progress: 16, message: "Planning slides…" });
	const ratio = asComponentRatio(
		opts.reframeTargetRatios?.[0] || settings.aspectRatio || "9:16",
	);
	const source = [content.topic, content.pdfText, ...content.textBlocks]
		.filter(Boolean)
		.join("\n\n");
	const images = content.images.map((img) => img.url).filter(Boolean);
	const atomic = await flattenScenes(
		[
			{
				kind: "slideshow",
				values: { SOURCE: source || topic, MEDIA: images },
				expand: {
					slideCount: settings.slideCount,
					includeTitleSlide: settings.includeTitleSlide,
					includeOutroSlide: settings.includeOutroSlide,
					tone: settings.tone,
					verbosity: settings.verbosity,
					narrationEnabled: settings.narrationEnabled,
				},
			},
		],
		ratio,
	);
	if (atomic.length === 0) {
		throw new Error("No slides could be planned from the provided content.");
	}
	const slides = atomic.map(atomicToPlannedSlide);
	void rag;

	await waitForEditorReady();
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	useProjectStore.getState().createNewProject(projectName, {
		width,
		height,
		frameRate: 30,
		sampleRate: 48000,
		channels: 2,
	});

	report({
		phase: "building",
		progress: 36,
		message: "Building slides…",
		totalSlides: atomic.length,
	});
	let cursor = 0;
	for (let i = 0; i < atomic.length; i++) {
		if (signal?.aborted) throw new Error("Cancelled");
		const scene = atomic[i];
		const compiled = compileScene(scene, ratio, { canvasHeight: height });
		await insertTemplateComponent({
			kind: scene.kind,
			values: scene.values,
			motion: scene.motion,
			atTime: cursor,
		});
		cursor += compiled.duration;
		report({
			phase: "building",
			progress: 36 + Math.round(((i + 1) / atomic.length) * 20),
			message: `Building slide ${i + 1}/${atomic.length}…`,
			slideIndex: i,
			totalSlides: atomic.length,
		});
	}

	if (settings.narrationEnabled) {
		const durations = atomic.map((s) => compileScene(s, ratio, { canvasHeight: height }).duration);
		await narrateCatalogDeck(slides, durations, settings, report, signal);
	}

	const build: BuildSlidesResult = {
		totalDuration: cursor,
		slideCount: atomic.length,
	};
	return { theme, slides, build, projectName };
}

async function spokenWordsForNarration(
	blob: Blob,
	script: string,
	start: number,
	duration: number,
): Promise<Array<{ text: string; start: number; end: number }>> {
	const { evenWords } = await import("@/lib/template/components/line-times");
	try {
		const { ensureSTTLoaded, generateSTT } = await import(
			"@/lib/editor/service-bridge"
		);
		await ensureSTTLoaded();
		// Only a Whisper that is here already: the even timing below otherwise.
		const heard = await generateSTT(blob, { download: "never" });
		const { alignScriptToTranscript } = await import("@/lib/caption/script-align");
		const aligned = alignScriptToTranscript(script, heard.words ?? []);
		if (aligned.length > 0) {
			return aligned.map((word) => ({
				text: word.text,
				start: start + word.start,
				end: start + word.end,
			}));
		}
	} catch (err) {
		console.warn(
			"[video-template] word times use the measured audio length:",
			err,
		);
	}
	return evenWords(script, start, duration);
}

async function placeSpokenLines(
	store: {
		getState: () => {
			project: { textClips?: Array<{ id: string; startTime?: number; duration?: number; text?: string }> };
			updateEngineClipTiming?: (
				clipId: string,
				timing: { startTime?: number; duration?: number },
			) => boolean;
		};
	},
	body: string,
	words: Array<{ text: string; start: number; end: number }>,
	windowStart: number,
	previousEnd: number,
	windowEnd: number,
	overlap = 0,
): Promise<void> {
	const { placeLineClips } = await import("@/lib/template/components/line-times");
	const lines = body.split(/\n/).map((line) => line.trim()).filter(Boolean);
	const { useEngineStore } = await import(
		"@/packages/actioneditor-editor/stores/engine-store"
	);
	const engine = useEngineStore.getState().getTitleEngine();
	const fromEngine = engine?.getAllTextClips() ?? [];
	const live =
		fromEngine.length > 0 ? fromEngine : (store.getState().project.textClips ?? []);
	const placed = placeLineClips(live, {
		lines,
		words,
		windowStart,
		previousEnd,
		windowEnd,
		overlap,
	});
	let applied = fromEngine.length > 0;
	for (let i = 0; i < placed.length; i++) {
		const before = live[i];
		const after = placed[i];
		if (!before?.id || !after) continue;
		if (before.startTime === after.startTime && before.duration === after.duration) continue;
		const ok = store.getState().updateEngineClipTiming?.(before.id, {
			startTime: after.startTime,
			duration: after.duration,
		});
		if (!ok) applied = false;
	}
	if (!applied) {
		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		const project = useProjectStore.getState().project;
		const byId = new Map(placed.map((clip) => [clip.id, clip]));
		const textClips = (project.textClips ?? []).map((clip) => {
			const next = byId.get(clip.id);
			if (!next) return clip;
			return {
				...clip,
				startTime: next.startTime ?? clip.startTime,
				duration: next.duration ?? clip.duration,
			};
		});
		useProjectStore.setState({ project: { ...project, textClips } });
	}
}

/** How a deck is spoken where nobody watches it being made: in a HighLevel workflow's run. */
export type DeckVoice = {
	/** Where a cloned voice speaks, when not on this device (services/studio-voice.ts). */
	speakClone?: GenerateTTSOptions["speakClone"];
	/** A voice that cannot be made throws, instead of leaving its slide silent. */
	required?: boolean;
};

export async function narrateCatalogDeck(
	slides: PlannedSlide[],
	durations: number[],
	settings: VideoTemplateSettings,
	report: (info: VideoTemplateProgress) => void,
	signal?: AbortSignal,
	subtitleSettings?: SubtitleSettings,
	/**
	 * How the slides were laid out. `overlap` is the crossfade between them:
	 * each slide starts that long before the previous one ends, so the voice
	 * windows walk the timeline the same way the deck was built.
	 */
	layout?: { overlap?: number },
	voice?: DeckVoice,
): Promise<string | undefined> {
	const overlap = Math.max(0, layout?.overlap ?? 0);
	const noVoice = (what: string, why: unknown): undefined => {
		if (voice?.required) throw new Error(`${what}: ${why instanceof Error ? why.message : String(why)}`);
		console.warn(`[video-template] ${what}:`, why);
	};
	const step = (seconds: number) => Math.max(0.1, seconds - overlap);
	// The voice can take minutes to come up cold (Kokoro downloads, then
	// initialises). The job keeps writing progress meanwhile, so the watchdog
	// does not read the silence as a dead browser.
	const beat = <T,>(
		work: Promise<T>,
		info: Omit<VideoTemplateProgress, "message">,
		message: (elapsed: string) => string,
	) =>
		withHeartbeat(work, NARRATION_HEARTBEAT_MS, (ms) =>
			report({ ...info, message: message(elapsedLabel(ms)) }),
		);
	try {
		const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
		if (!isClonedVoiceId(settings.voiceId)) {
			await beat(
				ensureTTSLoaded(),
				{ phase: "narrating", progress: 56 },
				(elapsed) => `Loading the voice… (${elapsed})`,
			);
		}
	} catch (err) {
		return noVoice("The voice did not load", err);
	}

	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const beforeTracks = new Set(
		useProjectStore.getState().project.timeline.tracks.map((t) => t.id),
	);
	const added = await useProjectStore.getState().addTrack("audio");
	const audioTrackId = added.success
		? useProjectStore.getState().project.timeline.tracks.find((t) => !beforeTracks.has(t.id))?.id
		: undefined;
	if (!audioTrackId) return noVoice("The slides have no voice", added.error?.message ?? "no audio track could be added");

	let t = 0;
	for (let i = 0; i < slides.length; i++) {
		if (signal?.aborted) return;
		const text = slides[i].narration.trim();
		const sceneLen = durations[i] ?? 5;
		if (!text) {
			t += step(sceneLen);
			continue;
		}
		report({
			phase: "narrating",
			progress: 56 + Math.round(((i + 1) / slides.length) * 6),
			message: `Narrating slide ${i + 1}/${slides.length}…`,
			slideIndex: i,
			totalSlides: slides.length,
		});
		try {
			const progress = 56 + Math.round(((i + 1) / slides.length) * 6);
			const tts = await beat(
				generateTTS(text, {
					voiceId: settings.voiceId,
					speed: settings.speechSpeed,
					exaggeration: settings.voiceExaggeration,
					speakClone: voice?.speakClone,
				}),
				{ phase: "narrating", progress, slideIndex: i, totalSlides: slides.length },
				(elapsed) => `Narrating slide ${i + 1}/${slides.length}… (speaking, ${elapsed})`,
			);
			const file = new File([tts.blob], `narration-${i + 1}.wav`, {
				type: tts.blob.type || "audio/wav",
			});
			const imported = await useProjectStore.getState().importMedia(file);
			const media = imported.success
				? useProjectStore.getState().project.mediaLibrary.items.find((m) => m.id === imported.actionId)
				: undefined;
			if (!media) throw new Error(imported.error?.message ?? "the audio could not be put in the project");
			const beforeClips = new Set(
				useProjectStore
					.getState()
					.project.timeline.tracks.find((tr) => tr.id === audioTrackId)
					?.clips.map((c) => c.id) ?? [],
			);
			await useProjectStore.getState().addClip(audioTrackId, media.id, t);
			const clip = useProjectStore
				.getState()
				.project.timeline.tracks.find((tr) => tr.id === audioTrackId)
				?.clips.find((c) => !beforeClips.has(c.id));
			if (!clip && voice?.required) throw new Error("the audio could not be put on its track");
			// The slide ends when the voice does: it grows when the narration runs
			// past it and shrinks when the narration stops early, so no slide sits
			// in silence. A slide with footage keeps at least a few seconds of it.
			const { stretchTimelineRange, narrationWindowDelta } = await import(
				"@/lib/pipeline/agent/stretch-timeline"
			);
			const extra = narrationWindowDelta(
				useProjectStore.getState().project.timeline.tracks,
				t,
				sceneLen,
				tts.duration,
				overlap,
			);
			const slideEnd = t + sceneLen + extra;
			const words = await spokenWordsForNarration(tts.blob, text, t, tts.duration);
			if (extra !== 0) {
				const project = useProjectStore.getState().project;
				useProjectStore.setState({
					project: {
						...project,
						timeline: {
							...project.timeline,
							tracks: stretchTimelineRange(
								project.timeline.tracks,
								t,
								t + sceneLen,
								extra,
								overlap,
							),
						},
					},
				});
			}
			await placeSpokenLines(
				useProjectStore,
				slides[i]?.body ?? "",
				words,
				t,
				t + sceneLen,
				slideEnd,
				overlap,
			);
			if (clip) {
				const project = useProjectStore.getState().project;
				const tracks = project.timeline.tracks.map((tr) => ({
					...tr,
					clips: tr.clips.map((c) =>
						c.id === clip.id
							? { ...c, startTime: t, duration: tts.duration, inPoint: 0, outPoint: tts.duration }
							: c,
					),
				}));
				useProjectStore.setState({
					project: { ...project, timeline: { ...project.timeline, tracks } },
				});
			}
			if (settings.captionsEnabled !== false) {
				const { buildCaptionStyleFromSettings, DEFAULT_SUBTITLE_SETTINGS, groupWordsIntoSubtitles } =
					await import("@/lib/caption/subtitle-builder");
				if (words.length > 0) {
					const style = subtitleSettings ?? DEFAULT_SUBTITLE_SETTINGS;
					// Word times are already on the timeline, so no clip offset. One
					// cue per clause, two short lines at most, instead of the whole
					// slide's narration in one block.
					const cues = groupWordsIntoSubtitles(
						words,
						0,
						style.animationStyle === "karaoke" ? "word-highlight" : style.animationStyle,
						buildCaptionStyleFromSettings(style),
						undefined,
						undefined,
						{ canvasWidth: useProjectStore.getState().project?.settings?.width },
					);
					await useProjectStore.getState().addSubtitles(cues);
				}
			}
			t += step(sceneLen + extra);
			continue;
		} catch (err) {
			noVoice(`The voice of slide ${i + 1} could not be made`, err);
		}
		t += step(sceneLen);
	}
	return audioTrackId;
}

/** Params for {@link finalizeIdeaToReview} (the back half of an idea). */
export interface FinalizeIdeaParams {
	opts: GenerateVideoTemplateOptions;
	settings: VideoTemplateSettings;
	topic: string;
	aspectRatio: string;
	width: number;
	height: number;
	theme: ResolvedTheme;
	/** Used for transcript / metadata; the director derives these from deckSpec. */
	slides: PlannedSlide[];
	totalDuration: number;
	slideCount: number;
	projectName: string;
	ideaLabel?: string;
	/** Maps idea-local progress into the caller's overall band (optional). */
	mapProgress?: (info: VideoTemplateProgress) => VideoTemplateProgress;
	/**
	 * Optional reference to the AI Director chat that produced this clip. Stored
	 * as a pointer in `social_meta` (NOT the transcript) so the Review UI can
	 * offer "View conversation" to users who have access, without leaking a
	 * private chat into the shared queue row.
	 */
	aiDirectorChatId?: string;
}

/**
 * Back half of an idea: save the CURRENT live project as a template, claim a
 * queue row, export → upload → generate metadata → finalize into Review. Shared
 * by {@link buildOneIdea} and the AI chat director's "Save to Review" action.
 */
export async function finalizeIdeaToReview(
	params: FinalizeIdeaParams,
): Promise<GenerateVideoTemplateResult> {
	const { opts, settings, topic, aspectRatio, width, height, theme, slides } = params;
	const totalDuration = params.totalDuration;
	const slideCount = params.slideCount;
	const labelSuffix = params.ideaLabel ? ` — ${params.ideaLabel}` : "";
	const report = (info: VideoTemplateProgress) =>
		opts.onProgress(params.mapProgress ? params.mapProgress(info) : info);

	let claimId: string | null = null;
	let claimToken: string | null = null;
	let stopHeartbeat: (() => void) | null = null;

	try {
		// ── Save as re-editable template ─────────────────────────
		report({ phase: "saving-template", progress: 64, message: "Saving template…" });
		const templateId = await saveProjectAsTemplate(opts.context, params.projectName);

		// ── Claim a queue row (unique per run) ───────────────────
		const syntheticSource = `videotemplate:${opts.sourceFileId ?? topic}${labelSuffix}`;
		const sourceKey = sourceKeyFor({
			provider: opts.sourceProvider,
			fileId: opts.sourceFileId,
			sourceVideoUrl: syntheticSource,
		});
		const clipKey = await computeClipKey({
			sourceKey,
			pipelineId: opts.pipelineId,
			startSec: 0,
			endSec: totalDuration,
			ratio: aspectRatio,
			recreateNonce: crypto.randomUUID(),
		});
		const claim = await claimClip({
			clipKey,
			pipelineId: opts.pipelineId,
			sourceVideoUrl: syntheticSource,
			sourceVideoName: topic,
			startSec: 0,
			endSec: totalDuration,
			clipTitle: `${topic}${labelSuffix}`,
			suggestedPlatform: "all",
			claimedBy: getDeviceId(),
		});
		if (!claim.claimed || !claim.item || !claim.claimToken) {
			throw new Error("Could not claim a queue slot for this video.");
		}
		claimId = claim.item.id;
		claimToken = claim.claimToken;
		let claimLost = false;
		stopHeartbeat = startClaimHeartbeat(claimId, claimToken, () => {
			claimLost = true;
		});

		// ── Export the video ─────────────────────────────────────
		report({ phase: "exporting", progress: 66, message: "Exporting video…", templateId });
		const exported = await exportWithFallback(width, height, {
			format: "mp4",
			codec: "h264",
			loudness: SOCIAL_LOUDNESS,
			onProgress: (_p, pct) =>
				report({
					phase: "exporting",
					progress: 66 + Math.round(pct * 0.16),
					message: "Exporting video…",
					templateId,
				}),
		});

		// ── Upload ───────────────────────────────────────────────
		report({ phase: "uploading", progress: 82, message: "Uploading…", templateId });
		let uploadedUrl = "";
		await exportAndUpload({
			exportBlob: exported.blob,
			format: "mp4",
			templateId,
			context: opts.context,
			onProgress: (ep: ExportProgress) => {
				if (ep.fileUrl) uploadedUrl = ep.fileUrl;
				report({
					phase: "uploading",
					progress: 82 + Math.round(ep.progress * 0.08),
					message: ep.phase,
					templateId,
				});
			},
		});

		// ── Social metadata ──────────────────────────────────────
		report({ phase: "generating-meta", progress: 91, message: "Writing captions…", templateId });
		const transcript = slides.map((s) => s.narration).filter(Boolean).join(" ");
		let socialMeta: Record<string, unknown> = buildFallbackSocialMeta(topic, slides);
		try {
			const { generateSocialWhereItFits } = await import("../social/meta-client");
			const meta = await generateSocialWhereItFits({
				transcript: transcript || topic,
				clipTitle: topic,
				durationSec: totalDuration,
				sourceName: topic,
				targetPlatforms: opts.targetPlatforms,
				aiSettings: opts.aiSettings,
				requiredTextRules: opts.requiredTextRules,
			});
			if (meta?.platforms?.length > 0 && meta.platforms.some((p: { title?: string }) => p.title)) {
				socialMeta = meta as unknown as Record<string, unknown>;
			}
		} catch (metaErr) {
			console.warn("[video-template] Social meta generation failed; using fallback:", metaErr);
		}

		socialMeta.kind = "video_template";
		socialMeta.video_template = {
			themeId: theme.id,
			slideCount,
			aspectRatio,
			narration: settings.narrationEnabled,
			captions: settings.captionsEnabled,
			ideaLabel: params.ideaLabel,
		};
		// Private reference back to the originating AI Director chat (resolved
		// through an access check by the Review UI — never the transcript itself).
		if (params.aiDirectorChatId) {
			socialMeta.aiDirectorChatId = params.aiDirectorChatId;
		}

		// ── Finalize into pipeline_queue (Review) ────────────────
		report({ phase: "saving", progress: 96, message: "Finalizing…", templateId });
		if (claimLost) throw new Error("Lost queue claim mid-render.");

		const fin = await finalizeClaim({
			id: claimId,
			claimToken,
			trimmedVideoUrl: uploadedUrl || syntheticSource,
			templateId,
			socialMeta,
			clipTitle: `${topic}${labelSuffix}`,
		});
		stopHeartbeat?.();
		stopHeartbeat = null;
		claimId = null;
		claimToken = null;

		if (!fin.ok) {
			return { ok: false, templateId, error: fin.claimLost ? "Claim lost" : "Finalize failed" };
		}

		const queueItemId = (fin.item?.id as string) || undefined;
		report({ phase: "done", progress: 100, message: "Done", templateId, queueItemId });
		return { ok: true, templateId, queueItemId, videoUrl: uploadedUrl };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error("[video-template] Idea finalize failed:", err);
		stopHeartbeat?.();
		if (claimId && claimToken) {
			await releaseClaim({ id: claimId, claimToken, error: msg });
		}
		report({ phase: "error", progress: 0, message: msg, error: msg });
		return { ok: false, error: msg };
	}
}

/**
 * Build → export → upload → finalize a single idea into the Review queue. Does
 * NOT take the generation lock (the caller wraps one lock around the whole batch
 * so ideas render strictly one-at-a-time without re-queuing).
 */
export async function buildOneIdea(
	params: BuildOneIdeaParams,
): Promise<GenerateVideoTemplateResult> {
	const { opts, settings, topic, aspectRatio, width, height } = params;
	const signal = opts.signal;
	const report = (info: VideoTemplateProgress) =>
		opts.onProgress(params.mapProgress ? params.mapProgress(info) : info);

	try {
		const built = await buildDeckIntoLiveSession(params);
		if (signal?.aborted) return { ok: false, error: "Cancelled" };
		return await finalizeIdeaToReview({
			opts,
			settings,
			topic,
			aspectRatio,
			width,
			height,
			theme: built.theme,
			slides: built.slides,
			totalDuration: built.build.totalDuration,
			slideCount: built.build.slideCount,
			projectName: built.projectName,
			ideaLabel: params.ideaLabel,
			mapProgress: params.mapProgress,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error("[video-template] Idea build failed:", err);
		report({ phase: "error", progress: 0, message: msg, error: msg });
		return { ok: false, error: msg };
	}
}

// ─── Main entry point ────────────────────────────────────────────────────────

export async function generateVideoTemplate(
	opts: GenerateVideoTemplateOptions,
): Promise<GenerateVideoTemplateResult> {
	const { onProgress } = opts;
	const topic = opts.topic.trim() || "Untitled Video";

	// Clamp requested options to what this device can actually do (idea count,
	// avatar/talking-object 3D vs 2.5D, alpha-WebM bake availability).
	let settings = opts.settings;
	try {
		const { getVideoTemplateCapability, clampSettingsToCapability } = await import("./capability");
		const cap = await getVideoTemplateCapability();
		settings = clampSettingsToCapability(opts.settings, cap);
	} catch (e) {
		console.warn("[video-template] capability gating skipped:", e);
	}
	opts = { ...opts, settings };

	// Aspect ratio is sourced from the pipeline's Reframe target ratios (first
	// selected), falling back to the template setting then 9:16.
	const aspectRatio = opts.reframeTargetRatios?.[0] || settings.aspectRatio || "9:16";
	const { width, height } = dimsForRatio(aspectRatio);

	// When more than one idea is requested, or multiple Reframe target ratios are
	// selected (Feature C), delegate to the idea router so we emit N distinct
	// Review items with varied/mixed modes + ratios under a single lock.
	const multiRatio = (opts.reframeTargetRatios?.length ?? 0) > 1;
	if ((settings.ideaCount ?? 1) > 1 || multiRatio) {
		const { runIdeaBatch } = await import("./idea-router");
		const results = await runIdeaBatch(opts);
		const firstOk = results.find((r) => r.ok);
		return firstOk ?? results[0] ?? { ok: false, error: "No ideas produced" };
	}

	resetRun();

	return withGenerationLock(
		async (): Promise<GenerateVideoTemplateResult> => {
			const { content, rag } = await prepareSourceContent(opts, topic);
			return buildOneIdea({
				opts, settings, topic, content, rag, aspectRatio, width, height,
			});
		},
		{
			onWaiting: () =>
				onProgress({
					phase: "initializing",
					progress: 0,
					message: "Waiting for another generation to finish…",
				}),
		},
	);
}
