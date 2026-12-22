/**
 * mcp-export-ops.ts — the export half of the editor MCP surface.
 *
 * The editor menu grew a unified "kind → format → size" export (video, audio,
 * still, animated GIF) with a persist-once source upscale in front of it. This
 * module is the same thing for an agent: every option the dialog offers is
 * reachable without a human clicking it, sized by the SAME
 * `resolveExportDimensions` the dialog uses so `width: 1000` means the same
 * pixels in both places.
 *
 * These sit beside the editing ops of `mcp-editor-ops.ts` (one file per area in
 * mcp-editor-ops/); they are ordinary editor-session ops and mutate/read the
 * same `useProjectStore` singleton.
 */

import {
	type ExportRequest,
	exportRequestExtension,
} from "../editor/export-request";
import {
	clampGifExportRange,
	DEFAULT_GIF_SETTINGS,
	findSourcesNeedingUpscale,
	MAX_GIF_DURATION_SECONDS,
	resolveExportDimensions,
	type SourceUpscaleScan,
} from "@actioneditor/core";
import type { MediaItem, Project } from "@actioneditor/core";
import type { SourceUpscaler } from "./export-source-prepare";
import { getEditorHost } from "@/packages/editor-host";
import { fontsMissingWarning } from "@/lib/fonts/web-fonts";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { num, str } from "./mcp-arg-coercion";

export interface OpProgress {
	phase: string;
	message: string;
	progress: number;
}
type Report = (p: OpProgress) => void;
const noop: Report = () => {};

/**
 * Size args, resolved the same way for every export tool.
 *
 * `quality` is the MCP ladder (`480p`…`4k`, `project`, `auto`); `width`/`height`
 * are exact pixels and win over it. Passing ONE axis is a real request — the
 * other follows the project's aspect ratio. The old still tools left the unset
 * axis at the project height, which turned `width: 1000` on a 16:9 project into
 * a 1000×1080 squash.
 */
export function resolveSizeArgs(
	args: Record<string, unknown>,
	project: Project,
	even: boolean,
): { width: number; height: number; sizeSource: string } {
	const projectWidth = project.settings?.width ?? 0;
	const projectHeight = project.settings?.height ?? 0;
	if (!projectWidth || !projectHeight) {
		throw new Error(
			"Project has no canvas size — settings.width/height are missing. Start the session with editor_begin (or pass width and height) before exporting. Falling back to a default would silently return a 1920x1080 file for a 9:16 project.",
		);
	}
	const quality = str(args.quality) || str(args.outputQuality);
	const resolved = resolveExportDimensions({
		projectWidth,
		projectHeight,
		quality: quality || undefined,
		width: typeof args.width === "number" ? args.width : undefined,
		height: typeof args.height === "number" ? args.height : undefined,
		even,
	});
	return {
		width: resolved.width,
		height: resolved.height,
		sizeSource: resolved.source,
	};
}

/** Lineage fields for a clip/media result, when the item is a prepared child. */
export function clipLineageDetail(
	media: MediaItem | undefined,
): Record<string, unknown> {
	const lineage = media?.sourceLineage;
	if (!lineage) return {};
	return {
		sourceLineage: {
			parentMediaId: lineage.parentMediaId,
			windowStartSec: lineage.windowStartSec,
			windowEndSec: lineage.windowEndSec,
			parentWidth: lineage.parentWidth,
			parentHeight: lineage.parentHeight,
			...(lineage.upscaledTo ? { upscaledTo: lineage.upscaledTo } : {}),
			...(lineage.transcript ? { transcript: lineage.transcript } : {}),
			note: "This clip sits on a short upscaled copy. Transcribe / search the PARENT (parentMediaId) and convert times with parentTime - windowStartSec.",
		},
	};
}

async function getStore() {
	const { useProjectStore } = await import("../stores/project-store");
	return useProjectStore;
}

