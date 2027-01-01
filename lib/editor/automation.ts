/**
 * automation.ts — Programmatic API for automating OpenReel editor
 * operations.
 *
 * Provides a clean interface for:
 *   - Ensuring the editor engine is initialized
 *   - Creating projects with video media
 *   - Trimming clips to specific time ranges
 *   - Exporting the project to a Blob (in-memory)
 *   - Saving projects as templates via the API
 *
 * This module interacts with the Zustand stores (useProjectStore, useEngineStore)
 * the same way the editor UI does, so changes are visible in the editor.
 *
 * Future extensions: overlays, watermarks, aspect ratio transforms.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { duplicateVideoTrackIds } from "./duplicate-video-tracks";
import { isLocalTemplateId } from "./session";
import { cloudRenderPluginsPage } from "../desktop/browser-plugins-switch";
import { getEditorHost } from "@/packages/editor-host";
import { dimensionsForRatio } from "../mcp/video-format";
import { takeSaveTurn } from "../template/save-turn";
import {
	currentVersionFromRefusal,
	TEMPLATE_CHANGED,
	TemplateChangedError,
} from "../template/version";
import { textClipSidebandRecord } from "./sideband/text-clip";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface LoadClipOptions {
	/** URL to the source video */
	sourceVideoUrl: string;
	/** Human-readable name */
	videoName: string;
	/** Source video width (auto-detected if omitted) */
	width?: number;
	/** Source video height (auto-detected if omitted) */
	height?: number;
	/** Source framerate (default 30) */
	frameRate?: number;
}

export interface LoadClipResult {
	/** The clip ID on the timeline (used for trimming) */
	clipId: string;
	/** The media item ID in the library */
	mediaId: string;
	/** Detected video dimensions */
	width: number;
	height: number;
}

/** Programme loudness the social platforms normalise to, with a -1 dBTP ceiling. */
export const SOCIAL_LOUDNESS = { targetLufs: -14, ceilingDb: -1 } as const;

export interface ExportOptions {
	format?: "mp4" | "webm" | "mov";
	codec?: "h264" | "h265" | "vp9" | "av1";
	/** Export width (defaults to project settings) */
	width?: number;
	/** Export height (defaults to project settings) */
	height?: number;
	frameRate?: number;
	/** Bitrate in kbps */
	bitrate?: number;
	/** The sound, where it is not to be AAC at 192 kbps. Uncompressed ("wav") is for a MOV only (sound-codec.ts). */
	sound?: Partial<Pick<import("@actioneditor/core").AudioExportSettings, "format" | "bitDepth" | "bitrate">>;
	/**
	 * Decode/render strategy. "cpu" forces HTMLVideoElement decode and skips all
	 * GPU work, surviving an unstable GPU device (Windows TDR). Defaults to "auto".
	 */
	renderMode?: "auto" | "cpu";
	/**
	 * Normalise the mix to a programme loudness (BS.1770) and hold sample peaks
	 * under a ceiling, e.g. { targetLufs: -14, ceilingDb: -1 } for social video.
	 */
	loudness?: { targetLufs: number; ceilingDb: number };
	/**
	 * Fast export: copy untouched source video instead of encoding it again,
	 * and encode only what has to be drawn (copy-join-plan.ts). "auto" copies
	 * only when the source already is the size and codec asked for; "source"
	 * takes the size, codec and frame rate from the footage. When the timeline
	 * does not allow it the normal export runs. "long" is what the render
	 * tools pass when nothing was asked: "auto" for a timeline of ten minutes
	 * or more, the normal export for a shorter one. Unset is the normal export.
	 */
	copyJoin?: "auto" | "source" | "long";
	/** Progress callback (0-100) */
	onProgress?: (phase: string, progress: number) => void;
}

export interface ExportResult {
	blob: Blob;
	/** Families that could not be loaded; their text was drawn in a fallback font. */
	fontsMissing?: string[];
	stats?: {
		duration: number;
		framesRendered: number;
		fileSize: number;
		/** Frames rendered twice because the first GPU readback failed. */
		readbackRetries?: number;
		readbackRetryLog?: string[];
		/**
		 * How many frames each decode path answered: the decoder built ahead of
		 * the render, the per-file fallback decoder, or the HTMLVideoElement.
		 */
		decode?: { exportDecoder: number; fallbackDecoder: number; videoElement: number };
	};
	/**
	 * What the engine wrote, which can be less than what was asked: the size
	 * and frame rate after the encoder ceiling (export-size.ts), the frames,
	 * the bitrate, and why anything changed.
	 */
	output?: import("@actioneditor/core").ExportOutputInfo;
	/** The file read back after writing: size, frame rate, picture length. */
	written?: import("../render/probe").WrittenVideo | null;
	/**
	 * The edit list that ends an MP4/MOV's audio with its picture
	 * (mp4-audio-edit-list.ts), or why the file was left as written.
	 */
	audioEdit?: import("@actioneditor/core").Mp4AudioEdit | { skipped: string };
}

/**
 * The size, frame rate and length `exportProjectToBlob` will write for a
 * request on the project in the store, known before any frame is encoded.
 */
export interface ProjectVideoExportPlan {
	/** As asked. The rate defaults to the project's, as the export's does. */
	requested: { width: number; height: number; frameRate: number };
	width: number;
	height: number;
	frameRate: number;
	/** True when the encoder ceiling lowers the size or the rate. */
	capped: boolean;
	/** One line per rule that lowered something; empty when not capped. */
	reasons: string[];
	/** The length the engine will encode (ExportEngine.exportDuration), which sets the ceiling. */
	durationSec: number;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const ENGINE_READY_TIMEOUT_MS = 20_000;
const MEDIA_LOAD_TIMEOUT_MS = 30_000;

// ─── 1. Wait for Editor Engine ───────────────────────────────────────────────

/**
 * Ensure the OpenReel engine is fully initialized. If not yet initialized,
 * triggers initialization. Polls engine store state until `initialized === true`.
 */
export async function waitForEditorReady(): Promise<void> {
	const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
	const state = useEngineStore.getState();

	if (state.initialized) return;

	// Trigger initialization if not already in progress
	if (!state.initializing) {
		state.initialize().catch((err: unknown) => {
			console.error("[openreel-automation] Engine init error:", err);
		});
	}

	// Wait for initialized flag
	return new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => {
			unsub();
			reject(new Error("Engine initialization timed out"));
		}, ENGINE_READY_TIMEOUT_MS);

		const unsub = useEngineStore.subscribe(
			(s) => s.initialized,
			(initialized) => {
				if (initialized) {
					clearTimeout(timeout);
					unsub();
					resolve();
				}
			},
		);

		// Check once more in case it became ready between getState() and subscribe()
		if (useEngineStore.getState().initialized) {
			clearTimeout(timeout);
			unsub();
			resolve();
		}
	});
}

// ─── 2. Load Clip as Project ─────────────────────────────────────────────────

/** How many times loadClipProject fetches and imports a clip before it fails. */
const CLIP_IMPORT_ATTEMPTS = 3;

/**
 * Create a new OpenReel project and import a video clip into it.
 *
 * Steps:
 *   1. Creates a new empty project matching the video's resolution
 *   2. Fetches the video blob
 *   3. Imports into the media library via importMedia()
 *   4. Adds the clip to a new video track
 *   5. Waits for the media to fully decode
 *
 * Returns the clip ID for use with trimClipToRange().
 */
export async function loadClipProject(opts: LoadClipOptions): Promise<LoadClipResult> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");

	// Detect resolution if not provided
	let { width, height } = opts;
	if (!width || !height) {
		const res = await detectVideoResolution(opts.sourceVideoUrl);
		width = res.width;
		height = res.height;
	}

	const frameRate = opts.frameRate || 30;

	// Step 1: Create new project with matching settings
	useProjectStore.getState().createNewProject(`Clip: ${opts.videoName}`, {
		width,
		height,
		frameRate,
		sampleRate: 48000,
		channels: 2,
	});

	console.log(`[openreel-automation] Created project ${width}×${height} @ ${frameRate}fps`);

	// Steps 2 and 3: fetch the video and import it into the media library.
	// A download that arrives short, or a file whose length the reader could not
	// make out, is fetched again (past the browser's cache) before giving up:
	// the same file has imported on a second try within seconds.
	const what = opts.sourceVideoUrl.startsWith("blob:") ? "the trimmed clip" : "the source file";
	let importedId: string | undefined;
	let lastProblem = "";
	for (let attempt = 1; attempt <= CLIP_IMPORT_ATTEMPTS && !importedId; attempt++) {
		if (attempt > 1) {
			console.warn(`[openreel-automation] Import of ${what} failed (${lastProblem}); attempt ${attempt} of ${CLIP_IMPORT_ATTEMPTS}`);
			await new Promise((resolve) => setTimeout(resolve, 750 * (attempt - 1)));
		}
		const refetch = attempt > 1 && !opts.sourceVideoUrl.startsWith("blob:");
		const response = await fetch(opts.sourceVideoUrl, refetch ? { cache: "reload" } : undefined);
		if (!response.ok) throw new Error(`Failed to fetch video: ${response.status}`);
		const videoBlob = await response.blob();
		const expected = Number(response.headers.get("content-length"));
		const encoded = response.headers.get("content-encoding");
		if (!encoded && Number.isFinite(expected) && expected > 0 && videoBlob.size < expected) {
			lastProblem = `the download stopped at ${videoBlob.size} of ${expected} bytes`;
			continue;
		}

		const file = new File([videoBlob], opts.videoName, {
			type: videoBlob.type || "video/mp4",
		});

		const importResult = await useProjectStore.getState().importMedia(file);
		if (importResult.success) {
			importedId = importResult.actionId;
			break;
		}
		lastProblem = `${importResult.error?.message || "Unknown error"}; ${videoBlob.size} bytes, ${videoBlob.type || "no type"}`;
	}
	if (!importedId) {
		throw new Error(`Failed to import media: ${what} did not import after ${CLIP_IMPORT_ATTEMPTS} tries (${lastProblem})`);
	}

	// Find the imported media item
	const project = useProjectStore.getState().project;
	const mediaItem = project.mediaLibrary.items.find((item) => item.id === importedId);
	if (!mediaItem) throw new Error("Media item not found after import");

	// Set originalUrl so the template converter can persist the video source.
	// importMedia() only stores the blob — without originalUrl, the Shotstack
	// asset.src will be empty and the video won't load when the template is reopened.
	if (!mediaItem.originalUrl) {
		const updatedItems = project.mediaLibrary.items.map((item) =>
			item.id === mediaItem.id ? { ...item, originalUrl: opts.sourceVideoUrl } : item,
		);
		useProjectStore.setState({
			project: {
				...project,
				mediaLibrary: { ...project.mediaLibrary, items: updatedItems },
			},
		});
	}

	console.log(`[openreel-automation] Imported media: ${mediaItem.id} (${mediaItem.name}), originalUrl=${opts.sourceVideoUrl.slice(0, 80)}`);

	// Step 4: Add clip to a new video track
	const addResult = await useProjectStore.getState().addClipToNewTrack(mediaItem.id, 0);
	if (!addResult.success) {
		throw new Error(`Failed to add clip to track: ${addResult.error?.message || "Unknown error"}`);
	}

	// Find the clip that was just added
	const updatedProject = useProjectStore.getState().project;
	let clipId = "";
	for (const track of updatedProject.timeline.tracks) {
		for (const clip of track.clips) {
			if (clip.mediaId === mediaItem.id) {
				clipId = clip.id;
				break;
			}
		}
		if (clipId) break;
	}

	if (!clipId) throw new Error("Clip not found on timeline after adding");

	// Diagnostic: verify we have exactly 1 track after clip creation
	const trackSummary = updatedProject.timeline.tracks
		.map((t) => `${t.type}(${t.id.slice(0, 8)}, ${t.clips.length} clips)`)
		.join(", ");
	console.log(
		`[openreel-automation] Clip added to timeline: ${clipId} | ` +
		`${updatedProject.timeline.tracks.length} track(s): [${trackSummary}] | ` +
		`${updatedProject.mediaLibrary.items.length} media item(s)`,
	);

	// Step 5: Wait briefly for media decode
	await new Promise((r) => setTimeout(r, 500));

	return {
		clipId,
		mediaId: mediaItem.id,
		width,
		height,
	};
}

