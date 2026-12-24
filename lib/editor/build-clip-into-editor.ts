/**
 * build-clip-into-editor.ts — Shared per-clip build steps used by both the
 * initial generation pipeline (auto-clip-pipeline.ts) and transcript-based
 * regeneration (regenerate-clip-from-transcript.ts).
 *
 * Centralizing these steps guarantees parity: regeneration produces the exact
 * same video geometry (reframe variant / top-bottom bars) and caption styling
 * as the original generation, so it can't reintroduce the "stretched / no bars"
 * or duplicate-caption bugs.
 *
 * Steps (single ratio variant): loadClipProject (unless already loaded) →
 * trimClipToRange → optional reframe/zoomed-out layout → optional overlays →
 * optional subtitles. The caller is responsible for save/export/upload.
 */

import {
	loadClipProject,
	trimClipToRange,
	applyReframeToClip,
	applyZoomedOutLayout,
	addOverlayLayers,
	addSubtitlesToProject,
	type VideoLayout,
	type OverlayLayerConfig,
} from "./automation";
import {
	buildCaptionStyleFromSettings,
	type SubtitleSettings,
	type CaptionPosition,
} from "../caption/subtitle-builder";
import type { ReframeResult } from "@actioneditor/core/ai/auto-reframe-engine";

export interface BuildClipVariantOptions {
	sourceVideoUrl: string;
	videoName: string;
	/** Source video width/height. May be 0 to let loadClipProject detect them. */
	srcW: number;
	srcH: number;
	startSec: number;
	endSec: number;
	/** "source" (no reframe) or a ratio key like "9:16". */
	ratio: string;
	/** Per-ratio layout/caption/overlay config (from reframeSettings.ratioConfigs[ratio]). */
	ratioConfig?: {
		videoLayout?: VideoLayout;
		captionPosition?: CaptionPosition;
		overlayLayers?: OverlayLayerConfig[];
	};
	/** Face-tracking reframe result (generation path only); null for regeneration. */
	reframeResult?: ReframeResult | null;
	/** Use contain-fit zoomed-out layout (top/bottom bars) instead of face-tracking crop. */
	useZoomedOut?: boolean;
	expandedFillMode?: "blur" | "black";
	/** Overlay layers to inject (overrides ratioConfig.overlayLayers when provided). */
	overlayLayers?: OverlayLayerConfig[];
	subtitleSettings?: SubtitleSettings;
	/** Words for subtitles; deleted entries are filtered out. */
	subtitleWords?: Array<{ text: string; start: number; end: number; deleted?: boolean }>;
	/** If set, the project is already loaded + trimmed for this clip (first variant). */
	preloadedClipId?: string;
	/** Optional intro/outro segments composed around the main clip (Feature 6). */
	introSegment?: import("../video-template/types").SegmentSpec | null;
	outroSegment?: import("../video-template/types").SegmentSpec | null;
	/** Editor context (required to bake AI-hook intro/outro segments). */
	context?: import("@/app/(workspace)/workspace/media/media-editor-context").MediaEditorContext;
	/** Settings used to bake AI-hook presenter segments. */
	aiHookSettings?: import("../video-template/types").VideoTemplateSettings;
}

export interface BuildClipResult {
	clipId: string;
	width: number;
	height: number;
}

const DEFAULT_VIDEO_LAYOUT: VideoLayout = {
	verticalAlign: 0.35,
	scale: 1.0,
	fillMode: "black",
};

/**
 * Build one ratio variant of a clip into the editor's project store.
 * Returns the clip ID and the resolved project dimensions.
 */