async function readyProject(report: Report): Promise<Project> {
	const { waitForEditorReady } = await import("@/lib/editor/automation");
	await waitForEditorReady();
	const { hydrateProjectMediaBlobs } = await import(
		"@/lib/media/hydrate-project-blobs"
	);
	await hydrateProjectMediaBlobs({
		requireVideoBlobs: true,
		onProgress: (message) => report({ phase: "loading", message, progress: 20 }),
	});
	const store = await getStore();
	return store.getState().project;
}

/** The editor playhead, for `usePlayhead`. */
async function playheadTime(): Promise<number> {
	try {
		const { useTimelineStore } = await import("../stores/timeline-store");
		return Math.max(0, useTimelineStore.getState().playheadPosition ?? 0);
	} catch {
		return 0;
	}
}

/**
 * `time` for a still, or the in-point for a GIF.
 *
 * `usePlayhead` is what makes "grab the frame I'm looking at" a single call —
 * without it an agent has to read `editor_state`, do arithmetic, and hope the
 * user did not scrub in between.
 */
export async function resolveTimeArg(
	args: Record<string, unknown>,
	key = "time",
): Promise<number> {
	if (args.usePlayhead === true) return playheadTime();
	return Math.max(0, num(args[key], 0));
}

// ─── Source upscale (persist-once, before the encode) ────────────────────────

function scanSummary(scan: SourceUpscaleScan) {
	return {
		targetWidth: scan.targetWidth,
		targetHeight: scan.targetHeight,
		totalChunks: scan.totalChunks,
		sources: scan.needs.map((n) => ({
			key: n.key,
			action: n.action,
			clipIds: n.clipIds,
			mediaType: n.mediaType,
			parentMediaId: n.parentMediaId,
			name: n.parentName,
			sourceWidth: n.parentWidth,
			sourceHeight: n.parentHeight,
			windowStartSec: Number(n.windowStartSec.toFixed(3)),
			windowEndSec: Number(n.windowEndSec.toFixed(3)),
			windowDurationSec: Number(n.windowDurationSec.toFixed(3)),
			scale: n.scale,
			chunks: n.chunks,
			...(n.reuseMediaId ? { reuseMediaId: n.reuseMediaId } : {}),
			...(n.transcript ? { transcript: n.transcript } : {}),
		})),
		alreadyPrepared: scan.skipped.map((s) => ({
			mediaId: s.mediaId,
			name: s.name,
			reason: s.reason,
			width: s.width,
			height: s.height,
			clipIds: s.clipIds,
		})),
	};
}

/**
 * Why a guest's footage is not sharpened. The upscaler (Real-ESRGAN) runs on
 * this computer (the desktop app's Local AI), on the person's own Hugging
 * Face, or on our servers (an account); a guest with neither of the first two
 * gets the export scaling the footage to size in this browser instead, as the
 * export dialog does (Toolbar.tsx runSourcePrepare).
 */
export function guestSharpenNote(count: number, width: number, height: number): string {
	return `${count} source(s) are smaller than ${width}x${height}. Sharpening them needs the desktop app's Local AI Upscale, a connected Hugging Face, or a free account (our servers), so the export scales this footage to size on this device instead. Nothing was uploaded.`;
}

/** Where a prepare ran, in words, for a tool's answer. */
function ranOn(upscaler: SourceUpscaler): string {
	return upscaler.where === "computer" ? "this computer (Local AI)" : upscaler.where === "huggingface" ? "your Hugging Face" : "our GPU boxes";
}