// ─── 3. Trim Clip to Range ───────────────────────────────────────────────────

/**
 * Trim a clip on the timeline to a specific time range from the source media.
 *
 * Uses the ProjectStore's `trimClip(clipId, inPoint, outPoint)` API which
 * sets the in/out points within the source media.
 *
 * After trimming, the clip's duration on the timeline becomes
 * (outPoint - inPoint) and starts at timeline position 0.
 */
export async function trimClipToRange(
	clipId: string,
	startSec: number,
	endSec: number,
): Promise<void> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");

	const store = useProjectStore.getState();

	// ── Defensive: confirm the clip still exists before trimming. If the editor
	// host's slow one-time load landed after this clip was created, it will have
	// replaced the store project and removed our clip — surface a clear error
	// instead of the opaque "Clip with ID ... not found" from the validator.
	const clipExists = store.project.timeline.tracks.some((track) =>
		track.clips.some((clip) => clip.id === clipId),
	);
	if (!clipExists) {
		throw new Error(
			`trimClipToRange: clip ${clipId} no longer exists on the timeline — ` +
			`the editor project was likely reloaded mid-generation. Aborting this clip.`,
		);
	}

	// ── IMPORTANT: The clip/trim action executor has a sequencing bug when
	// both inPoint and outPoint are provided simultaneously — the second
	// if-block recalculates duration using the *original* clip.inPoint
	// instead of the newly-set one.
	//
	// Workaround: set inPoint first, then outPoint in a second call, so
	// each call only processes one parameter and computes duration correctly.

	// Step 1: Set the inPoint (start offset within source media)
	const trimIn = await store.trimClip(clipId, startSec, undefined);
	if (!trimIn.success) {
		throw new Error(`trimClip (inPoint) failed: ${trimIn.error?.message || "Unknown error"}`);
	}

	// Step 2: Set the outPoint (end offset within source media)
	const trimOut = await useProjectStore.getState().trimClip(clipId, undefined, endSec);
	if (!trimOut.success) {
		throw new Error(`trimClip (outPoint) failed: ${trimOut.error?.message || "Unknown error"}`);
	}

	// Step 3: Ensure clip starts at timeline position 0
	await useProjectStore.getState().moveClip(clipId, 0);

	// Step 4: Verify and correct duration/timeline
	// The action executor's recalculateTimelineDuration should handle this,
	// but we double-check to ensure the trimmed duration is exactly right.
	const expectedDuration = endSec - startSec;
	const project = useProjectStore.getState().project;

	// Find the clip and verify its duration
	let clipDuration = 0;
	for (const track of project.timeline.tracks) {
		const clip = track.clips.find((c) => c.id === clipId);
		if (clip) {
			clipDuration = clip.duration;
			break;
		}
	}

	// If duration doesn't match expected, manually correct it
	if (Math.abs(clipDuration - expectedDuration) > 0.01) {
		console.warn(
			`[openreel-automation] Duration mismatch: got ${clipDuration}s, expected ${expectedDuration}s — correcting`,
		);
		useProjectStore.setState({
			project: {
				...project,
				timeline: {
					...project.timeline,
					tracks: project.timeline.tracks.map((track) => ({
						...track,
						clips: track.clips.map((clip) =>
							clip.id === clipId
								? { ...clip, duration: expectedDuration, inPoint: startSec, outPoint: endSec }
								: clip,
						),
					})),
					duration: expectedDuration,
				},
			},
		});
	} else if (Math.abs(project.timeline.duration - expectedDuration) > 0.01) {
		// Duration is correct on clip but timeline duration needs update
		useProjectStore.setState({
			project: {
				...project,
				timeline: {
					...project.timeline,
					duration: expectedDuration,
				},
			},
		});
	}

	console.log(`[openreel-automation] Trimmed clip ${clipId}: ${startSec}s → ${endSec}s (${expectedDuration}s)`);
}

// ─── 3b. Pre-trim long source to a short clip (decode-robust fallback) ───────

/**
 * Extract just the [startSec, endSec] window of a (potentially very long)
 * source video into a short, standalone video Blob.
 *
 * Why this exists: loading a multi-hour source into the editor and seeking
 * deep into it per-frame during export is unreliable on low-powered machines
 * — the WebCodecs/MediaBunny decoder produces no frame at deep timestamps and
 * the HTMLVideoElement fallback times out loading/seeking the huge file. By
 * cutting the clip region down to a short file first, every subsequent seek is
 * shallow (the clip becomes [0, duration]), so decode/export becomes reliable.
 *
 * The cut re-encodes to H.264 MP4 with the browser's own encoder (WebCodecs).
 * A browser without one gets a VP8 WebM from the WebAssembly FFmpeg, which has
 * no H.264 encoder (H264_UNAVAILABLE in ffmpeg-fallback). It's intentionally
 * NOT used on the happy path — only as a fallback once the normal full-source
 * export fails to decode.
 *
 * @returns A short MP4 (or, without a browser H.264 encoder, WebM) Blob spanning
 * the requested window, starting at t=0. `blob.type` says which.
 */
export async function extractClipWindowToBlob(
	sourceVideoUrl: string,
	startSec: number,
	endSec: number,
	onProgress?: (msg: string) => void,
	opts?: { includeAudio?: boolean },
): Promise<Blob> {
	const duration = Math.max(0.1, endSec - startSec);
	onProgress?.(`Preparing clip ${startSec.toFixed(1)}s → ${endSec.toFixed(1)}s…`);

	const response = await fetch(sourceVideoUrl);
	if (!response.ok) {
		throw new Error(`Failed to fetch source for pre-trim: ${response.status}`);
	}
	const sourceBlob = await response.blob();
	const includeAudio = opts?.includeAudio !== false;

	// The browser's own H.264 encoder (WebCodecs, through MediaBunny); a VP8
	// WebM from the WebAssembly FFmpeg only when this browser cannot encode H.264.
	let blob: Blob;
	try {
		const { initializeMediaEngine } = await import("@actioneditor/core/media/mediabunny-engine");
		const engine = await initializeMediaEngine();
		blob = await engine.trimToMp4(sourceBlob, startSec, startSec + duration, {
			includeAudio,
			onProgress: (p) => onProgress?.(`Cutting clip… ${Math.round(p * 100)}%`),
		});
	} catch (err) {
		console.warn("[openreel-automation] Browser H.264 trim unavailable, cutting a WebM:", err);
		onProgress?.("Cutting clip with FFmpeg…");
		const { getFFmpegFallback } = await import("@actioneditor/core/media/ffmpeg-fallback");
		blob = await getFFmpegFallback().trimToWebm(sourceBlob, startSec, duration, includeAudio);
	}
	if (!blob.size) throw new Error("Pre-trim produced an empty file");

	console.log(
		`[openreel-automation] Pre-trimmed source to short clip: ` +
		`${(blob.size / 1e6).toFixed(1)} MB, ${duration.toFixed(1)}s window`,
	);
	return blob;
}

// ─── 4. Export Project to Blob ───────────────────────────────────────────────

/**
 * Drop text and graphics clips the engine singletons still hold for tracks
 * that are not in this project. The titleEngine and graphicsEngine outlive a
 * project; clips left from an earlier one count towards the engine's export
 * length, which then encodes black frames past the content and can put a
 * short video over the two-minute encoder ceiling.
 */
