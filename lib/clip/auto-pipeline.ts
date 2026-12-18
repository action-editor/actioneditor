/**
 * auto-clip-pipeline.ts — Orchestrates the clip-to-export flow using the
 * OpenReel editor's programmatic API.
 *
 * After clip analysis completes and segments are deduplicated, this module
 * processes each segment sequentially:
 *
 *   1. Wait for the OpenReel editor engine to be initialized
 *   2. Create a new project and load the source video
 *   3. Trim the clip to the segment's start/end times
 *   4. Save the project as a template (so the user can re-open and edit it)
 *   5. Export the video to a Blob via the ExportEngine
 *   6. Upload the exported Blob to HighLevel (fallback Supabase)
 *   7. Generate social media metadata via the local LLM
 *   8. Insert the clip into pipeline_queue with status "reviewing"
 *
 * Each clip is visible in the editor during processing. The user can see
 * the project load, the timeline update, and the export progress.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type { LLMDetectedSegment } from "./segment-detection-llm";
import { exportAndUpload, type ExportProgress } from "../editor/export-bridge";
import {
	waitForEditorReady,
	loadClipProject,
	trimClipToRange,
	saveProjectAsTemplate,
	chooseExportResolution,
	extractClipWindowToBlob,
} from "../editor/automation";
import { exportWithFallback, resetRun, isDeepSeekDecodeFailure } from "../render/export-strategy";
import { buildClipIntoEditor } from "../editor/build-clip-into-editor";
import {
	sourceKeyFor,
	computeClipKey,
	claimClip,
	startClaimHeartbeat,
	finalizeClaim,
	releaseClaim,
	getDeviceId,
} from "./claim";
import type { SubtitleSettings } from "../caption/subtitle-builder";
import type { GenerateSocialMetaOptions } from "@/lib/social/meta-llm";
import type { ReframeSettings } from "@/lib/pipeline/pipeline-settings";
import { withGenerationLock } from "../editor/generation-queue";
import { keywordTags, stripAspectRatio, truncateAtWord } from "../social/copy-text";
import { fetchIndexedTextForClip, TEXT_CLIPPED_ZOOM_OUT } from "../source/vision/reframe-text";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AutoClipProgress {
	/** Which segment we're on (0-based) */
	currentIndex: number;
	/** Total number of segments to process */
	totalSegments: number;
	/** Current clip title */
	clipTitle: string;
	/** What step we're on for this clip */
	phase:
		| "initializing"
		| "loading-project"
		| "trimming"
		| "reframing"
		| "adding-subtitles"
		| "saving-template"
		| "exporting"
		| "uploading"
		| "generating-meta"
		| "saving"
		| "done"
		| "error";
	/** Phase-level progress 0–100 */
	phaseProgress: number;
	/** Error message if phase === "error" */
	error?: string;
	/** Number of clips successfully processed so far */
	completedCount: number;
	/** Template ID of the current clip (for linking) */
	templateId?: string;
}

export interface AutoClipOptions {
	segments: Array<LLMDetectedSegment & {
		/** Per-segment edited words override global transcriptWords for subtitles. */
		editedWords?: Array<{ text: string; start: number; end: number; deleted?: boolean }>;
	}>;
	sourceVideoUrl: string;
	sourceVideoName: string;
	sourceVideoWidth?: number;
	sourceVideoHeight?: number;
	/** Pipeline ID to tag queue items with (for per-pipeline filtering) */
	pipelineId?: string;
	/** Transcript text for social meta generation */
	transcriptText?: string;
	/** Word-level transcript timestamps for subtitle generation */
	transcriptWords?: Array<{ text: string; start: number; end: number }>;
	/** Subtitle/caption settings from the Generation Settings UI */
	subtitleSettings?: SubtitleSettings;
	/** Auto-reframe settings from the Generation Settings UI */
	reframeSettings?: ReframeSettings;
	context: MediaEditorContext;
	onProgress: (info: AutoClipProgress) => void;
	signal?: AbortSignal;
	/** If set, only generate social meta for these platforms (from default publishing profiles). */
	targetPlatforms?: string[];
	/** Source file provider (e.g. "HighLevel", "SharedStorage") — persisted as social_meta.source_ref for Review transcript editing. */
	sourceProvider?: string;
	/** Source file provider ID — persisted as social_meta.source_ref for Review transcript editing. */
	sourceFileId?: string;
	/** AI copy preferences from Generation Settings — forwarded to generateSocialMeta. */
	aiSettings?: GenerateSocialMetaOptions["aiSettings"];
	/** Required-text rules from Generation Settings — forwarded to generateSocialMeta. */
	requiredTextRules?: GenerateSocialMetaOptions["requiredTextRules"];
	/** Brand name + voice notes from the pipeline brand guide. */
	brandCopy?: string;
	/**
	 * Uniqueness token mixed into every clip_key for this run. Set this only when
	 * the user deliberately overrode a duplicate-clip warning to recreate a clip
	 * that was previously made / is in-flight elsewhere — it makes the resulting
	 * clip_key distinct so the recreate produces a SEPARATE row instead of being
	 * deduped/skipped. Leave unset for normal generation.
	 */
	recreateNonce?: string;
}