/** `editor_list_export_sources` — what a given export size would have to sharpen. */
export async function listExportSources(args: Record<string, unknown>) {
	const store = await getStore();
	const project = store.getState().project;
	const { width, height } = resolveSizeArgs(args, project, true);
	const scan = findSourcesNeedingUpscale(project, width, height);

	const { pickSourceUpscaler } = await import("./export-source-prepare");
	const upscaler = scan.needs.length ? await pickSourceUpscaler() : null;
	const boxReady = upscaler !== null;

	return {
		ok: true,
		...scanSummary(scan),
		boxReady,
		...(upscaler ? { runsOn: ranOn(upscaler) } : {}),
		note: scan.needs.length
			? upscaler
				? `Call editor_prepare_export_sources with the same size, then export. It runs on ${ranOn(upscaler)}.`
				: !getEditorHost().compute.cloud
					? guestSharpenNote(scan.needs.length, width, height)
					: "No GPU box with the realesrgan bundle is up, and neither Local AI's Upscale nor a Hugging Face connection is here. Run worker_status, then worker_prefetch bundle 'realesrgan'. You can still export — the composite Lanczos pass is the softer fallback."
			: "Nothing to upscale at this size.",
	};
}

/** Shared wiring so prepare works the same from a tool call and from the dialog. */
async function runPrepare(
	scan: SourceUpscaleScan,
	context: MediaEditorContext,
	report: Report,
	baseProgress: number,
	span: number,
	upscaler: SourceUpscaler,
) {
	const store = await getStore();
	const { prepareExportSources } = await import("./export-source-prepare");
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");

	return prepareExportSources(scan, {
		upscaler,
		uploadBlob: (blob, filename, contentType) =>
			uploadMediaBlob({
				blob,
				filename,
				contentType,
				templateId: "export-source",
				context,
			}),
		getProject: () => store.getState().project,
		addMediaItem: store.getState().addMediaItem,
		setMediaSourceLineage: store.getState().setMediaSourceLineage,
		retargetClipMedia: store.getState().retargetClipMedia,
		onProgress: (p) =>
			report({
				phase: "upscaling",
				message: `Upscaling ${p.index}/${p.total} — ${p.message}`,
				progress:
					baseProgress +
					(p.totalChunks > 0 ? (p.chunksDone / p.totalChunks) * span : 0),
			}),
	});
}

/** `editor_prepare_export_sources` — materialize + Real-ESRGAN + retarget. */
export async function prepareExportSourcesOp(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const store = await getStore();
	const project = await readyProject(report);
	const { width, height } = resolveSizeArgs(args, project, true);
	const scan = findSourcesNeedingUpscale(project, width, height);

	if (scan.needs.length === 0) {
		return {
			ok: true,
			prepared: [],
			skipped: scanSummary(scan).alreadyPrepared,
			targetWidth: width,
			targetHeight: height,
			note: "Every source already meets that size — nothing to do.",
		};
	}
	// A guest sharpens only on this computer or their own Hugging Face; with
	// neither, nothing is sent anywhere: no upload, no upscaler job.
	const { pickSourceUpscaler } = await import("./export-source-prepare");
	const upscaler = await pickSourceUpscaler();
	if (!upscaler && !getEditorHost().compute.cloud) {
		return {
			ok: true,
			prepared: [],
			skipped: scanSummary(scan).alreadyPrepared,
			targetWidth: width,
			targetHeight: height,
			note: guestSharpenNote(scan.needs.length, width, height),
		};
	}

	// An account with nowhere up still asks our boxes, as before: the job says why it failed.
	const result = await runPrepare(scan, context, report, 25, 70, upscaler ?? { where: "cloud" });
	report({ phase: "done", message: "Sources prepared", progress: 100 });

	const library = store.getState().project.mediaLibrary.items;
	return {
		ok: result.ok,
		ranOn: ranOn(upscaler ?? { where: "cloud" }),
		targetWidth: width,
		targetHeight: height,
		prepared: result.prepared.map((p) => ({
			...p,
			clipIds: [...p.clipIds],
			...clipLineageDetail(library.find((m) => m.id === p.childMediaId)),
		})),
		failed: result.failed,
		skipped: scanSummary(scan).alreadyPrepared,
		...(result.ok
			? {}
			: {
					note: "Stopped after a failure so the export is not a silent mix of sharp and soft footage. Children that did land are kept and will be reused on the next attempt.",
				}),
	};
}

