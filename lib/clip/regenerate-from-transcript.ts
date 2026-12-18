/**
 * regenerate-clip-from-transcript.ts — Rebuilds a clip's video + captions from
 * an edited word-level transcript (the "Regenerate" button in the Review card).
 *
 * Unlike regenerate-clip-video.ts (which only re-exports a saved template),
 * this path re-trims and re-subtitles from the new word boundaries so transcript
 * edits actually take effect. It reuses the shared buildClipIntoEditor helper so
 * the output geometry (reframe variant / top-bottom bars) and caption styling
 * match the original generation exactly.
 *
 * Scope: rebuilds video + captions only. It does NOT re-run clip detection or
 * touch social copy. The whole run is serialized through the Part A generation
 * queue (withGenerationLock) so it can't corrupt the shared editor store.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { withGenerationLock } from "@/lib/editor/generation-queue";
import { buildClipIntoEditor } from "@/lib/editor/build-clip-into-editor";
import {
	waitForEditorReady,
	saveProjectAsTemplate,
	chooseExportResolution,
} from "@/lib/editor/automation";
import { exportWithFallback, resetRun } from "@/lib/render/export-strategy";
import type { SubtitleSettings } from "@/lib/caption/subtitle-builder";
import type { ReframeSettings } from "@/lib/pipeline/pipeline-settings";

export interface TranscriptRegenWord {
	text: string;
	start: number;
	end: number;
	deleted?: boolean;
}

export interface TranscriptRegenProgress {
	phase: "loading" | "building" | "exporting" | "uploading" | "done" | "error";
	/** 0-100 */
	progress: number;
	message: string;
	error?: string;
	videoUrl?: string;
}

export interface RegenerateClipFromTranscriptOptions {
	queueItemId: string;
	sourceVideoUrl: string;
	sourceVideoName?: string;
	clipTitle?: string;
	/** Edited words (may include deleted entries). */
	words: TranscriptRegenWord[];
	startSec: number;
	endSec: number;
	/** social_meta.reframe_ratio — selects the per-ratio layout to rebuild. */
	reframeRatio?: string;
	subtitleSettings?: SubtitleSettings;
	reframeSettings?: ReframeSettings;
	context: MediaEditorContext;
	onProgress?: (p: TranscriptRegenProgress) => void;
	sourceProvider?: string;
	sourceFileId?: string;
	sourceId?: string;
}

export interface RegenerateClipFromTranscriptResult {
	trimmedVideoUrl: string;
	templateId: string;
	startSec: number;
	endSec: number;
	/** New baseline words (deleted filtered out) to persist as social_meta.generation_words. */
	generationWords: Array<{ text: string; start: number; end: number }>;
}

export async function regenerateClipFromTranscript(
	opts: RegenerateClipFromTranscriptOptions,
): Promise<RegenerateClipFromTranscriptResult> {
	const onProgress = opts.onProgress ?? (() => {});

	return withGenerationLock(
		async () => {
			onProgress({ phase: "loading", progress: 5, message: "Preparing editor…" });
			await waitForEditorReady();

			const ratio =
				opts.reframeRatio && opts.reframeRatio !== "source"
					? opts.reframeRatio
					: "source";
			const ratioConfig =
				ratio !== "source"
					? opts.reframeSettings?.ratioConfigs?.[ratio]
					: undefined;
			const title =
				opts.clipTitle ||
				`Clip ${opts.startSec.toFixed(0)}-${opts.endSec.toFixed(0)}s`;

			// ── Rebuild the clip into the editor (load + trim + layout + subtitles) ──
			// For non-source ratios, use the saved per-ratio videoLayout (zoomed-out /
			// top-bottom bars) — regeneration does not re-run face-tracking analysis.
			onProgress({ phase: "building", progress: 15, message: "Rebuilding clip…" });

			await buildClipIntoEditor({
				sourceVideoUrl: opts.sourceVideoUrl,
				videoName: `${title}.mp4`,
				srcW: 0,
				srcH: 0,
				startSec: opts.startSec,
				endSec: opts.endSec,
				ratio,
				ratioConfig,
				reframeResult: null,
				useZoomedOut: ratio !== "source",
				expandedFillMode: opts.reframeSettings?.expandedFillMode,
				subtitleSettings: opts.subtitleSettings,
				subtitleWords: opts.words,
			});

			// ── Save as template ──
			onProgress({ phase: "building", progress: 35, message: "Saving template…" });
			const templateId = await saveProjectAsTemplate(opts.context, `Clip: ${title}`);

			// ── Export ──
			onProgress({ phase: "exporting", progress: 45, message: "Exporting video…" });
			const { useProjectStore } = await import(
				"@/packages/actioneditor-editor/stores/project-store"
			);
			const projSettings = useProjectStore.getState().project.settings;
			let exportW = projSettings.width;
			let exportH = projSettings.height;
			if (ratio === "source") {
				const res = chooseExportResolution(projSettings.width, projSettings.height);
				exportW = res.width;
				exportH = res.height;
			}
			// Single-clip regeneration is its own run: probe the best export path fresh.
			resetRun();

			const exported = await exportWithFallback(exportW, exportH, {
				format: "mp4",
				codec: "h264",
				onProgress: (phase, pct) => {
					onProgress({
						phase: "exporting",
						progress: 45 + Math.round(pct * 0.35),
						message: `Exporting: ${phase} (${pct}%)`,
					});
				},
			});

			// ── Upload ──
			onProgress({ phase: "uploading", progress: 82, message: "Uploading video…" });
			const { exportAndUpload } = await import("@/lib/editor/export-bridge");

			let uploadedUrl = "";
			await exportAndUpload({
				exportBlob: exported.blob,
				format: "mp4",
				templateId,
				context: opts.context,
				onProgress: (ep) => {
					if (ep.fileUrl) uploadedUrl = ep.fileUrl;
					onProgress({
						phase: "uploading",
						progress: 82 + Math.round(ep.progress * 0.15),
						message: ep.phase,
					});
				},
			});

			if (!uploadedUrl) {
				throw new Error("Upload succeeded but no URL was returned");
			}

			const generationWords = opts.words
				.filter((w) => !w.deleted)
				.map((w) => ({ text: w.text, start: w.start, end: w.end }));

			onProgress({
				phase: "done",
				progress: 100,
				message: "Clip regenerated!",
				videoUrl: uploadedUrl,
			});

			return {
				trimmedVideoUrl: uploadedUrl,
				templateId,
				startSec: opts.startSec,
				endSec: opts.endSec,
				generationWords,
			};
		},
		{
			onWaiting: () => {
				onProgress({
					phase: "loading",
					progress: 0,
					message: "Waiting for another generation to finish…",
				});
			},
		},
	);
}