async function purgeStaleEngineClips(project: {
	timeline: { tracks: ReadonlyArray<{ id: string }> };
}): Promise<void> {
	const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
	const projectTrackIds = new Set(project.timeline.tracks.map((t) => t.id));
	const te = useEngineStore.getState().titleEngine;
	if (te) {
		const staleClips = te.getAllTextClips().filter((c) => !projectTrackIds.has(c.trackId));
		if (staleClips.length > 0) {
			console.warn(
				`[openreel-automation] Purging ${staleClips.length} stale text clip(s) from titleEngine ` +
				`(orphan trackIds: [${[...new Set(staleClips.map((c) => c.trackId))].join(", ")}])`,
			);
			for (const stale of staleClips) {
				te.deleteTextClip(stale.id);
			}
		}
	}
	const ge = useEngineStore.getState().getGraphicsEngine?.();
	if (ge) {
		const allShapeClips = ge.getAllShapeClips?.() ?? [];
		const allSvgClips = ge.getAllSVGClips?.() ?? [];
		const allStickerClips = ge.getAllStickerClips?.() ?? [];
		const staleShapes = allShapeClips.filter((c: { trackId: string }) => !projectTrackIds.has(c.trackId));
		const staleSvgs = allSvgClips.filter((c: { trackId: string }) => !projectTrackIds.has(c.trackId));
		const staleStickers = allStickerClips.filter((c: { trackId: string }) => !projectTrackIds.has(c.trackId));
		const totalStale = staleShapes.length + staleSvgs.length + staleStickers.length;
		if (totalStale > 0) {
			console.warn(`[openreel-automation] Purging ${totalStale} stale graphics clip(s) from graphicsEngine`);
			for (const s of staleShapes) ge.deleteShapeClip?.(s.id);
			for (const s of staleSvgs) ge.deleteSVGClip?.(s.id);
			for (const s of staleStickers) ge.deleteStickerClip?.(s.id);
		}
	}
}

/**
 * What {@link exportProjectToBlob} will write for this size, frame rate and
 * codec on the project in the store, before any frame is encoded.
 *
 * The engine holds a timeline over two minutes to 1080p30, and VP9, AV1 and
 * H.265 to 1080p at any length (export-size.ts), measuring the length its own
 * way: background layers and 1h sentinel clips do not count, and a padded
 * video clip counts only as far as its footage. Sizing, probing and pricing a
 * render on anything else is how a "4k" render of a four-minute timeline
 * reported 3840×2160 for a 1920×1080 file. Purges stale engine clips first,
 * as the export does, so they cannot lengthen the measure.
 */
export async function planProjectVideoExport(request: {
	width: number;
	height: number;
	/** Defaults to the project's rate, then 30, like the export. */
	frameRate?: number;
	codec?: ExportOptions["codec"];
}): Promise<ProjectVideoExportPlan> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { getExportEngine, planVideoExportCap } = await import("@actioneditor/core");
	await purgeStaleEngineClips(useProjectStore.getState().project);
	const project = useProjectStore.getState().project;
	const engine = getExportEngine();
	await engine.initialize();
	const durationSec = await engine.exportDuration(project);
	const frameRate = request.frameRate || project.settings.frameRate || 30;
	const plan = planVideoExportCap({
		width: request.width,
		height: request.height,
		frameRate,
		codec: request.codec || "h264",
		durationSec,
	});
	return {
		requested: { width: request.width, height: request.height, frameRate },
		width: plan.width,
		height: plan.height,
		frameRate: plan.frameRate,
		capped: plan.capped,
		reasons: plan.reasons,
		durationSec,
	};
}

/**
 * Export the current project to a video Blob in memory.
 *
 * Uses the ExportEngine's `exportVideo()` async generator with an in-memory
 * WritableStream shim (same approach as the Toolbar's download fallback).
 */
export async function exportProjectToBlob(opts: ExportOptions = {}): Promise<ExportResult> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { getExportEngine, stepWithStallWatchdog } = await import("@actioneditor/core");

	const project = useProjectStore.getState().project;

	// The faces the canvas will name. The Generate button fetches them before
	// its run (use-generate-run.ts); this path, which the MCP render tools and
	// the worker boxes use, drew whatever the page happened to have, so a box
	// rendered "Inter" captions in its default serif. The loader keeps a
	// per-family promise, so a repeat attempt on the retry ladder costs nothing.
	//
	// The families are read from the live TitleEngine (the store's textClips is
	// a load-time copy, so a font set this session was never asked for), the
	// wait is for the stylesheet and then the face, and a font that does not
	// load is named in the result (`fontsMissing`) while the export goes on.
	const { ensureLiveProjectFonts } = await import("@/lib/fonts/render-fonts");
	const fontsMissing = await ensureLiveProjectFonts(project, { timeoutMs: 8000 });

	// On a cloud render machine: the plugins the site's owner approved for cloud render, for the
	// clips of this project a plugin draws (services/plugins/cloud-render.ts). Nothing anywhere
	// else. It never refuses: a kind still not drawn is refused by the export engine below.
	if (cloudRenderPluginsPage()) {
		const { readyCloudRenderPlugins } = await import("@/packages/actioneditor-editor/services/plugins/cloud-render");
		await readyCloudRenderPlugins();
	}

	const format = opts.format || "mp4";
	const mimeMap: Record<string, string> = {
		mp4: "video/mp4",
		webm: "video/webm",
		mov: "video/quicktime",
	};
	const mime = mimeMap[format] || "video/mp4";

	// Build video export settings
	const videoSettings = {
		width: opts.width || project.settings.width,
		height: opts.height || project.settings.height,
		frameRate: opts.frameRate || project.settings.frameRate || 30,
		format,
		codec: opts.codec || "h264",
		bitrate: opts.bitrate || 12000,
		quality: 85,
		keyframeInterval: 60,
		audioSettings: {
			format: "aac",
			sampleRate: 48000,
			channels: 2,
			bitrate: 192,
			bitDepth: 16,
			...opts.sound,
			...(opts.loudness ? { loudness: opts.loudness } : {}),
		} as const,
		...(opts.copyJoin && opts.copyJoin !== "long" ? { copyJoin: opts.copyJoin } : {}),
	};

	// Initialize export engine
	const engine = getExportEngine();
	await engine.initialize();

	// Apply the requested decode/render strategy (CPU fallback skips all GPU work).
	engine.setRenderMode?.(opts.renderMode ?? "auto");

	// Track per-frame video decode health so a silently dead GPU decoder (black
	// frames, no stall/throw) is caught below and surfaced as a GPU failure.
	engine.beginExportDecodeTracking?.();

	// The file is written to disk where the browser allows it, so a long
	// export does not have to fit in memory (export-output-file.ts).
	const { createExportOutputFile } = await import("@actioneditor/core");
	const outFile = await createExportOutputFile(mime);
	const writableStream = outFile.writable;

	// ── Pre-export: purge stale text/graphics clips from engine singletons ──
	// Clips an earlier project left in the titleEngine / graphicsEngine inflate
	// the ExportEngine's length, producing black frames past the actual content.
	await purgeStaleEngineClips(project);

	// ── Diagnostic: verify text tracks & clips at export time ─────────
	const textTracksAtExport = project.timeline.tracks.filter((t) => t.type === "text" && !t.hidden);
	if (textTracksAtExport.length > 0) {
		const { useEngineStore: useES } = await import("@/packages/actioneditor-editor/stores/engine-store");
		const te = useES.getState().titleEngine;
		const allTextClips = te?.getAllTextClips() ?? [];
		const textTrackIds = new Set(textTracksAtExport.map((t) => t.id));
		const matchingClips = allTextClips.filter((c) => textTrackIds.has(c.trackId));
		console.log(
			`[openreel-automation] Export text diagnostic: ` +
			`${textTracksAtExport.length} text tracks, ` +
			`${allTextClips.length} total text clips in titleEngine, ` +
			`${matchingClips.length} matching clips for project tracks. ` +
			`Track IDs: [${textTracksAtExport.map((t) => t.id).join(", ")}]. ` +
			`Clip trackIds: [${allTextClips.map((c) => c.trackId).join(", ")}]`,
		);
	}

	// ── Project sanitization: deduplicate tracks & subtitles ─────────
	// Guard against duplicate video tracks (same video rendered twice) and
	// overlapping subtitle entries (same text rendered at two positions).
	{
		let sanitizedProject = useProjectStore.getState().project;
		let didSanitize = false;

		// 1. Drop duplicate video tracks — the same footage loaded twice. Only an
		// exact copy of another video track (or an empty one beside real footage)
		// goes; a layered layout keeps every track. The copy with the most footage
		// stays, since planner composites put overlay tracks above the clip lane.
		const dropIds = new Set(duplicateVideoTrackIds(sanitizedProject.timeline.tracks));
		if (dropIds.size > 0) {
			console.warn(
				`[openreel-automation] Removing ${dropIds.size} duplicate video track(s): ${[...dropIds].map((id) => id.slice(0, 8)).join(", ")}`,
			);
			sanitizedProject = {
				...sanitizedProject,
				timeline: {
					...sanitizedProject.timeline,
					tracks: sanitizedProject.timeline.tracks.filter((t) => !dropIds.has(t.id)),
				},
			};
			didSanitize = true;
		}

		// 2. Deduplicate overlapping subtitles — if two subtitles have the same
		//    text and overlapping time ranges, keep only one
		const subs = sanitizedProject.timeline.subtitles ?? [];
		if (subs.length > 1) {
			const uniqueSubs: typeof subs = [];
			for (const sub of subs) {
				const isDup = uniqueSubs.some(
					(existing) =>
						existing.text === sub.text &&
						Math.abs(existing.startTime - sub.startTime) < 0.1 &&
						Math.abs(existing.endTime - sub.endTime) < 0.1,
				);
				if (!isDup) {
					uniqueSubs.push(sub);
				}
			}
			if (uniqueSubs.length < subs.length) {
				console.warn(
					`[openreel-automation] Removed ${subs.length - uniqueSubs.length} duplicate subtitle(s)`,
				);
				sanitizedProject = {
					...sanitizedProject,
					timeline: { ...sanitizedProject.timeline, subtitles: uniqueSubs },
				};
				didSanitize = true;
			}
		}

		if (didSanitize) {
			useProjectStore.setState({ project: sanitizedProject });
		}
	}

	// ── Duration sanity check ────────────────────────────────────────
	// Re-read project after sanitization, then verify that the timeline
	// duration doesn't exceed the longest video clip (prevents black frames).
	{
		const freshProject = useProjectStore.getState().project;
		const videoClipOnTimeline = freshProject.timeline.tracks
			.flatMap((t) => t.clips)
			.reduce(
				(longest, c) => (c.duration > (longest?.duration ?? 0) ? c : longest),
				null as null | { duration: number; startTime: number },
			);
		if (videoClipOnTimeline) {
			const expectedEndTime = videoClipOnTimeline.startTime + videoClipOnTimeline.duration;
			if (freshProject.timeline.duration > expectedEndTime + 0.5) {
				console.warn(
					`[openreel-automation] Timeline duration (${freshProject.timeline.duration.toFixed(2)}s) exceeds ` +
					`video clip end (${expectedEndTime.toFixed(2)}s) — clamping to prevent black frames`,
				);
				useProjectStore.setState({
					project: {
						...freshProject,
						timeline: { ...freshProject.timeline, duration: expectedEndTime },
					},
				});
			}
		}
	}

	// Run the export generator — re-read project after all sanitization
	const sanitizedProject = useProjectStore.getState().project;
	// A fast export reads the project to decide what each frame is made of, so
	// it is given what the engines hold too (masks, grades, speed ramps).
	const { withEngineProjectState } = await import(
		"@/packages/actioneditor-editor/stores/engine-project-state"
	);
	const generator = engine.exportVideo(
		"copyJoin" in videoSettings ? withEngineProjectState(sanitizedProject) : sanitizedProject,
		videoSettings,
		writableStream,
	);

	let framesRendered = 0;
	let exportDurationMs = 0;
	let readbackRetries = 0;
	let readbackRetryLog: string[] | undefined;
	let output: ExportResult["output"];
	let lastPhase = "preparing";
	try {
		while (true) {
			// Shared with the editor's own export loop so both paths get the same
			// budget — see packages/actioneditor-core/src/export/stall-watchdog.ts.
			const { value, done } = await stepWithStallWatchdog(
				generator,
				() => `during "${lastPhase}" after ${framesRendered} frame(s)`,
			);
			if (done) {
				// `value` is the ExportResult from the generator return
				const exportResult = value as {
					success: boolean;
					error?: { message: string };
					stats?: { duration: number; framesRendered: number; fileSize: number; readbackRetries?: number; readbackRetryLog?: string[] };
					output?: ExportResult["output"];
				};
				if (!exportResult.success) {
					throw new Error(exportResult.error?.message || "Export failed");
				}
				output = exportResult.output;
				if (exportResult.stats?.duration) {
					exportDurationMs = exportResult.stats.duration;
				}
				if (exportResult.stats?.framesRendered) {
					framesRendered = exportResult.stats.framesRendered;
				}
				if (exportResult.stats?.readbackRetries) {
					readbackRetries = exportResult.stats.readbackRetries;
					readbackRetryLog = exportResult.stats.readbackRetryLog;
				}
				break;
			}
			// value is ExportProgress — the frame counter is `currentFrame`, so
			// reading `framesRendered` here left the count stuck at zero.
			const progress = value as { phase: string; progress: number; currentFrame?: number };
			framesRendered = progress.currentFrame || framesRendered;
			lastPhase = progress.phase || lastPhase;
			if (opts.onProgress) {
				opts.onProgress(progress.phase, Math.round(progress.progress * 100));
			}
		}
	} catch (err) {
		// Tell the engine to abort (best-effort) so it tears down its decoders and
		// output muxer, then surface the failure to the caller. The hung GPU op may
		// remain pending in the background, but the pipeline is no longer blocked.
		try {
			engine.cancel?.();
		} catch {
			/* engine may already be torn down */
		}
		await outFile.discard();
		throw err;
	} finally {
		// Restore the default decode path so a CPU-mode export doesn't leave the
		// shared VideoEngine (also used by live preview) stuck on HTMLVideoElement.
		engine.setRenderMode?.("auto");
		engine.stopExportDecodeTracking?.();
	}

	// Detect a silently-failed export: if a video clip was present but most/all
	// of its frames failed to decode, the output is black video even though the
	// muxer "succeeded". Causes include a lost GPU decoder (Windows TDR) or a
	// source frame that can't be seeked/decoded at the requested offset (e.g. a
	// clip taken deep into a very long video). Surface it so the adaptive
	// fallback retries on the CPU decode path (with a longer seek window) and,
	// if that also fails, the clip errors instead of shipping black video.
	const decodeStats = engine.getExportDecodeStats?.();
	if (
		decodeStats &&
		decodeStats.attempts > 0 &&
		decodeStats.failures >= decodeStats.attempts * 0.5
	) {
		const mode = opts.renderMode ?? "auto";
		// Phrase the cause for the actual render mode. The leading "Video decode
		// failed" keeps classifyExportFailure() classifying this as a decode/gpu
		// failure (so the fallback ladder drops to CPU, then steps resolution
		// down) without falsely blaming the GPU on the CPU path.
		const cause =
			mode === "cpu"
				? "an unseekable/blocked source offset"
				: "a lost GPU decoder or an unseekable source offset";
		await outFile.discard();
		throw new Error(
			`Video decode failed for ${decodeStats.failures}/${decodeStats.attempts} frames ` +
				`in ${mode} render mode — frames could not be decoded at the requested ` +
				`timestamps (${cause}), which would produce black video. Aborting export.`,
		);
	}

	let blob = await outFile.blob();

	// An MP4/MOV's audio ran past its picture by the AAC encoder's priming and
	// padding (10.40 s came back 10.47 s) and played that priming as sound. An
	// edit list on the audio track ends it with the picture; the rest of the
	// file is untouched (packages/actioneditor-core/src/export/mp4-audio-edit-list.ts).
	let audioEdit: ExportResult["audioEdit"];
	if (format !== "webm") {
		const { addMp4AudioEditList } = await import("@actioneditor/core");
		const edited = await addMp4AudioEditList(blob);
		blob = edited.blob;
		audioEdit = edited.edit ?? { skipped: edited.skipped ?? "not edited" };
	}
	// Read the file back, so results report what was written, not what was asked.
	const { probeWrittenVideo } = await import("../render/probe");
	const written = await probeWrittenVideo(blob);

	console.log(
		`[openreel-automation] Exported ${(blob.size / 1e6).toFixed(1)} MB ${format}` +
			(written?.width ? ` ${written.width}x${written.height}@${written.frameRate ?? "?"}` : ""),
	);

	return {
		blob,
		...(fontsMissing.length > 0 ? { fontsMissing } : {}),
		stats: {
			duration: exportDurationMs,
			framesRendered,
			fileSize: blob.size,
			...(readbackRetries ? { readbackRetries, readbackRetryLog } : {}),
			...(decodeStats?.paths ? { decode: decodeStats.paths } : {}),
		},
		...(output ? { output } : {}),
		written,
		...(audioEdit ? { audioEdit } : {}),
	};
}