/**
 * Run prepare inline for an export tool.
 *
 * Defaults to on whenever anything is below the export size, because the
 * alternative — a 4K file built from 720p footage — is the exact complaint the
 * feature exists to answer. `prepareSources: false` opts out.
 */
export async function maybePrepare(
	args: Record<string, unknown>,
	context: MediaEditorContext,
	project: Project,
	width: number,
	height: number,
	report: Report,
): Promise<{ prepared: number; skippedReason?: string }> {
	if (args.prepareSources === false) return { prepared: 0 };
	const scan = findSourcesNeedingUpscale(project, width, height);
	if (scan.needs.length === 0) return { prepared: 0 };
	const { pickSourceUpscaler } = await import("./export-source-prepare");
	const upscaler = await pickSourceUpscaler();
	if (!upscaler && !getEditorHost().compute.cloud) {
		if (args.prepareSources === true) {
			throw new Error(
				`${scan.needs.length} source(s) are smaller than ${width}x${height}, and sharpening them needs the desktop app's Local AI Upscale, a connected Hugging Face, or a free account (our servers). Nothing was exported or uploaded. Leave prepareSources out (or pass false) to export with this footage scaled to size on this device.`,
			);
		}
		return { prepared: 0, skippedReason: guestSharpenNote(scan.needs.length, width, height) };
	}

	if (!upscaler) {
		if (args.prepareSources === true) {
			throw new Error(
				`${scan.needs.length} source(s) are below ${width}x${height} but no GPU box with the realesrgan bundle is up. Run worker_status, then worker_prefetch bundle 'realesrgan' — or pass prepareSources:false to encode with the softer Lanczos fallback.`,
			);
		}
		return {
			prepared: 0,
			skippedReason: `${scan.needs.length} source(s) are below ${width}x${height} and no GPU box with realesrgan is up — encoded with the Lanczos fallback instead.`,
		};
	}

	const result = await runPrepare(scan, context, report, 10, 35, upscaler);
	if (!result.ok) {
		const failed = result.failed[0];
		throw new Error(
			`Source upscale failed on ${failed?.name ?? "a clip"}: ${failed?.reason ?? "unknown error"}. Nothing was exported — a mix of 4K and 720p footage is worse than no file.`,
		);
	}
	return { prepared: result.prepared.length };
}

// ─── Video ───────────────────────────────────────────────────────────────────

const VIDEO_FORMATS = ["mp4", "webm", "mov"] as const;
const VIDEO_CODECS = ["h264", "h265", "vp9", "av1"] as const;

/** The codec that actually muxes into a container, when the caller did not say. */
function defaultCodec(format: "mp4" | "webm" | "mov"): "h264" | "vp9" {
	return format === "webm" ? "vp9" : "h264";
}

export function resolveVideoFormat(args: Record<string, unknown>): {
	format: "mp4" | "webm" | "mov";
	codec: "h264" | "h265" | "vp9" | "av1";
} {
	const format = (
		VIDEO_FORMATS.includes(str(args.format) as (typeof VIDEO_FORMATS)[number])
			? str(args.format)
			: "mp4"
	) as "mp4" | "webm" | "mov";
	const codec = (
		VIDEO_CODECS.includes(str(args.codec) as (typeof VIDEO_CODECS)[number])
			? str(args.codec)
			: defaultCodec(format)
	) as "h264" | "h265" | "vp9" | "av1";
	return { format, codec };
}

/**
 * `fastExport` on the render tools: copy untouched source video instead of
 * encoding it again (copy-join-plan.ts). "auto" copies only when the footage
 * already is the size and codec asked for; "source" takes them from the
 * footage; "off" is the normal export. Nothing asked is "long": "auto" for a
 * timeline of ten minutes or more, the normal export for a shorter one.
 */