export async function buildClipIntoEditor(
	opts: BuildClipVariantOptions,
): Promise<BuildClipResult> {
	let clipId = opts.preloadedClipId;
	let width = opts.srcW;
	let height = opts.srcH;

	// ── Load + trim (unless the project is already loaded for this clip) ──
	if (!clipId) {
		const loaded = await loadClipProject({
			sourceVideoUrl: opts.sourceVideoUrl,
			videoName: opts.videoName,
			width: opts.srcW || undefined,
			height: opts.srcH || undefined,
		});
		clipId = loaded.clipId;
		width = loaded.width;
		height = loaded.height;
		await trimClipToRange(clipId, opts.startSec, opts.endSec);
	}

	// ── Reframe / zoomed-out layout for non-source ratios ──
	if (opts.useZoomedOut && opts.ratio !== "source") {
		await applyZoomedOutLayout({
			clipId,
			sourceWidth: width,
			sourceHeight: height,
			targetRatio: opts.ratio,
			// With no layout chosen for this size, the space around the picture is
			// filled the way the pipeline's reframe setting says (a blurred copy unless
			// it says black): black bars read as a broken video.
			videoLayout: opts.ratioConfig?.videoLayout ?? {
				...DEFAULT_VIDEO_LAYOUT,
				fillMode: opts.expandedFillMode === "black" ? "black" : "blur",
			},
		});
	} else if (opts.reframeResult) {
		await applyReframeToClip({
			clipId,
			reframeResult: opts.reframeResult,
			sourceWidth: width,
			sourceHeight: height,
			targetRatio: opts.ratio,
			expandedFillMode: opts.expandedFillMode,
		});
	}

	// ── A clip that opens or ends on a few frames of another shot holds the
	// picture next to them (Clip.holdPicture). Every clip of this footage gets
	// it: the whole-picture layout adds a blurred copy behind. ──
	const hold = opts.reframeResult?.holdPicture;
	if (hold && clipId) {
		const { useProjectStore } = await import(
			"@/packages/actioneditor-editor/stores/project-store"
		);
		const project = useProjectStore.getState().project;
		const mediaId = project.timeline.tracks
			.flatMap((track) => track.clips)
			.find((clip) => clip.id === clipId)?.mediaId;
		if (mediaId) {
			useProjectStore.setState({
				project: {
					...project,
					timeline: {
						...project.timeline,
						tracks: project.timeline.tracks.map((track) => ({
							...track,
							clips: track.clips.map((clip) =>
								clip.mediaId === mediaId ? { ...clip, holdPicture: hold } : clip,
							),
						})),
					},
				},
			});
		}
	}

	// ── Intro/outro segments (Feature 6) — compose [intro]+[main]+[outro] ──
	let segDurations = { introDuration: 0, mainDuration: opts.endSec - opts.startSec, outroDuration: 0 };
	const wantsSegments =
		(opts.introSegment && opts.introSegment.kind !== "none") ||
		(opts.outroSegment && opts.outroSegment.kind !== "none");
	if (wantsSegments && clipId) {
		try {
			const { useProjectStore } = await import(
				"@/packages/actioneditor-editor/stores/project-store"
			);
			const cur = useProjectStore.getState().project.settings;
			const { composeSegments } = await import("../clip/segment-composer");
			segDurations = await composeSegments({
				mainClipId: clipId,
				mainDuration: opts.endSec - opts.startSec,
				introSpec: opts.introSegment,
				outroSpec: opts.outroSegment,
				targetRatio: opts.ratio,
				width: cur.width,
				height: cur.height,
				context: opts.context as never,
				aiHookSettings: opts.aiHookSettings,
			});
		} catch (e) {
			console.warn("[buildClipIntoEditor] segment composition failed (non-fatal):", e);
		}
	}

	// ── Overlay layers (scoped to intro/main/outro span) ──
	const overlays = opts.overlayLayers ?? opts.ratioConfig?.overlayLayers;
	if (overlays && overlays.length > 0) {
		try {
			const { useProjectStore } = await import(
				"@/packages/actioneditor-editor/stores/project-store"
			);
			const cur = useProjectStore.getState().project.settings;
			await addOverlayLayers({
				overlayLayers: overlays,
				clipStartSec: opts.startSec,
				clipEndSec: opts.endSec,
				targetWidth: cur.width,
				targetHeight: cur.height,
				segments: segDurations,
			});
		} catch (e) {
			console.warn("[buildClipIntoEditor] overlay injection failed (non-fatal):", e);
		}
	}

	// ── Subtitles (shifted past the intro segment) ──
	if (opts.subtitleSettings?.enabled && opts.subtitleWords && opts.subtitleWords.length > 0) {
		const activeWords = opts.subtitleWords
			.filter((w) => !w.deleted)
			.map((w) => ({ text: w.text, start: w.start, end: w.end }));
		if (activeWords.length > 0) {
			try {
				const captionStyle = buildCaptionStyleFromSettings(
					opts.subtitleSettings,
					opts.ratioConfig?.captionPosition ?? undefined,
				);
				await addSubtitlesToProject({
					words: activeWords,
					clipStartSec: opts.startSec,
					clipEndSec: opts.endSec,
					animationStyle: opts.subtitleSettings.animationStyle,
					captionStyle,
					timeOffset: segDurations.introDuration,
				});
			} catch (e) {
				console.warn("[buildClipIntoEditor] subtitle injection failed (non-fatal):", e);
			}
		}
	}

	return { clipId, width, height };
}