export interface AutoClipResult {
	totalProcessed: number;
	totalFailed: number;
	/** Clips skipped because they were already generated / in-flight elsewhere. */
	totalSkipped: number;
	queueItemIds: string[];
}

// ─── Fallback Social Meta ────────────────────────────────────────────────────

/**
 * Build a template-based SocialMeta from the segment's own fields when the
 * LLM is unavailable or its output fails to parse. Ensures the ReviewColumn
 * always has a renderable `platforms` array.
 */
function buildFallbackSocialMeta(
	seg: LLMDetectedSegment,
	clipTitle: string,
): Record<string, unknown> {
	const title = stripAspectRatio(clipTitle || seg.title || "") || "Untitled Clip";
	const description = seg.reason || truncateAtWord(seg.text ?? "", 200) || "";

	// Topic keywords (no stopwords) from what was said, never the title split
	// into words; none when there is nothing to go on.
	const tags = keywordTags(`${seg.text ?? ""} ${seg.reason ?? ""}`, 5);

	const makeVersion = () => ({
		title,
		description,
		tags,
		call_to_action: "Follow for more",
	});

	// Generate for all 7 GHL-supported platforms
	const allPlatforms = ["facebook", "instagram", "youtube", "tiktok", "linkedin", "pinterest", "google_business"];
	const platforms = allPlatforms.map((p) => ({
		platform: p,
		versions: [makeVersion()],
		...makeVersion(),
	}));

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

// ─── Main Pipeline ───────────────────────────────────────────────────────────

export async function processClipSegments(opts: AutoClipOptions): Promise<AutoClipResult> {
	const {
		segments,
		sourceVideoUrl,
		sourceVideoName,
		context,
		onProgress,
		signal,
	} = opts;

	const result: AutoClipResult = { totalProcessed: 0, totalFailed: 0, totalSkipped: 0, queueItemIds: [] };

	if (segments.length === 0) return result;

	// Reset the adaptive-export learning so this run probes the best path fresh
	// and then reuses the winning strategy across its clips.
	resetRun();

	// Serialize this run against all other store-mutating generation/regeneration
	// runs (and the editor) via the shared FIFO queue. withGenerationLock also
	// snapshots/restores the editor session and pauses autosave for the run.
	return withGenerationLock(
		async () => {

	// ── Step 0: Wait for the editor engine to be ready ─────────────────
	onProgress({
		currentIndex: 0, totalSegments: segments.length, clipTitle: "Initializing editor...",
		phase: "initializing", phaseProgress: 0, completedCount: 0,
	});

	try {
		await waitForEditorReady();
	} catch (err) {
		console.error("[AutoClip] Engine initialization failed:", err);
		onProgress({
			currentIndex: 0, totalSegments: segments.length, clipTitle: "Engine init failed",
			phase: "error", phaseProgress: 0, error: "Editor engine failed to initialize. Try refreshing the page.",
			completedCount: 0,
		});
		return result;
	}

	// Detect source video resolution (once for all clips)
	let srcW = opts.sourceVideoWidth || 0;
	let srcH = opts.sourceVideoHeight || 0;

	// Run-sticky flag: once a clip's full-source export fails to decode (deep
	// seek into a long source on a low-powered machine), every subsequent clip
	// in this run goes straight to the pre-trimmed short-clip path instead of
	// wasting minutes re-discovering the same failure. See the export step below.
	let preferShortSource = false;

	// ── Process each segment sequentially ──────────────────────────────
	for (let i = 0; i < segments.length; i++) {
		if (signal?.aborted) break;

		const seg = segments[i];
		const clipTitle = seg.title || `Clip ${i + 1}`;

		// Per-clip claim state (hoisted so the segment catch can release it).
		let activeClaimId: string | null = null;
		let activeClaimToken: string | null = null;
		let stopHeartbeat: (() => void) | null = null;

		try {
			const segDuration = seg.end_sec - seg.start_sec;
			const editedWordCount = (seg as { editedWords?: unknown[] }).editedWords?.length ?? 0;
			console.log(
				`[AutoClip] ── Clip ${i + 1}/${segments.length}: "${clipTitle}" ──\n` +
				`  Boundaries: ${seg.start_sec.toFixed(2)}s → ${seg.end_sec.toFixed(2)}s (${segDuration.toFixed(1)}s)\n` +
				`  Edited words: ${editedWordCount > 0 ? editedWordCount : "none (using transcript)"}`,
			);

			// ── Step 1: Create project & load video ───────────────────
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle,
				phase: "loading-project", phaseProgress: 5, completedCount: result.totalProcessed,
			});

			const loadResult = await loadClipProject({
				sourceVideoUrl,
				videoName: `${clipTitle}.mp4`,
				width: srcW || undefined,
				height: srcH || undefined,
			});

			// Cache resolved dimensions for subsequent clips
			if (!srcW || !srcH) {
				srcW = loadResult.width;
				srcH = loadResult.height;
			}

			// ── Step 2: Trim clip to segment range ────────────────────
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle,
				phase: "trimming", phaseProgress: 20, completedCount: result.totalProcessed,
			});

			await trimClipToRange(loadResult.clipId, seg.start_sec, seg.end_sec);

			// Brief pause so the user can see the trimmed clip in the editor
			await new Promise((r) => setTimeout(r, 1000));

			// ── Step 2.25: Auto-Reframe (if enabled) ─────────────────
			const reframeEnabled = opts.reframeSettings?.enabled && (opts.reframeSettings?.targetRatios?.length ?? 0) > 0;
			let reframeResults: Map<string, import("@actioneditor/core/ai/auto-reframe-engine").ReframeResult> | null = null;

			// Skip expensive reframe analysis if forceZoomedOut — we won't use the results
			const forceZoomedOutEarly = opts.reframeSettings?.forceZoomedOut ?? false;

			if (reframeEnabled && !forceZoomedOutEarly) {
				onProgress({
					currentIndex: i, totalSegments: segments.length, clipTitle,
					phase: "reframing", phaseProgress: 22, completedCount: result.totalProcessed,
				});

				try {
					const { initializeAutoReframeEngine } = await import("@actioneditor/core/ai/auto-reframe-engine");
					const engine = initializeAutoReframeEngine();
					await engine.initialize();

					// Create a hidden video element for frame extraction
					const videoEl = document.createElement("video");
					videoEl.crossOrigin = "anonymous";
					videoEl.preload = "auto";
					videoEl.muted = true;
					videoEl.src = sourceVideoUrl;

					await new Promise<void>((resolve, reject) => {
						videoEl.onloadeddata = () => resolve();
						videoEl.onerror = () => reject(new Error("Failed to load video for reframing"));
						setTimeout(() => resolve(), 10000);
					});

					const ratios = opts.reframeSettings!.targetRatios as import("@actioneditor/core/ai/auto-reframe-engine").AspectRatioPreset[];
					const settings = {
						targetAspectRatio: ratios[0],
						followSubject: opts.reframeSettings!.followSubject,
						trackingSpeed: opts.reframeSettings!.trackingSpeed,
						smoothing: opts.reframeSettings!.smoothing,
						centerBias: opts.reframeSettings!.centerBias,
						padding: opts.reframeSettings!.padding ?? 0.1,
						outputQuality: (opts.reframeSettings as unknown as Record<string, unknown>)?.outputQuality as import("@actioneditor/core/ai/auto-reframe-engine").OutputQuality | undefined,
						textAwareExpansion: (opts.reframeSettings as unknown as Record<string, unknown>)?.textAwareExpansion as number | undefined,
						expandedFillMode: (opts.reframeSettings as unknown as Record<string, unknown>)?.expandedFillMode as import("@actioneditor/core/ai/auto-reframe-engine").ExpandedFillMode | undefined,
					};

					const textRegions = await fetchIndexedTextForClip({
						provider: opts.sourceProvider,
						fileId: opts.sourceFileId,
						startSec: seg.start_sec,
						endSec: seg.end_sec,
						videoWidth: videoEl.videoWidth || srcW,
						videoHeight: videoEl.videoHeight || srcH,
					});
					if (textRegions) {
						console.log(
							`[AutoClip] Reframe uses ${textRegions.length} indexed text box(es) for this clip`,
						);
					}

					reframeResults = await engine.analyzeForMultipleRatios(
						videoEl, ratios, settings,
						(p, msg) => {
							onProgress({
								currentIndex: i, totalSegments: segments.length, clipTitle,
								phase: "reframing", phaseProgress: 22 + Math.round(p * 0.08),
								completedCount: result.totalProcessed,
							});
						},
						{ startTime: seg.start_sec, endTime: seg.end_sec, sampleInterval: 5, textRegions },
					);

					videoEl.src = "";
					videoEl.remove();

					console.log(`[AutoClip] Reframe analysis complete for ${ratios.length} ratios`);
				} catch (reframeErr) {
					console.warn("[AutoClip] Reframe analysis failed (non-fatal):", reframeErr);
					reframeResults = null;
				}
			}

			// Determine how many variants to produce
			const ratioVariants: Array<{ ratio: string; reframeResult: import("@actioneditor/core/ai/auto-reframe-engine").ReframeResult | null }> = [];

			if (reframeResults && reframeResults.size > 0) {
				for (const [ratio, rfResult] of reframeResults) {
					ratioVariants.push({ ratio, reframeResult: rfResult });
				}
			} else if (reframeEnabled && forceZoomedOutEarly && opts.reframeSettings?.targetRatios?.length) {
				// Force zoomed-out mode: skip reframe analysis, create one variant per target ratio
				for (const ratio of opts.reframeSettings.targetRatios) {
					ratioVariants.push({ ratio, reframeResult: null });
				}
			} else {
				// No reframe — single variant at source ratio
				ratioVariants.push({ ratio: "source", reframeResult: null });
			}

			// Generate a group ID whenever we have multiple ratio variants (reframe OR zoomed-out)
			const clipGroupId = ratioVariants.length > 1 ? crypto.randomUUID() : undefined;
			// ── Process each ratio variant ────────────────────────────
			for (let vi = 0; vi < ratioVariants.length; vi++) {
				const variant = ratioVariants[vi];
				const variantLabel = ratioVariants.length > 1 ? ` (${variant.ratio})` : "";
				const variantTitle = clipTitle + variantLabel;

				// Determine if we should use zoomed-out layout instead of face-tracking crop
				const jitterThreshold = opts.reframeSettings?.jitterThreshold ?? 0.8;
				const forceZoomedOut = opts.reframeSettings?.forceZoomedOut ?? false;
				const ratioConfig = opts.reframeSettings?.ratioConfigs?.[variant.ratio];
				const jitterZoomOut = Boolean(
					variant.reframeResult?.jittery &&
						(variant.reframeResult?.jitterScore ?? 0) >= jitterThreshold,
				);
				const textZoomOut =
					variant.reframeResult?.textSource === "index" &&
					(variant.reframeResult?.textClippedRatio ?? 0) >= TEXT_CLIPPED_ZOOM_OUT;
				const useZoomedOut = forceZoomedOut || jitterZoomOut || textZoomOut;

				if (jitterZoomOut && variant.reframeResult) {
					console.log(
						`[AutoClip] Jitter detected for ${variant.ratio} (score: ${variant.reframeResult.jitterScore?.toFixed(2)}), ` +
						`using zoomed-out layout instead of face-tracking crop`,
					);
				}
				if (textZoomOut && variant.reframeResult) {
					console.log(
						`[AutoClip] Indexed text does not fit the ${variant.ratio} crop in ` +
						`${Math.round((variant.reframeResult.textClippedRatio ?? 0) * 100)}% of frames, ` +
						`using zoomed-out layout so it is not cut off`,
					);
				}

				// ── Compute overlay layers for this ratio (fallback to any configured ratio) ──
				let overlayLayers = ratioConfig?.overlayLayers;
				const configKeys = Object.keys(opts.reframeSettings?.ratioConfigs ?? {});
				if ((!overlayLayers || overlayLayers.length === 0) && configKeys.length > 0) {
					for (const key of configKeys) {
						const fallbackConfig = opts.reframeSettings?.ratioConfigs?.[key];
						if (fallbackConfig?.overlayLayers && fallbackConfig.overlayLayers.length > 0) {
							console.log(`[AutoClip] No overlays for "${variant.ratio}", falling back to config from "${key}"`);
							overlayLayers = fallbackConfig.overlayLayers;
							break;
						}
					}
				}

				// ── Intro/outro segments (Feature 6 / E): bookend with an AI hook/CTA ──
				const introSegment = opts.reframeSettings?.introSegment ?? null;
				const outroSegment = opts.reframeSettings?.outroSegment ?? null;
				let aiHookSettings: import("../video-template/types").VideoTemplateSettings | undefined;
				if (
					(introSegment && introSegment.kind === "ai-hook") ||
					(outroSegment && outroSegment.kind === "ai-hook")
				) {
					const { DEFAULT_VIDEO_TEMPLATE_SETTINGS } = await import("../video-template/types");
					const mode =
						introSegment?.aiHookMode === "talking-object" ||
						outroSegment?.aiHookMode === "talking-object"
							? "talking-object"
							: "avatar";
					aiHookSettings = {
						...DEFAULT_VIDEO_TEMPLATE_SETTINGS,
						avatarEnabled: mode === "avatar",
						talkingObjectEnabled: mode === "talking-object",
					};
				}

				// ── Subtitle words: per-segment editedWords (minus deleted) else global transcript ──
				const segEditedWords = (seg as typeof seg & { editedWords?: Array<{ text: string; start: number; end: number; deleted?: boolean }> }).editedWords;
				const subtitleWords = segEditedWords && segEditedWords.length > 0
					? segEditedWords.filter((w) => !w.deleted)
					: opts.transcriptWords;

				if (opts.subtitleSettings?.enabled && subtitleWords && subtitleWords.length > 0) {
					onProgress({
						currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
						phase: "adding-subtitles", phaseProgress: 25, completedCount: result.totalProcessed,
					});
				}

				// ── Claim this clip across devices BEFORE any expensive work ──
				// Backed by a unique (user_id, clip_key) index, so when the same
				// source is being generated on multiple devices each clip renders
				// exactly once. If another device already owns/finished it, skip.
				const sourceKey = sourceKeyFor({
					provider: opts.sourceProvider,
					fileId: opts.sourceFileId,
					sourceVideoUrl,
				});
				const clipKey = await computeClipKey({
					sourceKey,
					pipelineId: opts.pipelineId,
					startSec: seg.start_sec,
					endSec: seg.end_sec,
					ratio: variant.ratio,
					recreateNonce: opts.recreateNonce,
				});
				const claim = await claimClip({
					clipKey,
					pipelineId: opts.pipelineId,
					sourceVideoUrl,
					sourceVideoName,
					startSec: seg.start_sec,
					endSec: seg.end_sec,
					clipTitle: variantTitle,
					clipScore: seg.score,
					clipReason: seg.reason,
					suggestedPlatform: seg.suggested_platform || "all",
					claimedBy: getDeviceId(),
				});

				if (!claim.claimed || !claim.item || !claim.claimToken) {
					console.log(`[AutoClip] Clip "${variantTitle}" is already being handled by another device/tab — skipping`);
					result.totalSkipped++;
					onProgress({
						currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
						phase: "done", phaseProgress: 100, completedCount: result.totalProcessed,
					});
					continue;
				}

				const claimedId = claim.item.id;
				const claimedToken = claim.claimToken;
				activeClaimId = claimedId;
				activeClaimToken = claimedToken;
				let claimLost = false;
				stopHeartbeat = startClaimHeartbeat(claimedId, claimedToken, () => {
					claimLost = true;
					console.warn(`[AutoClip] Lost claim on "${variantTitle}" — another device took it over`);
				});

				// ── Build this variant into the editor (load/trim if needed, layout, overlays, subtitles) ──
				// Shared with the transcript-regeneration path to guarantee identical
				// geometry + caption styling (see lib/editor/build-clip-into-editor.ts).
				await buildClipIntoEditor({
					sourceVideoUrl,
					videoName: `${variantTitle}.mp4`,
					srcW,
					srcH,
					startSec: seg.start_sec,
					endSec: seg.end_sec,
					ratio: variant.ratio,
					ratioConfig,
					reframeResult: variant.reframeResult,
					useZoomedOut,
					expandedFillMode: (opts.reframeSettings as unknown as Record<string, unknown>)?.expandedFillMode as "blur" | "black" | undefined,
					overlayLayers,
					subtitleSettings: opts.subtitleSettings,
					subtitleWords,
					introSegment,
					outroSegment,
					context,
					aiHookSettings,
					// First variant: reuse the already-loaded + trimmed project.
					preloadedClipId: vi === 0 ? loadResult.clipId : undefined,
				});

			// ── Pre-save sanitization: remove duplicate tracks/subtitles ──
			{
				const { useProjectStore: usePSForSanitize } = await import("@/packages/actioneditor-editor/stores/project-store");
				let proj = usePSForSanitize.getState().project;
				let changed = false;

				const videoTracks = proj.timeline.tracks.filter((t) => t.type === "video");
				if (videoTracks.length > 1) {
					console.warn(`[AutoClip] Removing ${videoTracks.length - 1} duplicate video track(s) before save`);
					const keepId = videoTracks[0].id;
					proj = { ...proj, timeline: { ...proj.timeline, tracks: proj.timeline.tracks.filter((t) => t.type !== "video" || t.id === keepId) } };
					changed = true;
				}

				const subs = proj.timeline.subtitles ?? [];
				if (subs.length > 1) {
					const unique: typeof subs = [];
					for (const s of subs) {
						if (!unique.some((u) => u.text === s.text && Math.abs(u.startTime - s.startTime) < 0.1 && Math.abs(u.endTime - s.endTime) < 0.1)) {
							unique.push(s);
						}
					}
					if (unique.length < subs.length) {
						console.warn(`[AutoClip] Removed ${subs.length - unique.length} duplicate subtitle(s) before save`);
						proj = { ...proj, timeline: { ...proj.timeline, subtitles: unique } };
						changed = true;
					}
				}

				if (changed) usePSForSanitize.setState({ project: proj });
			}

			// ── Step 3: Save as template ──────────────────────────────
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
				phase: "saving-template", phaseProgress: 30, completedCount: result.totalProcessed,
			});

			const templateId = await saveProjectAsTemplate(context, `Clip: ${variantTitle}`);

			// ── Step 4: Export video ──────────────────────────────────
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
				phase: "exporting", phaseProgress: 35, completedCount: result.totalProcessed,
				templateId,
			});

			const exportRes = chooseExportResolution(srcW, srcH);
			// Use the project's current dimensions — applyZoomedOutLayout / applyReframeToClip
			// already set them correctly. Fall back to chooseExportResolution for non-reframed clips.
			// Read fresh each call: a short-clip rebuild below re-applies the same
			// reframe/zoomed-out layout and thus the same project dimensions.
			const { useProjectStore: usePS } = await import("@/packages/actioneditor-editor/stores/project-store");
			const computeExportDims = () => {
				const projSettings = usePS.getState().project.settings;
				const useProjDims = variant.ratio !== "source"; // Canvas resized for any non-source ratio
				return {
					w: useProjDims ? projSettings.width : exportRes.width,
					h: useProjDims ? projSettings.height : exportRes.height,
				};
			};

			const reportExportProgress = (_phase: string, pct: number) => {
				onProgress({
					currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
					phase: "exporting", phaseProgress: 35 + Math.round(pct * 0.35),
					completedCount: result.totalProcessed, templateId,
				});
			};

			// ── Decode-robust fallback: rebuild from a SHORT pre-trimmed clip ──
			// Loading a multi-hour source and seeking deep into it per-frame fails
			// to decode on low-powered machines ("produced no frame" / "Video load
			// timeout"). Cutting the clip region into a short standalone file first
			// turns every export seek shallow (the clip becomes [0, duration]), so
			// decode/export becomes reliable. The editable template saved above
			// stays full-source (re-editable on capable machines); only the
			// exported artifact uses this path.
			const buildShortClipAndExport = async (): ReturnType<typeof exportWithFallback> => {
				onProgress({
					currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
					phase: "trimming", phaseProgress: 33, completedCount: result.totalProcessed, templateId,
				});
				const shortDur = seg.end_sec - seg.start_sec;
				const shortBlob = await extractClipWindowToBlob(
					sourceVideoUrl, seg.start_sec, seg.end_sec,
					() => {
						onProgress({
							currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
							phase: "trimming", phaseProgress: 34, completedCount: result.totalProcessed, templateId,
						});
					},
				);
				const shortUrl = URL.createObjectURL(shortBlob);
				try {
					// Rebase subtitle word timings onto the short clip's 0-based timeline.
					const rebasedWords = subtitleWords?.map((wd) => ({
						...wd,
						start: wd.start - seg.start_sec,
						end: wd.end - seg.start_sec,
					}));
					await buildClipIntoEditor({
						sourceVideoUrl: shortUrl,
						videoName: `${variantTitle}.mp4`,
						srcW, srcH,
						startSec: 0,
						endSec: shortDur,
						ratio: variant.ratio,
						ratioConfig,
						reframeResult: variant.reframeResult,
						useZoomedOut,
						expandedFillMode: (opts.reframeSettings as unknown as Record<string, unknown>)?.expandedFillMode as "blur" | "black" | undefined,
						overlayLayers,
						subtitleSettings: opts.subtitleSettings,
						subtitleWords: rebasedWords,
						introSegment,
						outroSegment,
						context,
						aiHookSettings,
						// Force a fresh load of the short clip (don't reuse the full-source project).
						preloadedClipId: undefined,
					});
					// The full-source attempt may have polluted the per-run strategy
					// memory with failures that don't apply to the short clip — start
					// its adaptive ladder fresh.
					resetRun();
					const dims = computeExportDims();
					// Bitrate omitted → scaled to the encoded resolution (honors 4K/1440p).
					return await exportWithFallback(dims.w, dims.h, {
						format: "mp4", codec: "h264", onProgress: reportExportProgress,
					});
				} finally {
					URL.revokeObjectURL(shortUrl);
				}
			};

			// Adaptive export: picks the best path for this machine (WebGPU support +
			// device tier), and on a GPU device loss / stall retries at reduced
			// resolution and finally via CPU decode. The winning strategy is reused
			// for the rest of this run.
			let exported: Awaited<ReturnType<typeof exportWithFallback>>;
			// Clips taken deep into a long source decode reliably via the CPU
			// (HTMLVideoElement) path; the WebCodecs/GPU path can silently return
			// black frames at a deep offset (no throw), so force CPU first there.
			const deepSeekExportOverrides =
				seg.start_sec > 300 ? ({ initialRenderMode: "cpu" } as const) : undefined;
			if (preferShortSource) {
				// A prior clip this run proved the full source can't be decoded here —
				// skip straight to the short-clip path.
				exported = await buildShortClipAndExport();
			} else {
				const dims = computeExportDims();
				try {
					exported = await exportWithFallback(dims.w, dims.h, {
						format: "mp4", codec: "h264", onProgress: reportExportProgress,
					}, deepSeekExportOverrides);
				} catch (exportErr) {
					if (isDeepSeekDecodeFailure(exportErr)) {
						console.warn(
							`[AutoClip] Full-source export failed to decode "${variantTitle}" ` +
							`(${exportErr instanceof Error ? exportErr.message : String(exportErr)}); ` +
							`retrying via a pre-trimmed short clip and using it for the rest of this run`,
						);
						preferShortSource = true;
						exported = await buildShortClipAndExport();
					} else {
						throw exportErr;
					}
				}
			}

			// ── Step 5: Upload to HighLevel ──────────────────────────
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
				phase: "uploading", phaseProgress: 72, completedCount: result.totalProcessed,
				templateId,
			});

			let uploadedUrl = "";
			const clipGroupId_key = clipGroupId; // rename to avoid shadowing
			await exportAndUpload({
				exportBlob: exported.blob,
				format: "mp4",
				templateId,
				context,
				onProgress: (ep: ExportProgress) => {
					if (ep.fileUrl) uploadedUrl = ep.fileUrl;
					onProgress({
						currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
						phase: "uploading", phaseProgress: 72 + Math.round(ep.progress * 0.13),
						completedCount: result.totalProcessed, templateId,
					});
				},
			});

			console.log(`[AutoClip] Step 5 complete: export+upload finished for "${variantTitle}", uploadedUrl=${uploadedUrl ? uploadedUrl.slice(0, 80) + "…" : "EMPTY"}`);

			// Guard: if uploadedUrl is still empty after export, fall back to source
			if (!uploadedUrl) {
				console.warn(`[AutoClip] uploadedUrl is empty after export for clip "${variantTitle}" — falling back to sourceVideoUrl`);
				uploadedUrl = sourceVideoUrl;
			}

			// ── Step 6: Generate social metadata ─────────────────────
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
				phase: "generating-meta", phaseProgress: 87, completedCount: result.totalProcessed,
				templateId,
			});

			let socialMeta: Record<string, unknown> = buildFallbackSocialMeta(seg, clipTitle);
			try {
				const { generateSocialWhereItFits } = await import("@/lib/social/meta-client");
				const duration = seg.end_sec - seg.start_sec;

				let completedPlatforms = 0;
				const meta = await generateSocialWhereItFits({
					transcript: seg.text || opts.transcriptText || "",
					clipTitle: clipTitle,
					durationSec: duration,
					sourceName: sourceVideoName,
					targetPlatforms: opts.targetPlatforms,
					aiSettings: opts.aiSettings,
					requiredTextRules: opts.requiredTextRules,
					brandCopy: opts.brandCopy,
					onPlatformComplete: (platform) => {
						completedPlatforms++;
						const totalPlatforms = opts.targetPlatforms?.length || 7;
						console.log(`[AutoClip] Social meta: ${platform} done (${completedPlatforms}/${totalPlatforms})`);
						onProgress({
							currentIndex: i, totalSegments: segments.length, clipTitle,
							phase: "generating-meta", phaseProgress: 87 + Math.floor(completedPlatforms * 1.1),
							completedCount: result.totalProcessed, templateId,
						});
					},
				});

				// Incremental generation always produces entries — check for real content
				if (meta?.platforms?.length > 0 && meta.platforms.some((p: { title?: string }) => p.title)) {
					socialMeta = meta as unknown as Record<string, unknown>;
					console.log(`[AutoClip] Social meta generated for ${meta.platforms.filter((p: { title?: string }) => p.title).length} platforms`);
				}
			} catch (metaErr) {
				console.warn("[AutoClip] Social meta generation failed, using fallback:", metaErr);
			}

			// ── Step 7: Finalize the claimed pipeline_queue row ──────
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
				phase: "saving", phaseProgress: 95, completedCount: result.totalProcessed,
				templateId,
			});

			console.log(`[AutoClip] Step 7: Finalizing clip "${variantTitle}" (uploadedUrl: ${uploadedUrl ? uploadedUrl.slice(0, 80) + "…" : "EMPTY"}, templateId: ${templateId})`);

			// Add ratio/group metadata to socialMeta for ALL non-source variants
			// (covers both face-tracking reframe AND zoomed-out layout)
			if (variant.ratio !== "source") {
				(socialMeta as Record<string, unknown>).clip_group_id = clipGroupId_key;
				(socialMeta as Record<string, unknown>).reframe_ratio = variant.ratio;
				(socialMeta as Record<string, unknown>).reframe_source_ratio = srcW > srcH ? "16:9" : srcH > srcW ? "9:16" : "1:1";
				(socialMeta as Record<string, unknown>).reframe_mode = variant.reframeResult ? "face-tracking" : "zoomed-out";
			}

			// ── Part B: persist the transcript baseline + source reference ──
			// generation_words = the exact words used for subtitles (edited if
			// present, else source words sliced to the clip range). Review uses
			// this to display the transcript and diff against edits. source_ref
			// lets Review fetch the full source transcript for extend/shrink.
			const generationWords = (segEditedWords && segEditedWords.length > 0
				? segEditedWords.filter((w) => !w.deleted)
				: (opts.transcriptWords ?? []).filter(
					(w) => w.end > seg.start_sec && w.start < seg.end_sec,
				)
			).map((w) => ({ text: w.text, start: w.start, end: w.end }));
			(socialMeta as Record<string, unknown>).generation_words = generationWords;
			(socialMeta as Record<string, unknown>).gen_start_sec = seg.start_sec;
			(socialMeta as Record<string, unknown>).gen_end_sec = seg.end_sec;
			if (opts.sourceProvider && opts.sourceFileId) {
				(socialMeta as Record<string, unknown>).source_ref = {
					provider: opts.sourceProvider,
					providerFileId: opts.sourceFileId,
				};
			}

			// Stop the heartbeat before finalizing so we don't refresh a lease
			// we're about to convert into a finished row.
			stopHeartbeat?.();
			stopHeartbeat = null;

			if (claimLost) {
				console.warn(`[AutoClip] Skipping finalize for "${variantTitle}" — claim was lost mid-render`);
			} else {
				const fin = await finalizeClaim({
					id: claimedId,
					claimToken: claimedToken,
					trimmedVideoUrl: uploadedUrl,
					templateId,
					socialMeta,
					clipTitle: variantTitle,
				});
				if (fin.ok) {
					console.log(`[AutoClip] ✅ Clip finalized in pipeline_queue: ${claimedId}`);
					result.queueItemIds.push(claimedId);
				} else if (fin.claimLost) {
					console.warn(`[AutoClip] ⚠️ Claim lost on finalize for "${variantTitle}" — another device finished it`);
				} else {
					console.error(`[AutoClip] ❌ Failed to finalize clip "${variantTitle}"`);
				}
			}

			// Claim is resolved (finalized or lost) — clear so the segment catch
			// doesn't try to release it.
			activeClaimId = null;
			activeClaimToken = null;

			result.totalProcessed++;
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle: variantTitle,
				phase: "done", phaseProgress: 100, completedCount: result.totalProcessed,
				templateId,
			});

			} // end for each ratio variant

		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`[AutoClip] Clip ${i + 1} failed:`, err);
			result.totalFailed++;
			// Release any in-flight claim so another device/run can retry it.
			stopHeartbeat?.();
			if (activeClaimId && activeClaimToken) {
				await releaseClaim({ id: activeClaimId, claimToken: activeClaimToken, error: msg });
			}
			onProgress({
				currentIndex: i, totalSegments: segments.length, clipTitle,
				phase: "error", phaseProgress: 0, error: msg,
				completedCount: result.totalProcessed,
			});
		}
	}

	return result;

		},
		{
			onWaiting: () => {
				onProgress({
					currentIndex: 0,
					totalSegments: segments.length,
					clipTitle: "Waiting for another generation to finish…",
					phase: "initializing",
					phaseProgress: 0,
					completedCount: 0,
				});
			},
		},
	);
}
