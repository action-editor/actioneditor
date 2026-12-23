/**
 * reframe-clip.ts — Reframe a single liked clip's footage into one baked MP4 per
 * target aspect ratio, using the Aspect Ratios & Resizing (face-tracking) engine.
 *
 * This reuses the proven per-clip pieces from auto-clip-pipeline.ts (load → trim
 * → analyze → build → export → upload) but stops at the hosted footage URL: it
 * does NOT add captions/presenter, claim a queue row, or generate social meta.
 * The Bulk Generate liked-clips flow then feeds each returned URL into the
 * clip-source placeholder so captions / presenter / extra templates composite on
 * top (see combine.ts + BulkGeneratePlanner.tsx).
 *
 * Runs entirely in the browser (WebCodecs export) and serializes against other
 * store-mutating generation via the shared generation lock.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type { ReframeSettings } from "@/lib/pipeline/pipeline-settings";
import type { RatioOutput } from "./types";
import { exportAndUpload, type ExportProgress } from "@/lib/editor/export-bridge";
import {
	waitForEditorReady,
	loadClipProject,
	trimClipToRange,
	chooseExportResolution,
	extractClipWindowToBlob,
} from "@/lib/editor/automation";
import {
	exportWithFallback,
	resetRun,
	isDeepSeekDecodeFailure,
} from "@/lib/render/export-strategy";
import { buildClipIntoEditor } from "@/lib/editor/build-clip-into-editor";
import { withGenerationLock } from "@/lib/editor/generation-queue";
import { fetchIndexedTextForClip, TEXT_CLIPPED_ZOOM_OUT } from "@/lib/source/vision/reframe-text";
import { fetchTalkingSubjectsForClip } from "@/lib/source/vision/reframe-subjects";
import { chooseFraming, describeFraming, type ReframeFraming } from "./reframe-framing";

/** The label reframed footage is uploaded under: a working file, not something to keep in the outputs folder. */
export const REFRAME_FOOTAGE_LABEL = "reframe-footage";

export interface ReframeClipOptions {
	sourceVideoUrl: string;
	videoName: string;
	/** Clip window in the source video (seconds). */
	startSec: number;
	endSec: number;
	/** Source identity. With it, reframe keeps indexed on-screen text whole. */
	sourceProvider?: string;
	sourceFileId?: string;
	/** Aspect Ratios & Resizing settings (from bulkGenerate.reframe). */
	reframe: ReframeSettings;
	/**
	 * Concrete target ratios (id + dims) to reframe to. Empty (or reframe
	 * disabled) produces a single "source" variant at the clip's native size.
	 */
	ratios: RatioOutput[];
	context: MediaEditorContext;
	/** Progress label callback. */
	onPhase?: (msg: string) => void;
	signal?: AbortSignal;
}

export interface ReframeClipResult {
	/** ratioId (or "source") → hosted reframed footage MP4 URL. */
	urlsByRatio: Record<string, string>;
	/** Footage duration (seconds) = clip length. */
	durationSec: number;
	/** How each size was framed and why (reframe-framing.ts), in the order rendered. */
	framing: ReframeFraming[];
}

type ReframeEngineResult =
	import("@actioneditor/core/ai/auto-reframe-engine").ReframeResult;

/**
 * Reframe one clip's footage into a hosted MP4 per target ratio. Returns a map
 * of ratioId → URL (or a single "source" entry when reframe is disabled).
 */
/**
 * Clip start (seconds into the source) beyond which we skip the full-source
 * export entirely and pre-trim the clip window to a short, standalone MP4 first
 * (extractClipWindowToBlob: a short re-encoded cut) before reframing.
 *
 * Both WebCodecs/MediaBunny AND the HTMLVideoElement (CPU) decode paths can
 * silently return black frames when seeking deep into a long source at these
 * offsets (no throw, so the decode-health guard never fires and ships black
 * video with intact audio). Pre-trimming makes every subsequent seek shallow
 * (the clip becomes [0, duration]), which decodes reliably. We do this up front
 * for deep clips rather than waiting to catch a silent failure that never comes.
 */
const DEEP_SEEK_CPU_DECODE_SEC = 300;