export function resolveFastExport(
	args: Record<string, unknown>,
): "auto" | "source" | "long" | undefined {
	if (args.fastExport === undefined || args.fastExport === null || args.fastExport === "") return "long";
	const value = str(args.fastExport).toLowerCase();
	if (args.fastExport === true || value === "auto") return "auto";
	return value === "source" ? "source" : undefined;
}

/**
 * A guest's render stays on this device: there is no account to upload it to.
 * It is saved to this computer the way the Export button saves it, and the
 * result says so in place of a URL.
 */
async function keepGuestRender(blob: Blob, filename: string) {
	const { saveBlobToComputer } = await import("./save-to-computer");
	await saveBlobToComputer(blob, filename);
	return {
		savedTo: "this computer" as const,
		filename,
		note: "Rendered in this browser and saved to this computer's downloads. Nothing was uploaded.",
	};
}

/** `editor_export_video` — the live project to MP4/WebM/MOV at any size. */
export async function exportCurrentProjectVideo(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const project = await readyProject(report);
	const { width, height, sizeSource } = resolveSizeArgs(args, project, true);
	const { format, codec } = resolveVideoFormat(args);
	// Unset keeps the project's rate, as the export does (this used to assume 30).
	const requestedFrameRate =
		typeof args.frameRate === "number" && args.frameRate > 0
			? Math.round(args.frameRate)
			: undefined;

	// The encoder holds VP9/AV1/HEVC and anything over two minutes to 1080p
	// (30 fps when long), measuring the length its own way. Plan that before
	// the source upscale, which otherwise spent GPU minutes on pixels the file
	// would never have. exportWithFallback applies and reports the same plan.
	const { planProjectVideoExport } = await import("@/lib/editor/automation");
	const plan = await planProjectVideoExport({
		width,
		height,
		frameRate: requestedFrameRate,
		codec,
	});

	// A fast export keeps the footage as it is, so sharpening it first is only
	// done when asked for by name.
	const copyJoin = resolveFastExport(args);
	const prepare = await maybePrepare(
		copyJoin && copyJoin !== "long" && args.prepareSources !== true
			? { ...args, prepareSources: false }
			: args,
		context,
		project,
		plan.width,
		plan.height,
		report,
	);

	const { exportWithFallback } = await import("@/lib/render/export-strategy");
	const { exportAndUpload } = await import("@/lib/editor/export-bridge");
	const { renderedVideoFields } = await import("@/lib/render/video-fields");

	report({ phase: "rendering", message: "Encoding video…", progress: 45 });
	const exported = await exportWithFallback(width, height, {
		format,
		codec,
		frameRate: requestedFrameRate,
		...(copyJoin ? { copyJoin } : {}),
		onProgress: (phase, progress) =>
			report({
				phase,
				message: `${phase} ${Math.round(progress)}%`,
				progress: 45 + progress * 0.4,
			}),
	});

	let videoUrl = "";
	const kept = !getEditorHost().storage.account
		? await keepGuestRender(exported.blob, `${project.name || "export"}.${format}`)
		: null;
	if (!kept) {
		report({ phase: "uploading", message: "Uploading video…", progress: 88 });
		await exportAndUpload({
			exportBlob: exported.blob,
			format,
			templateId: "editor-export",
			context,
			onProgress: (s) => {
				if (s.fileUrl) videoUrl = s.fileUrl;
			},
		});
		if (!videoUrl) throw new Error("Upload finished but returned no URL");
	}

	report({ phase: "done", message: "Video ready", progress: 100 });
	const quality = str(args.quality) || str(args.outputQuality);
	return {
		ok: true,
		...(kept ? { ...kept, fileSize: exported.blob.size } : { videoUrl }),
		format,
		// A fast export in "source" mode writes the footage's codec.
		codec: exported.output?.copyJoin ? exported.output.codec : codec,
		// width, height, frameRate, durationSec and quality are the file's; a
		// render held by the ceiling adds capped / cappedFrom / cappedReason /
		// requested*, and `notice` says it in a sentence.
		...renderedVideoFields(exported, {
			requestedQuality:
				sizeSource === "quality" || sizeSource === "project" ? quality || null : null,
		}),
		sizeSource,
		preparedSources: prepare.prepared,
		...(prepare.skippedReason ? { warning: prepare.skippedReason } : {}),
		...(exported.fontsMissing?.length
			? {
					fontsMissing: exported.fontsMissing,
					fontsWarning: fontsMissingWarning(exported.fontsMissing),
				}
			: {}),
	};
}

