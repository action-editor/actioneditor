/**
 * source_index_moments in this tab, or in the 9B editor's Chrome on a box
 * (lib/fleet/editor-vision-fallback.ts): the small picture model's caption of
 * each file's keyframes, kept as searchable moments and saved as they come
 * (/api/source-vision/persist). The same walk as the box
 * (workers/ai-image-video/src/vision-moments.mjs): a scene scan over the whole file,
 * then one caption per keyframe (the cuts, then a floor); an image is one
 * caption at 0. Moments this model saved before are not described again.
 * Every still of the scan is a seek here, so a long file is scanned with
 * fewer stills a second (momentScanFps). A device with no room for the
 * picture model skips every file rather than failing the job.
 */

import { buildClipTimeline, keyframeTimes, sceneWindows, TIMELINE_LONG_SIDE } from "@/lib/clip/timeline";
import { MOMENT_PIECE_MS } from "@/lib/source/vision/moment-pieces";
import { framesFromMoments } from "@/lib/source/vision/moments";
import {
	describeTimelineStill,
	type LibraryFileRef,
	SCENE_SCAN_FPS,
	saveMomentChunk,
	savedMomentRows,
	scanSceneChanges,
} from "./browser-clip-timeline";
import { browserBuild, fetchMedia, frameToJpeg, type PictureAsk, tabRefusal, withPictureModel } from "./browser-understand";
import type { McpProgress } from "./mcp-relay-client";

/** Stills a whole-file scene scan reads at most, before the floor of one every two seconds. */
export const MOMENT_SCAN_STILLS = 1200;

/** Why every file was skipped on a device that cannot hold the picture model. */
export const MOMENTS_SKIPPED = "no room for the picture model";

interface MomentJobFile {
	provider: string;
	fileId: string;
	url: string;
	contentType?: string;
	name?: string;
}

/** Thrown between two captions when this job's piece is over (lib/source/vision/moment-pieces.ts). */
class PieceOver extends Error {
	constructor() {
		super("piece over");
	}
}

/**
 * This job's piece: the first caption written starts the clock (a page loads the picture model
 * during it, minutes on a slow machine, and that is not captioning time), and once the clock
 * has run MOMENT_PIECE_MS the next caption is left for the next job.
 */
export function momentPiece(budgetMs = MOMENT_PIECE_MS, now: () => number = () => Date.now()) {
	let startedAt: number | null = null;
	let captions = 0;
	return {
		/** Before a caption: throws PieceOver when the piece is used up. */
		before(): void {
			if (startedAt !== null && now() - startedAt >= budgetMs) throw new PieceOver();
		},
		/** After a caption was written. */
		wrote(): void {
			captions += 1;
			if (startedAt === null) startedAt = now();
		},
		over(): boolean {
			return startedAt !== null && now() - startedAt >= budgetMs;
		},
	};
}

export const isPieceOver = (e: unknown): boolean => e instanceof PieceOver;

export interface MomentFileResult {
	provider: string;
	fileId: string;
	count: number;
	/** Not finished in this job: the rest is queued as the next piece. */
	more?: true;
	skipped?: string;
	error?: string;
}

function parseFiles(raw: unknown): MomentJobFile[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item): MomentJobFile[] => {
		if (!item || typeof item !== "object") return [];
		const f = item as Record<string, unknown>;
		const provider = typeof f.provider === "string" ? f.provider.trim() : "";
		const fileId = typeof f.fileId === "string" ? f.fileId.trim() : "";
		if (!provider || !fileId) return [];
		return [
			{
				provider,
				fileId,
				url: typeof f.url === "string" ? f.url.trim() : "",
				contentType: typeof f.contentType === "string" ? f.contentType : undefined,
				name: typeof f.name === "string" && f.name.trim() ? f.name.trim() : undefined,
			},
		];
	});
}

/** Stills a second for a whole-file scan: SCENE_SCAN_FPS on a short file, fewer on a long one, never under one every two seconds. */
export function momentScanFps(durationSec: number): number {
	if (!(durationSec > 0)) return SCENE_SCAN_FPS;
	return Math.min(SCENE_SCAN_FPS, Math.max(0.5, MOMENT_SCAN_STILLS / durationSec));
}

/** The skip result for a device that cannot hold the picture model: every file stays as it was. */
export function skippedMoments(files: Array<{ provider: string; fileId: string }>): {
	ok: true;
	model: null;
	where: "browser";
	files: MomentFileResult[];
} {
	return {
		ok: true,
		model: null,
		where: "browser",
		files: files.map((f) => ({ provider: f.provider, fileId: f.fileId, count: 0, skipped: MOMENTS_SKIPPED })),
	};
}