/**
 * Sample a few frames from an exported MP4 blob. Returns true when the footage
 * is essentially black (decode painted nothing usable).
 *
 * Important: only count samples after a real `seeked` (or the initial
 * `loadeddata` frame). Headless Salad is slow — a seek timeout used to fall
 * through and draw an uncleared/black canvas, false-positive-failing good
 * exports. Preview/first-frame black while decoders latch is also common on
 * real devices — treat tiny blobs as the only hard size fail; do not use a
 * bitrate floor (it false-positived real short 9:16 encodes).
 */
async function exportedBlobLooksBlack(blob: Blob): Promise<boolean> {
	if (typeof document === "undefined") return blob.size < 80_000;
	// Tiny / empty exports are always bad.
	if (blob.size < 80_000) return true;
	const url = URL.createObjectURL(blob);
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	// Blob URLs are same-origin; crossOrigin=anonymous can break decode in
	// some headless Chromium builds without helping the sample.
	video.src = url;
	try {
		await new Promise<void>((resolve, reject) => {
			video.onloadeddata = () => resolve();
			video.onerror = () => reject(new Error("black-check load failed"));
			setTimeout(() => reject(new Error("black-check load timeout")), 15_000);
		});
		const duration = Number.isFinite(video.duration) ? video.duration : 0;
		if (duration <= 0) return true;
		const canvas = document.createElement("canvas");
		canvas.width = 64;
		canvas.height = 64;
		const ctx = canvas.getContext("2d", { willReadFrequently: true });
		if (!ctx) return true;

		const sampleCurrentFrame = (): number => {
			ctx.fillStyle = "#000";
			ctx.fillRect(0, 0, 64, 64);
			ctx.drawImage(video, 0, 0, 64, 64);
			const { data } = ctx.getImageData(0, 0, 64, 64);
			let sum = 0;
			for (let i = 0; i < data.length; i += 4) {
				// Rec. 601 luma
				sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
			}
			return sum / (data.length / 4);
		};

		/** Seek and wait for `seeked`; returns false on timeout/error (skip sample). */
		const seekForSample = async (t: number): Promise<boolean> => {
			if (Math.abs(video.currentTime - t) < 0.04) return true;
			return await new Promise<boolean>((resolve) => {
				let settled = false;
				const finish = (ok: boolean) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					video.removeEventListener("seeked", onSeeked);
					video.removeEventListener("error", onErr);
					resolve(ok);
				};
				const onSeeked = () => finish(true);
				const onErr = () => finish(false);
				const timer = setTimeout(() => finish(false), 8_000);
				video.addEventListener("seeked", onSeeked);
				video.addEventListener("error", onErr);
				try {
					video.currentTime = Math.min(t, Math.max(0, duration - 0.01));
				} catch {
					finish(false);
				}
			});
		};

		const times = [
			Math.min(0.25, duration * 0.1),
			Math.min(duration * 0.5, Math.max(0, duration - 0.05)),
			Math.max(0.05, duration - 0.25),
		];
		let darkSamples = 0;
		let samples = 0;
		// First sample: whatever loadeddata already decoded (no seek race).
		{
			const avg = sampleCurrentFrame();
			samples++;
			if (avg < 12) darkSamples++;
		}
		for (const t of times) {
			if (t < 0 || t > duration) continue;
			const ok = await seekForSample(t);
			if (!ok) continue;
			const avg = sampleCurrentFrame();
			samples++;
			if (avg < 12) darkSamples++;
		}
		// Couldn't seek anywhere usable — don't fail-closed on a check limitation
		// (that was shipping false "black" on Salad). Rely on the loadeddata sample
		// if we have it; otherwise assume not-black so a good encode can proceed.
		if (samples === 0) {
			console.warn(
				"[ReframeClip] black-check got no samples — skipping guard (blob size",
				blob.size,
				")",
			);
			return false;
		}
		return darkSamples >= Math.ceil(samples * 0.66);
	} catch (err) {
		// Load/decode of the *check* failed. Don't discard a large encode that
		// may be fine — Salad headless often flakes on secondary video elements.
		console.warn("[ReframeClip] black-check failed open:", err);
		return blob.size < 80_000;
	} finally {
		video.removeAttribute("src");
		video.load();
		URL.revokeObjectURL(url);
	}
}