// ─── Audio ───────────────────────────────────────────────────────────────────

const AUDIO_FORMATS = ["wav", "aac", "mp3", "flac", "ogg"] as const;
const AUDIO_MIME: Record<string, string> = {
	wav: "audio/wav",
	aac: "audio/aac",
	mp3: "audio/mpeg",
	flac: "audio/flac",
	ogg: "audio/ogg",
};

/** `editor_export_audio` — the timeline mix, no video encode. */
export async function exportCurrentProjectAudio(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const project = await readyProject(report);
	const format = (
		AUDIO_FORMATS.includes(str(args.format) as (typeof AUDIO_FORMATS)[number])
			? str(args.format)
			: "wav"
	) as (typeof AUDIO_FORMATS)[number];

	const { getExportEngine } = await import("@actioneditor/core");
	const engine = getExportEngine();
	await engine.initialize();

	report({ phase: "rendering", message: "Mixing audio…", progress: 40 });
	const generator = engine.exportAudio(project, {
		format,
		sampleRate: ([44100, 48000, 96000] as const).includes(
			args.sampleRate as 44100,
		)
			? (args.sampleRate as 44100 | 48000 | 96000)
			: 48000,
		bitDepth: 16,
		bitrate:
			typeof args.bitrate === "number" && args.bitrate > 0
				? Math.round(args.bitrate)
				: 256,
		channels: 2,
	});

	let result: Awaited<ReturnType<typeof engine.exportAudio>> extends AsyncGenerator<
		unknown,
		infer R
	>
		? R
		: never;
	for (;;) {
		const step = await generator.next();
		if (step.done) {
			result = step.value;
			break;
		}
		report({
			phase: step.value.phase,
			message: `${step.value.phase} ${Math.round(step.value.progress * 100)}%`,
			progress: 40 + step.value.progress * 45,
		});
	}
	if (!result.success || !result.blob) {
		throw new Error(result.error?.message || "Audio export failed");
	}

	const filename = `${project.name || "export"}.${format}`;
	const kept = !getEditorHost().storage.account ? await keepGuestRender(result.blob, filename) : null;
	let audioUrl = "";
	if (!kept) {
		report({ phase: "uploading", message: "Uploading audio…", progress: 90 });
		const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
		audioUrl = await uploadMediaBlob({
			blob: result.blob,
			filename,
			contentType: AUDIO_MIME[format] ?? "audio/wav",
			templateId: "editor-export",
			context,
		});
	}

	report({ phase: "done", message: "Audio ready", progress: 100 });
	return {
		ok: true,
		...(kept ?? { audioUrl }),
		format,
		durationSec: project.timeline?.duration ?? 0,
		fileSize: result.blob.size,
	};
}

// ─── Animated GIF ────────────────────────────────────────────────────────────

/**
 * `editor_render_gif` — a short silent loop of the timeline.
 *
 * Capped at {@link MAX_GIF_DURATION_SECONDS}: GIF is an indexed-colour,
 * intra-only format, so a minute at 1080p is a hundred-megabyte file nobody
 * wanted. The clamp is shared with the dialog so both refuse the same range.
 */