// ─── 5. Save Project as Template ─────────────────────────────────────────────

/**
 * Save the current project state as a ShotStack template via the API.
 * Returns the template ID.
 */
export async function saveProjectAsTemplate(
	context: MediaEditorContext,
	name: string,
	opts?: SaveAsTemplateOptions,
): Promise<string> {
	// A guest's project is saved on this device, never through the templates
	// route: there is no account row to write (packages/actioneditor-editor/services/guest-local-template.ts).
	const localOnly = !getEditorHost().storage.account;
	const namedId = opts?.templateId?.trim();
	if (localOnly && namedId && !isLocalTemplateId(namedId)) {
		const { notOnThisDeviceMessage } = await import("@/packages/actioneditor-editor/services/guest-local-template");
		throw new Error(notOnThisDeviceMessage(namedId));
	}
	// Taken now: this save waits below, for an upload and for its turn.
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const projectId = opts?.projectId ?? useProjectStore.getState().project.id;
	// A file a person added from this computer reaches the template only once
	// it is uploaded (packages/actioneditor-editor/services/local-media-persist.ts): an
	// agent's save waits for an upload under way (inside a relayed tool call,
	// so not as long as a person's Save), and a clip whose file stays in this
	// browser is named rather than saved empty unsaid.
	const { settleLocalMediaForSave } = await import(
		"@/packages/actioneditor-editor/services/local-media-persist"
	);
	await settleLocalMediaForSave({
		wait: true,
		retry: false,
		warnEveryTime: false,
		waitMs: 45_000,
	});

	// On this device a file the project holds only as a blob goes into IndexedDB
	// under a local:// src, as the editor's own save does, so the saved edit
	// finds it again after a reload. The store keeps the src. Before the project
	// is read below, so the edit and the hash taken with it are of one project.
	if (localOnly) await (await import("./project-edit")).keepLocalFiles();

	// One save at a time in this page, with the editor's own (lib/template/save-turn.ts).
	const [{ heldTemplateVersion }, { syncedTemplate }, { boundTemplateFor }] = await Promise.all([
		import("@/packages/actioneditor-editor/services/editor-session-realm"),
		import("@/lib/template/sync"),
		import("@/packages/actioneditor-editor/services/project-template-binding"),
	]);
	const pageVersion = (id: string | undefined) =>
		id ? (heldTemplateVersion(id) ?? syncedTemplate(id)?.updatedAt) : undefined;
	const ownVersion = !!opts?.expectedUpdatedAt && opts.expectedUpdatedAt === pageVersion(namedId);
	const endTurn = await takeSaveTurn();
	try {
		// The editor on screen has given the project a row meanwhile: it does not get a second one.
		const livesIn = opts?.firstSave ? boundTemplateFor(projectId) : null;
		const madeId = livesIn && !isLocalTemplateId(livesIn) ? livesIn : undefined;
		return await writeProjectAsTemplate(context, name, projectId, {
			...opts,
			// A save of this page that went first moved the version on: this one goes over that.
			...(ownVersion ? { expectedUpdatedAt: pageVersion(namedId) } : {}),
			...(madeId ? { templateId: madeId, expectedUpdatedAt: pageVersion(madeId) } : {}),
		});
	} finally {
		endTurn();
	}
}