export async function reframeClipToRatios(
	opts: ReframeClipOptions,
): Promise<ReframeClipResult> {
	const durationSec = Math.max(0, opts.endSec - opts.startSec);
	const urlsByRatio: Record<string, string> = {};
	// Always CPU for reframe footage encodes. WebCodecs/GPU has painted silent
	// black frames (audio intact, timeline preview looked fine) on Salad and on
	// normal browser tabs. Same OpenReel export path — not an FFmpeg-only bypass.
	const fullSourceExportOverrides = { initialRenderMode: "cpu" } as const;
	const shortClipExportOverrides = { initialRenderMode: "cpu" } as const;

	return withGenerationLock(async () => {
		await waitForEditorReady();
		resetRun();

		let srcW = 0;
		let srcH = 0;

		const reframeEnabled =
			!!opts.reframe?.enabled && opts.ratios.length > 0;
		const forceZoomedOut = opts.reframe?.forceZoomedOut ?? false;

		// ── Load + trim the source clip once (reused across ratio variants) ──
		// Salad and local browsers share this OpenReel path for feature parity
		// (reframe, overlays, captions, presenter). Do not short-circuit Salad
		// through FFmpeg-only trim — that drops planner composites.
		opts.onPhase?.("Loading footage…");
		const loaded = await loadClipProject({
			sourceVideoUrl: opts.sourceVideoUrl,
			videoName: opts.videoName,
		});
		srcW = loaded.width;
		srcH = loaded.height;
		opts.onPhase?.("Trimming footage…");
		await trimClipToRange(loaded.clipId, opts.startSec, opts.endSec);

		// ── Face-tracking analysis (skipped when reframe off or force-zoom-out) ──
		let reframeResults: Map<string, ReframeEngineResult> | null = null;
		let analysisError: string | undefined;
		const framing: ReframeFraming[] = [];
		if (reframeEnabled && !forceZoomedOut) {
			try {
				opts.onPhase?.("Analyzing footage…");
				const { initializeAutoReframeEngine } = await import(
					"@actioneditor/core/ai/auto-reframe-engine"
				);
				const engine = initializeAutoReframeEngine();
				await engine.initialize();

				const videoEl = document.createElement("video");
				videoEl.crossOrigin = "anonymous";
				videoEl.preload = "auto";
				videoEl.muted = true;
				videoEl.src = opts.sourceVideoUrl;
				await new Promise<void>((resolve, reject) => {
					videoEl.onloadeddata = () => resolve();
					videoEl.onerror = () =>
						reject(new Error("Failed to load video for reframing"));
					setTimeout(() => resolve(), 10000);
				});

				const ratios = opts.ratios.map(
					(r) => r.id,
				) as import("@actioneditor/core/ai/auto-reframe-engine").AspectRatioPreset[];
				const settings = {
					targetAspectRatio: ratios[0],
					followSubject: opts.reframe.followSubject,
					trackingSpeed: opts.reframe.trackingSpeed,
					smoothing: opts.reframe.smoothing,
					centerBias: opts.reframe.centerBias,
					padding: opts.reframe.padding ?? 0.1,
					outputQuality: opts.reframe.outputQuality as
						| import("@actioneditor/core/ai/auto-reframe-engine").OutputQuality
						| undefined,
					textAwareExpansion: opts.reframe.textAwareExpansion,
					expandedFillMode: opts.reframe.expandedFillMode as
						| import("@actioneditor/core/ai/auto-reframe-engine").ExpandedFillMode
						| undefined,
				};

				const textRegions = await fetchIndexedTextForClip({
					provider: opts.sourceProvider,
					fileId: opts.sourceFileId,
					startSec: opts.startSec,
					endSec: opts.endSec,
					videoWidth: videoEl.videoWidth || srcW,
					videoHeight: videoEl.videoHeight || srcH,
				});
				// Who is talking, when the file's index and who-is-talking pass say:
				// each shot is then framed on that person.
				const subjects = await fetchTalkingSubjectsForClip({
					provider: opts.sourceProvider,
					fileId: opts.sourceFileId,
					startSec: opts.startSec,
					endSec: opts.endSec,
					videoWidth: videoEl.videoWidth || srcW,
					videoHeight: videoEl.videoHeight || srcH,
				});

				reframeResults = await engine.analyzeForMultipleRatios(
					videoEl,
					ratios,
					settings,
					() => opts.onPhase?.("Analyzing footage…"),
					{
						startTime: opts.startSec,
						endTime: opts.endSec,
						sampleInterval: 5,
						textRegions,
						subjects,
					},
				);

				videoEl.src = "";
				videoEl.remove();
			} catch (err) {
				console.warn("[ReframeClip] Reframe analysis failed (non-fatal):", err);
				analysisError = err instanceof Error ? err.message : String(err);
				reframeResults = null;
			}
		}

		// ── Resolve ratio variants (mirrors auto-clip-pipeline) ──
		// When reframe is enabled we ALWAYS produce one variant per target ratio,
		// even if face-tracking analysis produced nothing (force-zoom-out, or the
		// analysis failed/was skipped). Those variants carry a null reframeResult
		// and fall back to a zoomed-out layout below, so the output is still the
		// requested ratio (e.g. vertical) rather than the source (horizontal).
		const variants: Array<{ ratio: string; reframeResult: ReframeEngineResult | null }> = [];
		if (reframeResults && reframeResults.size > 0) {
			for (const [ratio, rf] of reframeResults) variants.push({ ratio, reframeResult: rf });
		} else if (reframeEnabled) {
			for (const r of opts.ratios) variants.push({ ratio: r.id, reframeResult: null });
		} else {
			variants.push({ ratio: "source", reframeResult: null });
		}

		const jitterThreshold = opts.reframe?.jitterThreshold ?? 0.8;
		// Always start on the pre-trimmed short-clip + CPU path. Full-source
		// WebCodecs/GPU encodes have shipped silent-black MP4s (audio intact,
		// preview looked fine) on both Salad and normal browser tabs — the
		// black-check used to soft-continue and the planner composited disclaimer
		// text over black. Short-clip keeps seeks shallow; CPU avoids the GPU
		// paint bug. Deep-seek / Salad used to be the only triggers for this.
		let preferShortSource = true;

		for (let vi = 0; vi < variants.length; vi++) {
			if (opts.signal?.aborted) break;
			const variant = variants[vi];
			const ratioConfig = opts.reframe?.ratioConfigs?.[variant.ratio];
			// The whole picture for the whole clip when that is forced, when the
			// analysis gave nothing, or when its window was too jittery or cut text
			// off (reframe-framing.ts). The note says which, for the run's result.
			const chosen = chooseFraming({
				ratio: variant.ratio,
				reframeEnabled,
				forceZoomedOut,
				result: variant.reframeResult,
				jitterThreshold,
				textClippedLimit: TEXT_CLIPPED_ZOOM_OUT,
				analysisError,
			});
			const useZoomedOut = chosen.useZoomedOut;
			framing.push(chosen.framing);
			console.log(`[ReframeClip] ${describeFraming(chosen.framing)}`);

			const expandedFillMode = opts.reframe?.expandedFillMode as
				| "blur"
				| "black"
				| undefined;

			// Build the variant into the editor (reuse the loaded/trimmed project
			// for the first variant; reload for subsequent ratios).
			await buildClipIntoEditor({
				sourceVideoUrl: opts.sourceVideoUrl,
				videoName: opts.videoName,
				srcW,
				srcH,
				startSec: opts.startSec,
				endSec: opts.endSec,
				ratio: variant.ratio,
				ratioConfig,
				reframeResult: variant.reframeResult,
				useZoomedOut,
				expandedFillMode,
				overlayLayers: ratioConfig?.overlayLayers,
				context: opts.context,
				preloadedClipId: vi === 0 ? loaded.clipId : undefined,
			});

			const { useProjectStore } = await import(
				"@/packages/actioneditor-editor/stores/project-store"
			);
			const exportRes = chooseExportResolution(srcW, srcH);
			const computeExportDims = () => {
				const projSettings = useProjectStore.getState().project.settings;
				const useProjDims = variant.ratio !== "source";
				return {
					w: useProjDims ? projSettings.width : exportRes.width,
					h: useProjDims ? projSettings.height : exportRes.height,
				};
			};

			const reportExportProgress = (phase: string, pct: number) =>
				opts.onPhase?.(`Rendering footage ${Math.round(pct)}%`);

			// Decode-robust fallback: rebuild from a short pre-trimmed clip when a
			// deep seek into a long source fails to decode (see auto-clip-pipeline).
			const buildShortClipAndExport = async (): ReturnType<typeof exportWithFallback> => {
				opts.onPhase?.("Trimming footage…");
				const shortBlob = await extractClipWindowToBlob(
					opts.sourceVideoUrl,
					opts.startSec,
					opts.endSec,
					() => opts.onPhase?.("Trimming footage…"),
				);
				const shortUrl = URL.createObjectURL(shortBlob);
				try {
					await buildClipIntoEditor({
						sourceVideoUrl: shortUrl,
						videoName: opts.videoName,
						srcW,
						srcH,
						startSec: 0,
						endSec: durationSec,
						ratio: variant.ratio,
						ratioConfig,
						reframeResult: variant.reframeResult,
						useZoomedOut,
						expandedFillMode,
						overlayLayers: ratioConfig?.overlayLayers,
						context: opts.context,
						preloadedClipId: undefined,
					});
					resetRun();
					const dims = computeExportDims();
					// Bitrate omitted → exportWithFallback scales it to the encoded
					// resolution (so 4K/1440p footage isn't starved at a flat rate).
					// Always CPU here: the log/"CPU path" retry is meaningless if we
					// stay on WebCodecs/GPU (Salad paints silent black under auto).
					return await exportWithFallback(
						dims.w,
						dims.h,
						{
							format: "mp4",
							codec: "h264",
							onProgress: reportExportProgress,
						},
						shortClipExportOverrides,
					);
				} finally {
					URL.revokeObjectURL(shortUrl);
				}
			};

			let exported: Awaited<ReturnType<typeof exportWithFallback>>;
			if (preferShortSource) {
				exported = await buildShortClipAndExport();
			} else {
				const dims = computeExportDims();
				try {
					exported = await exportWithFallback(
						dims.w,
						dims.h,
						{
							format: "mp4",
							codec: "h264",
							onProgress: reportExportProgress,
						},
						fullSourceExportOverrides,
					);
				} catch (exportErr) {
					if (
						isDeepSeekDecodeFailure(exportErr) ||
						opts.startSec > DEEP_SEEK_CPU_DECODE_SEC
					) {
						preferShortSource = true;
						exported = await buildShortClipAndExport();
					} else {
						throw exportErr;
					}
				}
			}

			// Black-frame guard. Tiny blobs (<80KB) are definitive failures.
			// Canvas sampling can false-positive on slow devices, so for larger
			// blobs we retry once via short-clip CPU; if still black / tiny, FAIL
			// closed — soft-continue previously shipped Coinbase shorts that were
			// disclaimer-on-black for the full duration.
			if (await exportedBlobLooksBlack(exported.blob)) {
				if (!preferShortSource) {
					console.warn(
						"[ReframeClip] Export looked black — retrying via short-clip CPU path",
					);
					preferShortSource = true;
					exported = await buildShortClipAndExport();
				}
				if (await exportedBlobLooksBlack(exported.blob)) {
					const tiny = exported.blob.size < 80_000;
					const msg =
						`Reframe export is black after short-clip CPU retry ` +
						`(blob ${exported.blob.size} bytes, ratio ${variant.ratio}). ` +
						(tiny
							? "File is far too small for real footage."
							: "Frame sampling saw mostly black.");
					console.error(`[ReframeClip] ${msg}`);
					throw new Error(msg);
				}
			}

			// The Claude artifact keeps everything in this browser: the trimmed footage is used from
			// memory for this run, never uploaded (it has no server to send it to).
			const { isClaudeArtifact } = await import("@/lib/llm/backends/claude-plan-backend");
			if (isClaudeArtifact()) {
				urlsByRatio[variant.ratio] = URL.createObjectURL(exported.blob);
				continue;
			}
			opts.onPhase?.("Uploading footage…");
			let uploadedUrl = "";
			await exportAndUpload({
				exportBlob: exported.blob,
				format: "mp4",
				// No template to attach to: this is an intermediate footage upload, sent under a label
				// (isUploadLabel in lib/upload/presigned.ts). An empty id was refused by the server
				// ("filename and template_id are required"), which failed every reframed clip.
				templateId: REFRAME_FOOTAGE_LABEL,
				context: opts.context,
				onProgress: (ep: ExportProgress) => {
					if (ep.fileUrl) uploadedUrl = ep.fileUrl;
				},
			});
			if (!uploadedUrl) throw new Error("Footage upload returned no URL");
			urlsByRatio[variant.ratio] = uploadedUrl;
		}

		return { urlsByRatio, durationSec, framing };
	});
}
