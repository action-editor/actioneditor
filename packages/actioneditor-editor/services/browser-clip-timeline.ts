/**
 * The scene timeline (media_understand with clipTimeline) in this tab, or in
 * the 9B editor's Chrome on a box (lib/fleet/editor-vision-fallback.ts), when no
 * vision box is up: one caption per coarse timestamp from the small picture
 * model, and ffmpeg's scene score over sampled stills inside the windows a
 * clip idea asked to refine. Same walk and shapes as the box
 * (lib/clip/timeline.ts mirrors workers/ai-image-video/src/vision-clip-timeline.mjs);
 * stills are not uploaded from a tab, so frames carry no imageUrl. Each
 * frame keeps the whole describe answer as `structured`. Frames of a library
 * file (args.file) resume from the moments this model saved for it and are
 * saved as they come (libraryMomentHooks).
 */

import { type FrameDescription, SCENE_MIN_SCORE, type SceneChange, TIMELINE_LONG_SIDE, type TimelineFrame, buildClipTimeline, describeDetails, meanFrameDifference, sceneScore } from "@/lib/clip/timeline";
import { framesFromMoments, type MomentRow, momentRowsFromFrames } from "@/lib/source/vision/moments";
import {
	parseVisionStructured,
	VISION_DESCRIBE_MAX_TOKENS,
	VISION_DESCRIBE_RETRY_TEMPERATURE,
	VISION_SCHEMA_BY_MODE,
	VISION_SYSTEM_BY_MODE,
} from "@/lib/vision/understand";
import { browserBuild, fetchMedia, frameToJpeg, type PictureAsk, withPictureModel } from "./browser-understand";
import type { McpProgress } from "./mcp-relay-client";

/** Stills per second read for a cut; ffmpeg reads every frame, a seek per still cannot. */
export const SCENE_SCAN_FPS = 8;
/** Long side of the still the difference is taken over. */
const SCENE_SIDE = 160;

/** A describe field as one line of 500 chars at most. */
function describeLine(value: unknown): string {
	return String(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 500);
}

/**
 * The box's describe answer for one still (workers/ai-image-video/src/vision-job.mjs
 * parseDescribeStructured): { caption, setting, action, mood, camera }, each
 * one line ("" when missing); null for an answer that is not JSON or has
 * every field empty.
 */
export function structuredFromDescribe(text: string): FrameDescription | null {
	const parsed = parseVisionStructured("describe", text);
	if (!parsed.ok || !("caption" in parsed.structured)) return null;
	const s = parsed.structured;
	const out: FrameDescription = {
		caption: describeLine(s.caption),
		setting: describeLine(s.setting),
		action: describeLine(s.action),
		mood: describeLine(s.mood),
		camera: describeLine(s.camera),
		...describeDetails(s as unknown as Record<string, unknown>),
	};
	return out.caption || out.setting || out.action || out.mood || out.camera || out.onScreenText || out.people || out.logos || out.products
		? out
		: null;
}

/** The box's caption from a describe answer: the caption field, one line, 500 chars. */
export function captionFromDescribe(text: string): string {
	return structuredFromDescribe(text)?.caption ?? "";
}

/** Resume and per-chunk saves for a timeline (lib/clip/timeline.ts buildClipTimeline). */
export interface ClipTimelineHooks {
	/** Frames an earlier run captioned: kept, and their times not described again. */
	existing?: TimelineFrame[] | null;
	/** Each MOMENT_CHUNK newly captioned frames, then the rest; a failure comes back as momentsError. */
	onMoments?: ((frames: TimelineFrame[]) => Promise<void> | void) | null;
}

/**
 * One still's describe answer from the picture model: the box's single-still
 * prompt under the describe grammar, with room for the longest answer it
 * allows, and one retry at a higher temperature (workers/ai-image-video/src/vision-job.mjs
 * describeOneStillStructured does the same).
 */