interface SaveAsTemplateOptions {
	/** PATCH this existing template instead of POSTing a new row. */
	templateId?: string;
	/** The project this save is of, for a caller that chose where it goes some time before. Else the one open now. */
	projectId?: string;
	/**
	 * Leave the stored name alone. Used when the only name in memory is the
	 * empty-project placeholder, so a park save cannot rename a real video
	 * to Untitled.
	 */
	preserveName?: boolean;
	/**
	 * Refuse the overwrite if the row has moved on from this `updated_at`;
	 * throws TemplateChangedError. A hidden realm's park save passes it.
	 */
	expectedUpdatedAt?: string;
	/** No row is named because the project has none. Should it have one when its turn comes, the save goes there. */
	firstSave?: boolean;
	/**
	 * The project goes on living in the row written here: once the row has it,
	 * autosave counts it saved (`markProjectSaved` with the hash taken as the
	 * edit was written, so an edit made while this runs still counts as one).
	 * With no editor on screen its check for unsaved edits then reads false
	 * after the save (lib/mcp/visible-editor.ts), and one that is there does
	 * not save the same once more. Not for a copy the project is not opened from.
	 */
	markSaved?: boolean;
	/** Told when the saved edit history leaves steps out (the caps), in a sentence. */
	onHistoryNote?: (note: string) => void;
	projectIds?: string[];
	source?: {
		provider?: string | null;
		fileId?: string | null;
		fileName?: string | null;
		sourceId?: string | null;
	};
}

async function writeProjectAsTemplate(
	context: MediaEditorContext,
	name: string,
	projectId: string,
	opts: SaveAsTemplateOptions,
): Promise<string> {
	const localOnly = !getEditorHost().storage.account;
	const { nothingOpenedYet, useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { openReelToShotstack } = await import("@/lib/template/converter");
	const { rowInTemplatesPlace } = await import("@/packages/actioneditor-editor/editor/generate/row-preview");
	const { mcpRowShownMessage } = await import("@/lib/template/sync");
	// The person can open another template while a save waits, and a Generate run
	// can take the store: that project went over this save's template (until 2027-01).
	// So did the texts and files of a table row, put on the canvas meanwhile.
	const sameProject = () => {
		if (useProjectStore.getState().project.id !== projectId) {
			throw new Error(
				"Nothing was saved: the editor went on to another project before this save was written. Open the one you mean again (editor_open) and save it there.",
			);
		}
		if (rowInTemplatesPlace()) throw new Error(mcpRowShownMessage(!localOnly));
	};
	sameProject();
	const project = useProjectStore.getState().project;

	// Pipeline-generated text overlays (e.g. the top title layer) live only
	// in the TitleEngine — they have no entry in _shotstack.textClipData, which
	// is the ONLY source openReelToShotstack reads from. Without syncing them
	// first, the saved template would contain no title layer and the editor
	// would show nothing on reload. Sync them in (creating entries as needed).
	await syncTitleClipsIntoTemplate(project as any);
	// Shapes the same way: their size and place live on the GraphicsEngine clip,
	// and without this an agent or park save wrote the size a shape was created
	// at (the 15% base square) whatever editor_add_shape or a resize set.
	await syncShapeClipsIntoTemplate(project as any);
	// SVGs too: one added outside editor_add_svg had no entry and was not saved,
	// and a drag or resize of an imported one was not read back.
	await syncSvgClipsIntoTemplate(project as any);

	// Persist OpenReel-only extension properties (text/SVG entrance animations,
	// stroke/shadow, emphasis) into the __OPENREEL_EXT__ merge field so EVERY
	// pipeline-saved template (clips AND video templates) round-trips animations
	// exactly like the interactive editor save does. With the live engines an
	// empty blob is written too (the last animation removed); without them it
	// leaves the old one alone.
	const { upsertMergeField } = await import("@/lib/editor/ext-sync");
	try {
		const { collectLiveEngines } = await import("@/lib/editor/live-engines");
		const { syncExtensionsIntoProject } = await import("@/lib/editor/ext-sync");
		syncExtensionsIntoProject(project as any, await collectLiveEngines());
	} catch (e) {
		// Too large is a decision the caller has to hear about — the POST below would
		// otherwise come back a 413 with nothing to act on. Everything else means an
		// engine wasn't up, which is only worth a warning.
		const { ExtensionsTooLargeError } = await import("@/lib/editor/extensions");
		if (e instanceof ExtensionsTooLargeError) throw e;
		console.warn("[openreel-automation] extension sync skipped:", e);
	}

	// The interactive save writes the edit history too. Without this, saving through
	// an agent or the pipeline and reopening the template leaves the user with no
	// undo stack for the edits they can see on the timeline.
	try {
		const { serializeHistory, EDIT_HISTORY_MERGE_KEY, historyTrimNote, lastHistoryTrim } = await import(
			"@/packages/actioneditor-editor/stores/history-persistence"
		);
		const { commitPendingClipHistory } = await import(
			"@/packages/actioneditor-editor/stores/project-store"
		);
		commitPendingClipHistory();
		upsertMergeField(
			project as any,
			EDIT_HISTORY_MERGE_KEY,
			serializeHistory(useProjectStore.getState().clipUndoStack),
		);
		// The steps the caps left out, said with the save (opts.onHistoryNote
		// carries it into a tool's result): undoable in this session only.
		const historyNote = historyTrimNote(lastHistoryTrim());
		if (historyNote) {
			console.warn(`[openreel-automation] ${opts?.templateId ?? "new template"}: ${historyNote}`);
			opts?.onHistoryNote?.(historyNote);
		}
	} catch (e) {
		console.warn("[openreel-automation] edit history sync skipped:", e);
	}

	// Again: what was written into it above came from the page's engines.
	sameProject();
	const edit = openReelToShotstack(project as any);
	// What autosave hashes, as this edit was written (after the syncs above,
	// which write the engines' clips into the project).
	const { autoSaveManager } = await import("@/packages/actioneditor-editor/services/auto-save");
	const savedHash =
		opts?.markSaved &&
		useProjectStore.getState().project === project &&
		!useProjectStore.getState().generationInProgress
			? autoSaveManager.projectHash()
			: "";

	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const overwriteId = opts?.templateId?.trim();
	// A page that has not opened a template yet has an empty project in the store.
	// A tool that named a template then wrote that over it (until 2027-01).
	if (overwriteId && nothingOpenedYet()) {
		throw new Error(
			`Nothing was saved: this editor has not opened a template yet, so it holds an empty project. Open ${overwriteId} first (editor_open), or try again in a moment if the page is still opening it.`,
		);
	}
	if (localOnly) {
		const { localMediaEntries, newLocalTemplateId, writeLocalTemplate } = await import(
			"@/packages/actioneditor-editor/services/local-projects"
		);
		// Library media no clip uses goes to This computer, and the row lists it
		// so the next open puts it back (services/guest-library-keep.ts).
		const { keepLibraryForSave } = await import("@/packages/actioneditor-editor/services/guest-library-keep");
		const library = await keepLibraryForSave(project, {
			generating: useProjectStore.getState().generationInProgress,
		});
		const localId = overwriteId || newLocalTemplateId();
		// An empty name keeps the one saved: preserveName, or a caller with none.
		// `media`: what each file the edit holds by `local://` src is called.
		await writeLocalTemplate({
			id: localId,
			name: opts?.preserveName ? "" : name,
			edit: edit as unknown as Record<string, unknown>,
			...(library ? { library } : {}),
			...(useProjectStore.getState().generationInProgress
				? {}
				: { media: localMediaEntries(project.mediaLibrary.items) }),
		});
		const { bindProjectToTemplate } = await import(
			"@/packages/actioneditor-editor/services/project-template-binding"
		);
		bindProjectToTemplate(project.id, localId);
		if (savedHash) autoSaveManager.markProjectSaved(savedHash);
		console.log(`[openreel-automation] Saved template on this device: ${localId}`);
		return localId;
	}
	// The edit-history steps this page has had of that row: the route keeps every
	// other step in it (another session's), even when this save goes over a
	// row that moved on (force, or no version).
	const { historyBaseFor, noteHistoryBase } = await import("@/lib/template/sync");
	const historyBase = overwriteId ? historyBaseFor(overwriteId) : null;
	let lineage: Record<string, unknown> | null | undefined;
	try {
		const { lineageForSave } = await import(
			"@/packages/actioneditor-editor/editor/lineage-history"
		);
		lineage = lineageForSave() as Record<string, unknown> | null;
	} catch {
		lineage = undefined;
	}
	const res = overwriteId
		? await fetch(`${context.templatesApiBase}/${encodeURIComponent(overwriteId)}${qs}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({
					...(opts?.preserveName ? {} : { name }),
					edit,
					...(lineage !== undefined ? { lineage } : {}),
					...(opts?.expectedUpdatedAt
						? { expected_updated_at: opts.expectedUpdatedAt }
						: {}),
					...(historyBase ? { history_base: historyBase } : {}),
				}),
			})
		: await fetch(`${context.templatesApiBase}${qs}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({
					name,
					edit,
					projectIds: opts?.projectIds,
					source: opts?.source ?? null,
				}),
			});

	if (!res.ok) {
		let detail = "";
		let changed = false;
		let savedAt: string | null = null;
		try {
			const body = (await res.json()) as { error?: string };
			detail = body.error ? `: ${body.error}` : "";
			if (body.error === TEMPLATE_CHANGED && overwriteId) {
				changed = true;
				// When the save that won was made, as the route reports it.
				savedAt = currentVersionFromRefusal(body);
			}
		} catch {
			/* ignore */
		}
		if (changed && overwriteId) throw new TemplateChangedError(overwriteId, savedAt);
		throw new Error(`Failed to save template: ${res.status}${detail}`);
	}

	const data = await res.json();
	const templateId = data.id || data.templateId;
	if (!templateId) throw new Error("No template ID returned from save");

	const { noteTemplateVersion } = await import(
		"@/packages/actioneditor-editor/services/editor-session-realm"
	);
	noteTemplateVersion(templateId, data.updated_at);
	// The edit as the row now holds it (the route's answer when it carries one).
	const { noteTemplateSynced } = await import("@/lib/template/sync");
	const written = data.edit && typeof data.edit === "object" ? data.edit : edit;
	noteTemplateSynced(templateId, data.updated_at, written);
	// Its steps came from this page's undo stack (the route adds only superseded
	// ones). Not a Generate run's save of its own project.
	if (!useProjectStore.getState().generationInProgress) noteHistoryBase(templateId, written);
	// That row holds this project now: a later save of it there is not a stray.
	const { bindProjectToTemplate } = await import(
		"@/packages/actioneditor-editor/services/project-template-binding"
	);
	bindProjectToTemplate(project.id, templateId);
	if (savedHash) autoSaveManager.markProjectSaved(savedHash);

	console.log(`[openreel-automation] Saved template: ${templateId}`);
	return templateId;
}