/** Caption one file's keyframes, saving each chunk; the walk's timeline (frames include the ones saved before). */
async function captionFile(
	file: MomentJobFile,
	model: string,
	ask: (request: PictureAsk) => Promise<string>,
	report: (share: number, message: string) => void,
	stopped: () => void,
	piece: ReturnType<typeof momentPiece>,
) {
	const ref: LibraryFileRef = { provider: file.provider, fileId: file.fileId, tOffsetSec: 0 };
	report(0, "Reading the file");
	const blob = await fetchMedia(file.url);
	stopped();
	const [{ isImageFile, openImage, openVideo }, { scratchBytes }] = await Promise.all([
		import("./browser-vision-index/client"),
		import("@/lib/browser-ai/model-manager"),
	]);
	const releaseScratch = scratchBytes("scene captions source", blob.size);
	try {
		const image = isImageFile(file.contentType, file.url, blob);
		const source = image ? await openImage(blob) : await openVideo(blob);
		try {
			const durationSec = image ? 0 : source.durationSec;
			const existing = framesFromMoments(await savedMomentRows(ref, model));
			const fps = momentScanFps(durationSec);
			const walk = (times: number[], windows: Array<{ fromSec: number; toSec: number }>, from: number, to: number) =>
				buildClipTimeline<ArrayBuffer>({
					durationSec,
					times,
					allTimes: true,
					windows,
					keepImages: false,
					existing,
					onMoments: (frames) => saveMomentChunk(ref, model, frames),
					onProgress: (info) => report(from + (info.total > 0 ? info.done / info.total : 0) * (to - from), info.message),
					extractFrame: async (t) => {
						stopped();
						// Between two captions: the walk saves what it has and stops here.
						piece.before();
						return frameToJpeg(await source.frameAt(t), TIMELINE_LONG_SIDE);
					},
					describeFrame: async (jpeg) => {
						const answer = await describeTimelineStill(ask, jpeg);
						piece.wrote();
						return answer;
					},
					sceneChanges: (fromSec, toSec) =>
						scanSceneChanges(
							(t) => {
								stopped();
								return source.frameAt(t);
							},
							fromSec,
							toSec,
							durationSec,
							fps,
						),
				});
			if (image) return await walk([0], [], 0, 1);
			const scan = await walk([], sceneWindows(durationSec), 0, 0.2);
			return await walk(keyframeTimes({ durationSec, sceneChanges: scan.sceneChanges }), [], 0.2, 1);
		} finally {
			source.dispose();
		}
	} finally {
		releaseScratch();
	}
}

/**
 * The relay handler: { files: [{ provider, fileId, url, contentType?, name? }] }
 * → { ok, model, where: "browser", build, files: [{ provider, fileId, count, error? }] },
 * the box's shape (workers/ai-image-video/src/vision-moments.mjs). A file that fails is
 * reported and the next one runs; a cancel stops the job.
 */
export async function momentsIndexInTab(
	args: Record<string, unknown>,
	onProgress: McpProgress,
	signal?: AbortSignal,
): Promise<unknown> {
	const files = parseFiles(args.files);
	if (await tabRefusal()) return skippedMoments(files);
	const stopped = () => {
		if (signal?.aborted) throw new Error("Stopped");
	};
	return withPictureModel(
		onProgress,
		"scene captions",
		async (ask, model) => {
			const out: MomentFileResult[] = [];
			const piece = momentPiece();
			for (const [index, file] of files.entries()) {
				stopped();
				const ref = { provider: file.provider, fileId: file.fileId };
				// The piece ended in an earlier file: this one waits for the next job.
				if (piece.over()) {
					out.push({ ...ref, count: 0, more: true });
					continue;
				}
				if (!file.url) {
					out.push({ ...ref, count: 0, error: "no fetchable url" });
					continue;
				}
				const label = file.name ?? file.fileId;
				const report = (share: number, message: string) =>
					onProgress({
						phase: "understand",
						message: `${label}: ${message}`,
						progress: 70 + Math.round(((index + Math.min(1, share)) / files.length) * 30),
					});
				try {
					const timeline = await captionFile(file, model, ask, report, stopped, piece);
					out.push({
						...ref,
						count: timeline.frames.length,
						...(timeline.momentsError ? { error: `moments not saved: ${timeline.momentsError}`.slice(0, 300) } : {}),
					});
				} catch (e) {
					if (signal?.aborted) throw e;
					if (isPieceOver(e)) {
						report(1, "Saved so far; the rest is queued");
						out.push({ ...ref, count: 0, more: true });
						continue;
					}
					out.push({ ...ref, count: 0, error: String(e instanceof Error ? e.message : e).slice(0, 300) });
				}
			}
			return { ok: true, model, where: "browser", build: browserBuild(), files: out };
		},
		signal,
	);
}