export async function describeTimelineStill(
	ask: (request: PictureAsk) => Promise<string>,
	jpeg: ArrayBuffer,
): Promise<FrameDescription | null> {
	const request: PictureAsk = {
		system: VISION_SYSTEM_BY_MODE.describe,
		prompt: "Pictures: Picture 1. JSON only.",
		images: [jpeg],
		schema: VISION_SCHEMA_BY_MODE.describe,
		maxTokens: VISION_DESCRIBE_MAX_TOKENS,
	};
	const first = structuredFromDescribe(await ask(request));
	if (first) return first;
	const retryText = await ask({ ...request, temperature: VISION_DESCRIBE_RETRY_TEMPERATURE });
	const second = structuredFromDescribe(retryText);
	if (!second) console.warn("[vision] describe gave nothing usable twice:", retryText.slice(0, 400));
	return second;
}

/** A library file the frames come from, with where their 0 s sits in it. */
export interface LibraryFileRef {
	provider: string;
	fileId: string;
	tOffsetSec: number;
}

function momentFileOf(raw: unknown): LibraryFileRef | null {
	if (!raw || typeof raw !== "object") return null;
	const f = raw as Record<string, unknown>;
	const provider = typeof f.provider === "string" ? f.provider.trim() : "";
	const fileId = typeof f.fileId === "string" ? f.fileId.trim() : "";
	if (!provider || !fileId) return null;
	const offset = typeof f.tOffsetSec === "number" && Number.isFinite(f.tOffsetSec) && f.tOffsetSec > 0 ? f.tOffsetSec : 0;
	return { provider, fileId, tOffsetSec: offset };
}

/** The moments this model saved for a file one of the user's running jobs holds (GET /api/source-vision/moments); none when the read fails. */
export async function savedMomentRows(file: { provider: string; fileId: string }, model: string): Promise<MomentRow[]> {
	try {
		const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId, model });
		const res = await fetch(`/api/source-vision/moments?${q}`, { credentials: "include" });
		if (!res.ok) return [];
		const body = (await res.json().catch(() => null)) as { moments?: unknown } | null;
		return Array.isArray(body?.moments) ? (body.moments as MomentRow[]) : [];
	} catch {
		return [];
	}
}

/** Save one chunk of a file's new captions (POST /api/source-vision/persist); throws when the app did not keep it. */
export async function saveMomentChunk(file: LibraryFileRef, model: string, frames: TimelineFrame[]): Promise<void> {
	const moments = momentRowsFromFrames(frames, file.tOffsetSec);
	if (!moments.length) return;
	const res = await fetch("/api/source-vision/persist", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ momentChunk: { provider: file.provider, fileId: file.fileId, model, moments } }),
	});
	const body = (await res.json().catch(() => ({}))) as { saved?: boolean; error?: string };
	if (!res.ok || body.saved !== true) throw new Error(body.error ?? `the moments were not saved (${res.status})`);
}

/**
 * Resume and per-chunk saves for frames of a library file (args.file): the
 * scene moments `model` saved for it, on the clip's clock, and each new chunk
 * saved under `model`. None without a file.
 */
export async function libraryMomentHooks(rawFile: unknown, model: string): Promise<ClipTimelineHooks | undefined> {
	const file = momentFileOf(rawFile);
	if (!file) return undefined;
	return {
		existing: framesFromMoments(await savedMomentRows(file, model), file.tOffsetSec),
		onMoments: (frames) => saveMomentChunk(file, model, frames),
	};
}

async function smallFrame(frame: ImageData): Promise<Uint8ClampedArray> {
	const scale = Math.min(1, SCENE_SIDE / Math.max(frame.width, frame.height));
	const width = Math.max(1, Math.round(frame.width * scale));
	const height = Math.max(1, Math.round(frame.height * scale));
	const bitmap = await createImageBitmap(frame);
	try {
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Could not create a 2D canvas context.");
		ctx.drawImage(bitmap, 0, 0, width, height);
		return ctx.getImageData(0, 0, width, height).data;
	} finally {
		bitmap.close();
	}
}