/**
 * Sync the live TitleEngine text clips into project._shotstack.textClipData so
 * they survive the ShotStack round-trip and reappear in the editor.
 *
 * openReelToShotstack only serializes text clips that already exist in
 * _shotstack.textClipData (each needs an `originalAsset` to be emitted at all).
 * Text overlays added by the auto-clip pipeline live exclusively in the
 * TitleEngine and never get a textClipData entry, so they would otherwise be
 * dropped on save. This mirrors the editor's manual-save sync but also CREATES
 * entries (with a synthetic originalAsset) for clips that have none yet.
 */
async function syncTitleClipsIntoTemplate(
	project: { settings: { width?: number; height?: number }; _shotstack?: Record<string, unknown> },
): Promise<void> {
	try {
		const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
		const titleEngine = useEngineStore.getState().getTitleEngine();
		if (!titleEngine) return;

		const textClips = titleEngine.getAllTextClips();
		if (!textClips || textClips.length === 0) return;

		const shot = (project._shotstack ??= {}) as Record<string, unknown>;
		const textClipData = (shot.textClipData ??= {}) as Record<string, Record<string, unknown>>;

		for (const tc of textClips) {
			textClipData[tc.id] = textClipSidebandRecord(tc, textClipData[tc.id], project.settings);
		}

		console.log(
			`[openreel-automation] Synced ${textClips.length} title clip(s) into template textClipData`,
		);
	} catch (e) {
		console.warn("[openreel-automation] Failed to sync title clips into template:", e);
	}
}

/**
 * Sync live GraphicsEngine shape geometry into project._shotstack.shapeClipData,
 * as the editor's Save button does, so every save path writes the same size.
 */
async function syncShapeClipsIntoTemplate(
	project: { settings: { width?: number; height?: number }; _shotstack?: Record<string, unknown> },
): Promise<void> {
	try {
		const shot = project._shotstack;
		const map = shot?.shapeClipData as Record<string, Record<string, unknown>> | undefined;
		if (!shot || !map || Object.keys(map).length === 0) return;
		const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
		const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
		const clips = graphicsEngine?.getAllShapeClips?.();
		if (!clips || clips.length === 0) return;
		const { syncShapeClipsIntoSideband } = await import("./sideband/shape-clip");
		const next = { ...map };
		syncShapeClipsIntoSideband(next, clips, project.settings);
		shot.shapeClipData = next;
	} catch (e) {
		console.warn("[openreel-automation] Failed to sync shape clips into template:", e);
	}
}

/**
 * Sync live GraphicsEngine SVGs into project._shotstack.svgClipData, as the
 * editor's Save button does: their place, size, rotation and keyframes, and an
 * entry for an SVG that has none (a motion graphic, a slide graphic), which no
 * save wrote, so it was missing from the template.
 */
async function syncSvgClipsIntoTemplate(
	project: { settings: { width?: number; height?: number }; _shotstack?: Record<string, unknown> },
): Promise<void> {
	try {
		const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
		const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
		const clips = graphicsEngine?.getAllSVGClips?.();
		if (!clips || clips.length === 0) return;
		const { syncSvgClipsIntoSideband } = await import("./sideband/svg-clip");
		const shot = (project._shotstack ??= {}) as Record<string, unknown>;
		const next = { ...((shot.svgClipData ?? {}) as Record<string, Record<string, unknown>>) };
		syncSvgClipsIntoSideband(next, clips, project.settings);
		shot.svgClipData = next;
	} catch (e) {
		console.warn("[openreel-automation] Failed to sync SVG clips into template:", e);
	}
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Detect source video resolution by loading metadata in a <video> element.
 */
async function detectVideoResolution(url: string): Promise<{ width: number; height: number }> {
	return new Promise((resolve) => {
		const video = document.createElement("video");
		video.preload = "metadata";
		video.muted = true;
		video.crossOrigin = "anonymous";

		const timeout = setTimeout(() => {
			video.src = "";
			resolve({ width: 1920, height: 1080 });
		}, MEDIA_LOAD_TIMEOUT_MS);

		video.onloadedmetadata = () => {
			clearTimeout(timeout);
			const w = video.videoWidth || 1920;
			const h = video.videoHeight || 1080;
			video.src = "";
			resolve({ width: w, height: h });
		};

		video.onerror = () => {
			clearTimeout(timeout);
			video.src = "";
			resolve({ width: 1920, height: 1080 });
		};

		video.src = url;
	});
}

/**
 * Choose export resolution. Cap at 4K, fallback to 1080p on low-memory devices.
 * Ensure even dimensions for encoder compatibility.
 */
export function chooseExportResolution(sourceW: number, sourceH: number): { width: number; height: number } {
	const nav = navigator as { deviceMemory?: number; userAgent?: string };
	const lowMemory = nav.deviceMemory != null && nav.deviceMemory < 4;
	// Safari/iOS does NOT implement navigator.deviceMemory, so the low-memory cap
	// never triggers there and phones would otherwise export at full/4K source
	// resolution (slow, OOM-prone). Detect mobile via UA and cap regardless.
	const isMobile =
		typeof nav.userAgent === "string" &&
		/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(nav.userAgent);

	let w = sourceW;
	let h = sourceH;

	// Cap at 4K
	if (w > 3840) { h = Math.round(h * (3840 / w)); w = 3840; }
	if (h > 2160) { w = Math.round(w * (2160 / h)); h = 2160; }

	// Low-memory or mobile devices: cap at 1080p for stable, faster exports.
	if (lowMemory || isMobile) {
		if (w > 1920) { h = Math.round(h * (1920 / w)); w = 1920; }
		if (h > 1080) { w = Math.round(w * (1080 / h)); h = 1080; }
	}

	// Even dimensions
	w = Math.round(w / 2) * 2;
	h = Math.round(h / 2) * 2;

	return { width: Math.max(w, 2), height: Math.max(h, 2) };
}

// ─── 6. Add Subtitles to Project ─────────────────────────────────────────────

/**
 * Add word-timed subtitles to the current project for a specific clip range.
 *
 * Filters `words` to those within [clipStartSec, clipEndSec], offsets them to
 * project-local time (starting from 0), groups into subtitle segments, and
 * adds each to the project store.
 *
 * Returns the number of subtitles added.
 */
export async function addSubtitlesToProject(opts: {
	words: Array<{ text: string; start: number; end: number }>;
	clipStartSec: number;
	clipEndSec: number;
	animationStyle: string;
	captionStyle: import("@actioneditor/core").CaptionStyle;
	/** Shift all subtitles later by this many seconds (e.g. intro segment). */
	timeOffset?: number;
}): Promise<number> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { groupWordsIntoSubtitles } = await import("@/lib/caption/subtitle-builder");

	const clipDuration = opts.clipEndSec - opts.clipStartSec;

	// Diagnostic: log word coverage
	const allWordCount = opts.words.length;
	const firstWord = opts.words[0];
	const lastWord = opts.words[opts.words.length - 1];
	console.log(
		`[openreel-automation] Subtitle word scan: ${allWordCount} total words, ` +
		`range [${firstWord?.start?.toFixed(1)}s → ${lastWord?.end?.toFixed(1)}s], ` +
		`clip range [${opts.clipStartSec.toFixed(1)}s → ${opts.clipEndSec.toFixed(1)}s] (${clipDuration.toFixed(1)}s)`,
	);

	// Filter words to those that OVERLAP the clip range.
	// Previously used an AND condition (w.start >= clipStart && w.end <= clipEnd)
	// which dropped words straddling boundaries or with slightly misaligned
	// timestamps from the transcription service, creating gaps in the middle
	// of the clip transcript. Overlap logic is more robust: include any word
	// whose time range intersects the clip range, with 0.5s tolerance.
	const clipWords = opts.words.filter(
		(w) => w.end > opts.clipStartSec - 0.5 && w.start < opts.clipEndSec + 0.5,
	);

	console.log(
		`[openreel-automation] Matched ${clipWords.length}/${allWordCount} words in clip range` +
		(clipWords.length > 0
			? ` [${clipWords[0].start.toFixed(1)}s → ${clipWords[clipWords.length - 1].end.toFixed(1)}s]`
			: ""),
	);

	if (clipWords.length === 0) {
		console.warn("[openreel-automation] No words found in clip range, skipping subtitles");
		return 0;
	}

	// Offset to project-local time (subtract clip start so subtitles start from 0).
	// Clamp to [0, clipDuration] to prevent out-of-range timestamps from words
	// that straddle the clip boundaries.
	const offsetWords = clipWords.map((w) => ({
		text: w.text,
		start: Math.max(0, Math.min(clipDuration, w.start - opts.clipStartSec)),
		end: Math.max(0, Math.min(clipDuration, w.end - opts.clipStartSec)),
	}));

	const lastOffset = offsetWords[offsetWords.length - 1];
	const coveragePercent = ((lastOffset.end / clipDuration) * 100).toFixed(0);
	console.log(
		`[openreel-automation] Offset words span 0s → ${lastOffset.end.toFixed(1)}s ` +
		`(${coveragePercent}% of ${clipDuration.toFixed(1)}s clip)`,
	);

	// Diagnostic: detect gaps > 1s between consecutive words
	for (let gi = 1; gi < offsetWords.length; gi++) {
		const gap = offsetWords[gi].start - offsetWords[gi - 1].end;
		if (gap > 1.0) {
			console.warn(
				`[openreel-automation] ⚠️ Gap of ${gap.toFixed(1)}s between words ` +
				`"${offsetWords[gi - 1].text}" (ends ${offsetWords[gi - 1].end.toFixed(2)}s) and ` +
				`"${offsetWords[gi].text}" (starts ${offsetWords[gi].start.toFixed(2)}s)`,
			);
		}
	}

	// Group into subtitle segments. The second arg (clipStartTime) shifts every
	// subtitle later — used to offset past an intro segment on the composed timeline.
	const subtitles = groupWordsIntoSubtitles(
		offsetWords,
		opts.timeOffset ?? 0,
		opts.animationStyle,
		opts.captionStyle,
		undefined,
		undefined,
		{ canvasWidth: useProjectStore.getState().project?.settings?.width },
	);

	// Add each subtitle to the project
	const store = useProjectStore.getState();
	for (const sub of subtitles) {
		await store.addSubtitle(sub);
	}

	console.log(
		`[openreel-automation] Added ${subtitles.length} subtitles to project ` +
		`(covering ${subtitles.length > 0 ? `${subtitles[0].startTime.toFixed(1)}s → ${subtitles[subtitles.length - 1].endTime.toFixed(1)}s` : "none"})`,
	);
	return subtitles.length;
}