export async function renderCurrentProjectGif(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
) {
	const project = await readyProject(report);
	const { width, height, sizeSource } = resolveSizeArgs(args, project, true);

	const timelineDuration = project.timeline?.duration ?? 0;
	const startTime = await resolveTimeArg(args, "startTime");
	const requestedEnd =
		typeof args.endTime === "number"
			? args.endTime
			: typeof args.duration === "number"
				? startTime + args.duration
				: startTime + DEFAULT_GIF_SETTINGS.endTime;
	const range = clampGifExportRange(startTime, requestedEnd, timelineDuration);
	const clamped =
		Math.abs(range.endTime - requestedEnd) > 0.01 ||
		Math.abs(range.startTime - startTime) > 0.01;

	const frameRate =
		typeof args.frameRate === "number" && args.frameRate > 0
			? Math.round(args.frameRate)
			: DEFAULT_GIF_SETTINGS.frameRate;

	const prepare = await maybePrepare(
		args,
		context,
		project,
		width,
		height,
		report,
	);

	const hideCaptions = args.hideCaptions === true;
	const store = await getStore();
	const base = store.getState().project;
	const renderProject = hideCaptions
		? {
				...base,
				timeline: {
					...base.timeline,
					subtitles: [],
					tracks: base.timeline.tracks.map((t) =>
						t.type === "captions" ? { ...t, hidden: true } : t,
					),
				},
			}
		: base;

	// Fonts before the first frame, as for a still or a video: this page may
	// never have asked for them (lib/fonts/render-fonts.ts).
	const { ensureLiveProjectFonts } = await import("@/lib/fonts/render-fonts");
	const fontsMissing = await ensureLiveProjectFonts(renderProject);

	const { getExportEngine } = await import("@actioneditor/core");
	const engine = getExportEngine();
	await engine.initialize();

	report({ phase: "rendering", message: "Encoding GIF…", progress: 50 });
	const generator = engine.exportGif(renderProject, {
		...DEFAULT_GIF_SETTINGS,
		startTime: range.startTime,
		endTime: range.endTime,
		frameRate,
		width,
		height,
	});

	let result: Awaited<ReturnType<typeof engine.exportGif>> extends AsyncGenerator<
		unknown,
		infer R
	>
		? R
		: never;
	for (;;) {
		const step = await generator.next();
		if (step.done) {
			result = step.value;
			break;
		}
		report({
			phase: step.value.phase,
			message: `${step.value.phase} ${Math.round(step.value.progress * 100)}%`,
			progress: 50 + step.value.progress * 38,
		});
	}
	if (!result.success || !result.blob) {
		throw new Error(result.error?.message || "GIF export failed");
	}

	const gifName = `editor-${Math.round(range.startTime * 1000)}ms.gif`;
	const kept = !getEditorHost().storage.account ? await keepGuestRender(result.blob, gifName) : null;
	let gifUrl = "";
	if (!kept) {
		report({ phase: "uploading", message: "Uploading GIF…", progress: 92 });
		const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
		gifUrl = await uploadMediaBlob({
			blob: result.blob,
			filename: gifName,
			contentType: "image/gif",
			templateId: "editor-export",
			context,
		});
	}

	report({ phase: "done", message: "GIF ready", progress: 100 });
	return {
		ok: true,
		...(kept ?? { gifUrl }),
		startTime: range.startTime,
		endTime: range.endTime,
		durationSec: range.endTime - range.startTime,
		frameRate,
		width,
		height,
		sizeSource,
		fileSize: result.blob.size,
		captionsHidden: hideCaptions,
		preparedSources: prepare.prepared,
		...(clamped
			? {
					warning: `Range clamped to ${MAX_GIF_DURATION_SECONDS}s — GIF is intra-only and a longer loop is a file nobody can post. Use editor_export_video for the full timeline.`,
				}
			: {}),
		...(prepare.skippedReason ? { sourceWarning: prepare.skippedReason } : {}),
		...(fontsMissing.length > 0
			? { fontsMissing, fontsWarning: fontsMissingWarning(fontsMissing) }
			: {}),
	};
}

/** Filename extension for a request, re-exported so relay handlers agree. */
export { exportRequestExtension };
export type { ExportRequest };