/** Cuts inside one window: ffmpeg's score over stills read `fps` (SCENE_SCAN_FPS unless given) times a second. */
export async function scanSceneChanges(
	frameAt: (t: number) => Promise<ImageData>,
	fromSec: number,
	toSec: number,
	durationSec: number,
	fps = SCENE_SCAN_FPS,
): Promise<SceneChange[]> {
	const end = durationSec > 0 ? Math.min(toSec, durationSec) : toSec;
	const step = 1 / (Number.isFinite(fps) && fps > 0 ? Math.min(fps, SCENE_SCAN_FPS) : SCENE_SCAN_FPS);
	const changes: SceneChange[] = [];
	let prev: Uint8ClampedArray | null = null;
	let prevMafd: number | null = null;
	for (let t = Math.max(0, fromSec); t <= end; t += step) {
		const cur = await smallFrame(await frameAt(t));
		if (prev) {
			const mafd = meanFrameDifference(prev, cur);
			const score = sceneScore(mafd, prevMafd);
			if (score >= SCENE_MIN_SCORE) changes.push({ t: Math.round(t * 1000) / 1000, score: Math.round(score * 1000) / 1000 });
			prevMafd = mafd;
		}
		prev = cur;
	}
	return changes;
}

/**
 * The clipTimeline job in this tab. Same args as the box's (videoUrl, times,
 * windows, keepImages, file); `given` hooks resume and persist the walk, else
 * a library file's own (libraryMomentHooks).
 */
export async function clipTimelineInTab(
	args: Record<string, unknown>,
	onProgress: McpProgress,
	signal?: AbortSignal,
	given?: ClipTimelineHooks,
): Promise<unknown> {
	const stopped = () => {
		if (signal?.aborted) throw new Error("Stopped");
	};
	const videoUrl =
		typeof args.videoUrl === "string" && args.videoUrl.trim()
			? args.videoUrl.trim()
			: typeof args.trimmed_video_url === "string"
				? args.trimmed_video_url.trim()
				: "";
	if (!videoUrl) throw new Error("videoUrl is required");
	onProgress({ phase: "download", message: "Reading the video", progress: 5 });
	const { openVideo } = await import("./browser-vision-index/client");
	const source = await openVideo(await fetchMedia(videoUrl));
	stopped();
	try {
		const durationSec = source.durationSec;
		return await withPictureModel(onProgress, "scene timeline", async (ask, model) => {
			// The model is known only now: a file's moments are read and saved under it.
			const hooks = given ?? (await libraryMomentHooks(args.file, model));
			const timeline = await buildClipTimeline<ArrayBuffer>({
				durationSec,
				times: args.times,
				everySec: args.everySec,
				windows: args.windows,
				allTimes: args.allTimes === true,
				keepImages: false,
				existing: hooks?.existing,
				onMoments: hooks?.onMoments,
				onProgress: (info) => {
					const pct = info.total > 0 ? Math.round((info.done / info.total) * 100) : 0;
					onProgress({ phase: "understand", message: info.message, progress: 70 + Math.round(pct * 0.3) });
				},
				extractFrame: async (t) => {
					stopped();
					return frameToJpeg(await source.frameAt(t), TIMELINE_LONG_SIDE);
				},
				describeFrame: (jpeg) => describeTimelineStill(ask, jpeg),
				sceneChanges: (fromSec, toSec) =>
					scanSceneChanges(
						(t) => {
							stopped();
							return source.frameAt(t);
						},
						fromSec,
						toSec,
						durationSec,
					),
			});
			return { ok: true, ...timeline, visionReady: true, where: "browser", model, build: browserBuild() };
		}, signal);
	} finally {
		source.dispose();
	}
}