// ─── Auto-Reframe Integration ────────────────────────────────────────────────

import type {
	ReframeResult,
	ReframeKeyframe,
} from "@actioneditor/core/ai/auto-reframe-engine";

export interface ApplyReframeOptions {
	/** The clip to apply reframe keyframes to */
	clipId: string;
	/** The reframe analysis result */
	reframeResult: ReframeResult;
	/** Source video dimensions (for normalizing pixel coordinates to 0-1) */
	sourceWidth: number;
	sourceHeight: number;
	/** Target aspect ratio preset name (for logging) */
	targetRatio?: string;
	/** Fill mode for expanded crops (text-aware reframing) */
	expandedFillMode?: "blur" | "black";
}

/**
 * Apply auto-reframe results to a clip on the timeline.
 *
 * Converts the engine's pixel-space crop keyframes into normalized (0-1) crop
 * keyframes on the OpenReel Keyframe format, then writes them to the clip.
 *
 * Also updates the project dimensions to match the reframe output size.
 */
export async function applyReframeToClip(opts: ApplyReframeOptions): Promise<void> {
	const { clipId, reframeResult, sourceWidth, sourceHeight } = opts;

	if (!reframeResult.success || reframeResult.keyframes.length === 0) {
		console.warn("[openreel-automation] No reframe keyframes to apply");
		return;
	}

	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");

	console.log(
		`[openreel-automation] Applying ${reframeResult.keyframes.length} reframe keyframes ` +
		`to clip ${clipId} (${opts.targetRatio ?? "unknown"} → ${reframeResult.outputWidth}×${reframeResult.outputHeight})`,
	);

	// One gesture, one undo step. Reframing resizes the project, rewrites the
	// clip's keyframes and sets a base crop; ungrouped, taking it back meant
	// several Ctrl+Z presses with the project half-reframed in between.
	const history = useProjectStore.getState().actionHistory;
	history.beginGroup(`Auto-reframe to ${opts.targetRatio ?? "target ratio"}`);
	try {
		// Update project dimensions FIRST — this triggers responsiveResize which
		// rescales all clip transforms. We set our keyframes/crop AFTER so they
		// aren't mangled by the resize.
		const resized = await useProjectStore.getState().updateSettings({
			width: reframeResult.outputWidth,
			height: reframeResult.outputHeight,
		});
		if (!resized.success) {
			throw new Error(resized.error?.message || `The project cannot be ${reframeResult.outputWidth} × ${reframeResult.outputHeight}.`);
		}

		// Subsample keyframes — we don't need 30 per second; one per 0.5s is enough
		// since the TransformAnimator interpolates between them
		const subsampledKeyframes = subsampleReframeKeyframes(reframeResult.keyframes, 2);

		// Convert pixel-space crops to normalized 0-1 range
		const openReelKeyframes: Array<{
			id: string;
			time: number;
			property: string;
			value: number;
			easing: "ease-in-out";
		}> = [];

		for (const kf of subsampledKeyframes) {
			const normalizedX = kf.cropX / sourceWidth;
			const normalizedY = kf.cropY / sourceHeight;
			const normalizedW = kf.cropWidth / sourceWidth;
			const normalizedH = kf.cropHeight / sourceHeight;
			const t = kf.time;

			openReelKeyframes.push(
				{
					id: `reframe-crop-x-${t.toFixed(3)}`,
					time: t,
					property: "crop.x",
					value: Math.max(0, Math.min(1, normalizedX)),
					easing: "ease-in-out",
				},
				{
					id: `reframe-crop-y-${t.toFixed(3)}`,
					time: t,
					property: "crop.y",
					value: Math.max(0, Math.min(1, normalizedY)),
					easing: "ease-in-out",
				},
				{
					id: `reframe-crop-w-${t.toFixed(3)}`,
					time: t,
					property: "crop.width",
					value: Math.max(0.01, Math.min(1, normalizedW)),
					easing: "ease-in-out",
				},
				{
					id: `reframe-crop-h-${t.toFixed(3)}`,
					time: t,
					property: "crop.height",
					value: Math.max(0.01, Math.min(1, normalizedH)),
					easing: "ease-in-out",
				},
			);
		}

		// Re-read store AFTER updateSettings to get fresh project state
		const freshStore = useProjectStore.getState();

		// Remove existing reframe keyframes (if re-running analysis)
		const clip = freshStore.project?.timeline.tracks
			.flatMap((t) => t.clips)
			.find((c) => c.id === clipId);

		if (clip) {
			const nonReframeKeyframes = clip.keyframes.filter(
				(kf) => !kf.id.startsWith("reframe-crop-"),
			);
			const allKeyframes = [...nonReframeKeyframes, ...openReelKeyframes];
			freshStore.updateClipKeyframes(clipId, allKeyframes);
		}

		// Set the initial crop on the base transform (first keyframe values)
		if (subsampledKeyframes.length > 0) {
			const first = subsampledKeyframes[0];
			useProjectStore.getState().updateClipTransform(clipId, {
				crop: {
					x: first.cropX / sourceWidth,
					y: first.cropY / sourceHeight,
					width: first.cropWidth / sourceWidth,
					height: first.cropHeight / sourceHeight,
				},
				cropFillMode: opts.expandedFillMode ?? "blur",
			}, { keepCropKeyframes: true });
		}

		console.log(
			`[openreel-automation] Reframe applied: ${openReelKeyframes.length} keyframes, ` +
			`project resized to ${reframeResult.outputWidth}×${reframeResult.outputHeight}`,
		);
	} finally {
		history.endGroup();
	}
}

/**
 * Subsample reframe keyframes to reduce count while preserving key moments.
 * Keeps every Nth keyframe of each shot, and always a shot's first and last:
 * a keyframe marked `cut` starts a new shot, and keeping the frame before it
 * and the frame it is on makes the window jump there instead of sliding
 * across the picture.
 */
export function subsampleReframeKeyframes(
	keyframes: ReframeKeyframe[],
	targetFps: number,
): ReframeKeyframe[] {
	if (keyframes.length <= 2) return keyframes;

	const duration = keyframes[keyframes.length - 1].time - keyframes[0].time;
	const sourceFps = keyframes.length / Math.max(duration, 0.001);
	const step = Math.max(1, Math.round(sourceFps / targetFps));

	const result: ReframeKeyframe[] = [];
	let start = 0;
	for (let i = 1; i <= keyframes.length; i++) {
		if (i < keyframes.length && !keyframes[i].cut) continue;
		// One shot: keyframes[start .. i - 1]
		const last = i - 1;
		result.push(keyframes[start]);
		for (let j = start + step; j < last; j += step) result.push(keyframes[j]);
		if (last > start) result.push(keyframes[last]);
		start = i;
	}
	return result;
}


// ─── Zoomed-Out Layout (Jitter Fallback) ─────────────────────────────────────

export interface VideoLayout {
	verticalAlign: number;
	scale: number;
	fillMode: "black" | "blur" | "color";
	fillColor?: string;
}

export interface ApplyZoomedOutOptions {
	clipId: string;
	sourceWidth: number;
	sourceHeight: number;
	targetRatio: string;
	videoLayout: VideoLayout;
}

/**
 * Position the source video within a target-ratio canvas using contain-fit,
 * instead of the face-tracking crop-and-pan approach. Used when jitter is
 * detected or the user forces zoomed-out mode.
 *
 * The video is scaled to fit within the canvas (letterboxed/pillarboxed) and
 * positioned according to videoLayout.verticalAlign. Background fill can be
 * black, blur, or a custom color.
 */
export async function applyZoomedOutLayout(opts: ApplyZoomedOutOptions): Promise<void> {
	const { clipId, sourceWidth, sourceHeight, targetRatio, videoLayout } = opts;

	let dims: { width: number; height: number };
	try {
		// Pinned to 1080p rather than the MCP authoring default: the clip's own
		// export quality is applied downstream, so taking the higher default here
		// would upscale every reframed clip before it reaches that step.
		dims = dimensionsForRatio(targetRatio, "1080p");
	} catch {
		console.warn(`[openreel-automation] Unknown ratio "${targetRatio}", skipping zoomed-out layout`);
		return;
	}

	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");

	// First, update the project dimensions to the target ratio.
	// IMPORTANT: updateSettings triggers responsiveResize which rescales ALL clip transforms.
	// We MUST set our transform AFTER this call, re-reading fresh store state.
	await useProjectStore.getState().updateSettings({
		width: dims.width,
		height: dims.height,
	});

	// ── Compute contain-fit transform ─────────────────────────────────
	// The engine's non-crop path now CONTAIN-FITS the source within the
	// canvas (preserving aspect ratio), matching the editor preview
	// renderer (drawFrameWithTransform). transform.scale is therefore a
	// pure UNIFORM multiplier — we no longer need to compute non-uniform
	// scale values to undo a stretch.
	//
	// videoLayout.scale (1.0 = fit) multiplies the contained size uniformly.
	const srcW = sourceWidth || 1920;
	const srcH = sourceHeight || 1080;
	const userScale = videoLayout.scale;

	// ── Vertical positioning ──────────────────────────────────────────
	// Determine the contained (letterbox/pillarbox) height of the video at
	// userScale, then position it within the free vertical space.
	// position is in CANVAS pixels (applied before ctx.scale in the engine).
	const srcAspect = srcW / srcH;
	const canvasAspect = dims.width / dims.height;
	const containedH = srcAspect > canvasAspect
		? dims.width / srcAspect // letterbox: fit by width
		: dims.height; // pillarbox: fit by height
	const visibleH = containedH * userScale;
	const freeSpace = dims.height - visibleH;
	const verticalOffset = freeSpace > 0
		? (videoLayout.verticalAlign - 0.5) * freeSpace
		: 0;

	console.log(
		`[openreel-automation] Zoomed-out layout for ${targetRatio}: ` +
		`src=${srcW}×${srcH}, canvas=${dims.width}×${dims.height}, ` +
		`userScale=${userScale.toFixed(3)}, containedH=${containedH.toFixed(1)}px, ` +
		`verticalOffset=${verticalOffset.toFixed(1)}px, fill=${videoLayout.fillMode}`,
	);

	// Re-read fresh store state AFTER updateSettings — responsiveResize already ran
	// and rescaled all clip transforms. Now we override with our desired values.
	useProjectStore.getState().updateClipTransform(clipId, {
		position: { x: 0, y: verticalOffset },
		scale: { x: userScale, y: userScale },
		backgroundFill: videoLayout.fillMode,
		backgroundFillColor: videoLayout.fillColor,
	});

	console.log(
		`[openreel-automation] Zoomed-out layout applied: ` +
		`project resized to ${dims.width}×${dims.height}`,
	);
}


// ─── Overlay Layers ──────────────────────────────────────────────────────────

export interface OverlayLayerConfig {
	id: string;
	type: "text" | "image";
	text?: string;
	imageUrl?: string;
	position: { x: number; y: number };
	widthFraction: number;
	fontSize?: number;
	fontFamily?: string;
	fontColor?: string;
	fontWeight?: number;
	backgroundColor?: string;
	borderRadius?: number;
	opacity: number;
	timing: { startOffset: number; endOffset: number } | null;
	/**
	 * Which segment span this overlay covers: `{ intro, main, outro }`. Missing =
	 * main-only (backward compatible). Set all three for a full-video watermark.
	 */
	scope?: { intro?: boolean; main?: boolean; outro?: boolean };
}

export interface AddOverlayLayersOptions {
	overlayLayers: OverlayLayerConfig[];
	clipStartSec: number;
	clipEndSec: number;
	targetWidth: number;
	targetHeight: number;
	/**
	 * Segment spans (seconds, on the composed timeline). When provided, overlay
	 * timing offsets resolve relative to the union of the layer's scope. Missing
	 * = the whole timeline is "main".
	 */
	segments?: {
		introDuration?: number;
		mainDuration?: number;
		outroDuration?: number;
	};
}

/**
 * Create text/image overlay clips in the OpenReel project from layer configs.
 * Each overlay becomes a real clip on its own track, visible in the editor.
 */
export async function addOverlayLayers(opts: AddOverlayLayersOptions): Promise<number> {
	const { overlayLayers, clipStartSec, clipEndSec, targetWidth, targetHeight } = opts;

	if (!overlayLayers || overlayLayers.length === 0) return 0;

	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const clipDuration = clipEndSec - clipStartSec;
	let addedCount = 0;

	// Resolve the composed-timeline span an overlay covers from its scope. Missing
	// scope = main-only (backward compatible). A watermark scopes all three.
	const introDuration = opts.segments?.introDuration ?? 0;
	const mainDuration = opts.segments?.mainDuration ?? clipDuration;
	const outroDuration = opts.segments?.outroDuration ?? 0;
	const mainStart = introDuration;
	const outroStart = introDuration + mainDuration;
	const resolveSpan = (scope?: { intro?: boolean; main?: boolean; outro?: boolean }) => {
		const spans: Array<[number, number]> = [];
		if (scope?.intro && introDuration > 0) spans.push([0, introDuration]);
		if (scope?.outro && outroDuration > 0) spans.push([outroStart, outroStart + outroDuration]);
		// Default to main when no scope, or when main is explicitly included.
		if (!scope || scope.main || spans.length === 0) spans.push([mainStart, mainStart + mainDuration]);
		const start = Math.min(...spans.map((s) => s[0]));
		const end = Math.max(...spans.map((s) => s[1]));
		return { start, end };
	};

	for (const layer of overlayLayers) {
		try {
			// Re-read store state each iteration so we see tracks/clips added in previous iterations
			const store = useProjectStore.getState();

			if (layer.type === "text" && layer.text) {
				console.log(`[openreel-automation] Creating text overlay: "${layer.text}" (fontSize=${layer.fontSize}, pos=${layer.position.x},${layer.position.y})`);

				// Create a text track at position 0 (top of stack) so it renders
				// ON TOP of video. The renderer draws tracks in descending index
				// order — lower index = drawn last = visually on top.
				const trackResult = await store.addTrack("text", 0);
				if (!trackResult.success) {
					console.warn(`[openreel-automation] ❌ Failed to add text track for overlay "${layer.text}":`, trackResult);
					continue;
				}
				console.log(`[openreel-automation] ✅ Text track added successfully`);

				// Re-read store after addTrack to get the updated project with the new track
				const freshStore = useProjectStore.getState();
				// We inserted at position 0, so the new track is the first track in the timeline
				const newTrack = freshStore.project.timeline.tracks[0];
				if (!newTrack) {
					console.warn(`[openreel-automation] ❌ No text track found after addTrack`);
					continue;
				}
				console.log(`[openreel-automation] Found text track: ${newTrack.id} (type=${newTrack.type}, total tracks=${freshStore.project.timeline.tracks.length})`);

				// Calculate timing (scoped to intro/main/outro span when set).
				const startOffset = layer.timing?.startOffset ?? 0;
				const endOffset = layer.timing?.endOffset ?? 0;
				const span = resolveSpan(layer.scope);
				const layerStart = span.start + startOffset;
				const layerDuration = Math.max(0.5, (span.end - span.start) - startOffset - endOffset);
				console.log(`[openreel-automation] Timing: start=${layerStart}s, duration=${layerDuration}s (span=${span.start}-${span.end}s)`);

				// Create the text clip with styling
				const textClip = store.createTextClip(
					newTrack.id,
					layerStart,
					layer.text,
					layerDuration,
					{
						fontSize: layer.fontSize ?? 48,
						fontFamily: layer.fontFamily ?? "Inter",
						color: layer.fontColor ?? "#ffffff",
						fontWeight: (layer.fontWeight ?? 700) as 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900,
						backgroundColor: layer.backgroundColor ?? "rgba(0, 0, 0, 0.6)",
						textAlign: "center" as const,
					},
				);

				if (textClip) {
					// Position the text clip on the canvas.
					// The text renderer uses NORMALIZED 0-1 coordinates:
					//   position.x=0.5 = horizontal center
					//   position.y=0.5 = vertical center
					//   position.x=0 = left edge, position.x=1 = right edge
					// The layer.position values are already in 0-1 range.
					useProjectStore.getState().updateTextTransform(textClip.id, {
						position: { x: layer.position.x, y: layer.position.y },
						scale: { x: layer.widthFraction, y: layer.widthFraction },
						opacity: layer.opacity,
					});

					// Verify the text clip is in the titleEngine
					const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
					const te = useEngineStore.getState().titleEngine;
					const allClips = te?.getAllTextClips() ?? [];
					const found = allClips.find((c) => c.id === textClip.id);

					addedCount++;
					console.log(
						`[openreel-automation] ✅ Text overlay created: id="${textClip.id}", ` +
						`trackId="${textClip.trackId}", text="${layer.text}", ` +
						`pos=(${layer.position.x.toFixed(3)}, ${layer.position.y.toFixed(3)}), scale=${layer.widthFraction}, ` +
						`duration=${layerDuration}s, inTitleEngine=${!!found}, totalTextClips=${allClips.length}`,
					);
				} else {
					console.warn(`[openreel-automation] ❌ createTextClip returned null for "${layer.text}"`);
				}
			} else if (layer.type === "image" && layer.imageUrl) {
				// For image layers, import the image as media and add to an image track
				// Insert at position 0 so it renders on top of video (same as text tracks)
				const trackResult = await store.addTrack("image", 0);
				if (!trackResult.success) {
					console.warn(`[openreel-automation] Failed to add image track for overlay`);
					continue;
				}

				// Fetch the image and import it
				try {
					const response = await fetch(layer.imageUrl);
					const blob = await response.blob();
					const file = new File([blob], `overlay-${layer.id}.png`, { type: blob.type });

					// Re-read store after addTrack to find the new track (at position 0)
					const storeAfterTrack = useProjectStore.getState();
					const mediaResult = await storeAfterTrack.importMedia(file);

					if (mediaResult.success) {
						// Re-read store after importMedia
						const storeAfterMedia = useProjectStore.getState();
						// We inserted at position 0, so the new track is the first track
						const newTrack = storeAfterMedia.project.timeline.tracks[0];
						if (!newTrack) continue;

						const startOffset = layer.timing?.startOffset ?? 0;
						const endOffset = layer.timing?.endOffset ?? 0;
						const span = resolveSpan(layer.scope);
						const layerStart = span.start + startOffset;
						const layerDuration = Math.max(0.5, (span.end - span.start) - startOffset - endOffset);

						// Find the imported media item
						const mediaItem = storeAfterMedia.project.mediaLibrary.items.find((m) => m.id === mediaResult.actionId);
						if (!mediaItem) continue;

						await storeAfterMedia.addClip(newTrack.id, mediaItem.id, layerStart);

						// Re-read store after addClip to find the placed clip
						const storeAfterClip = useProjectStore.getState();
						const addedClip = storeAfterClip.project.timeline.tracks
							.find((t) => t.id === newTrack.id)?.clips
							.slice(-1)[0];

						if (addedClip) {
							const posX = (layer.position.x - 0.5) * targetWidth;
							const posY = (layer.position.y - 0.5) * targetHeight;
							storeAfterClip.updateClipTransform(addedClip.id, {
								position: { x: posX, y: posY },
								scale: { x: layer.widthFraction, y: layer.widthFraction },
								opacity: layer.opacity,
							});
						}

						addedCount++;
						console.log(`[openreel-automation] Added image overlay: ${layer.imageUrl}`);
					}
				} catch (fetchErr) {
					console.warn(`[openreel-automation] Failed to fetch image for overlay:`, fetchErr);
				}
			}
		} catch (layerErr) {
			console.warn(`[openreel-automation] Failed to add overlay layer "${layer.id}":`, layerErr);
		}
	}

	console.log(`[openreel-automation] Added ${addedCount}/${overlayLayers.length} overlay layers`);
	return addedCount;
}
