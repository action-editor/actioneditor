/**
 * Sentence windows and their search in this tab, with CLIP ViT-B/32 as on a
 * vision box (workers/ai-image-video/src/segment-embed.mjs; lib/mcp/index-route.ts
 * decides when a job is offered here). The windows are the box's; each
 * becomes the unit mean of four of its frames' CLIP vectors, 512-d, saved as
 * `clip_vit_b32` rows every TAB_SEGMENT_SAVE_EVERY windows through
 * /api/source-vision/persist, the way a box saves them, so a file picked up
 * again continues after the windows already saved (by /api/mcp/jobs with the
 * result when the saves are not kept: a guest's file). A search embeds the
 * words with the same model and the server ranks the stored windows.
 */

import { DeviceRefusedError, promptCloudForDevice } from "@/lib/browser-ai/device-refused";
import type { LoadProgress } from "@/lib/browser-ai/model-manager";
import { savedWindowStarts } from "@/lib/source/vision/shared/index-resume";
import {
	meanUnitVector,
	SEGMENT_CLIP_MODEL,
	SEGMENT_EMBED_FRAMES,
	segmentEmbedTimes,
	segmentWindows,
} from "@/lib/source/vision/segments";
import type { McpProgress } from "./mcp-relay-client";

/** Frames per window embedded here, as on a box. */
export const TAB_SEGMENT_FRAMES = SEGMENT_EMBED_FRAMES;

/** Windows per save, as on a box (workers/ai-image-video/src/vision-dispatch.mjs SEGMENT_SAVE_EVERY). */
export const TAB_SEGMENT_SAVE_EVERY = 12;

export const CLIP_REFUSED_DETAIL = "The looks-like index could not run on this device.";

interface SegmentFileRef {
	provider: string;
	fileId: string;
	url?: string;
	name?: string;
	contentType?: string;
}

function parseFiles(raw: unknown): SegmentFileRef[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((f) => {
		const o = (f ?? {}) as Record<string, unknown>;
		return typeof o.provider === "string" && typeof o.fileId === "string"
			? [
					{
						provider: o.provider,
						fileId: o.fileId,
						url: typeof o.url === "string" ? o.url : undefined,
						name: typeof o.name === "string" ? o.name : undefined,
						contentType: typeof o.contentType === "string" ? o.contentType : undefined,
					},
				]
			: [];
	});
}

/** The frame times a window is embedded from, and how its frames become one vector: the same rule as a box's. */
export { meanUnitVector, segmentEmbedTimes as tabWindowTimes };

async function leaseClip(priority: "background" | "interactive", onProgress?: (p: LoadProgress) => void) {
	// A page without the editor shell's boot (a guest page before it mounts, a
	// box's headless page) has no families registered, and the manager leases
	// an unregistered family without loading it.
	const [{ acquire }, { registerDefaultFamilies }] = await Promise.all([
		import("@/lib/browser-ai/model-manager"),
		import("@/lib/browser-ai/families"),
	]);
	await registerDefaultFamilies();
	// CLIP's download is asked about first; a no is said as itself, not as a device that cannot hold it.
	const { askClipDownload } = await import("./browser-clip/client");
	await askClipDownload();
	try {
		return await acquire("clip", { reason: "sentence windows", priority, onProgress });
	} catch (err) {
		// The model could not load or be held here: a plan without cloud
		// processing is told what an account or an upgrade adds.
		void promptCloudForDevice(CLIP_REFUSED_DETAIL);
		throw new DeviceRefusedError(err instanceof Error ? err.message : String(err));
	}
}

async function fetchSource(url: string): Promise<Blob> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`fetch ${res.status}`);
	return res.blob();
}

type WindowRow = { t0: number; t1: number; embedding: number[] };

/** Save some of a file's windows through the tab's persist route; true when the server kept them. */
async function saveWindowsFromTab(
	file: SegmentFileRef,
	durationSec: number,
	windows: WindowRow[],
	complete: boolean,
): Promise<boolean> {
	try {
		const res = await fetch("/api/source-vision/persist", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({
				segmentChunk: {
					provider: file.provider,
					fileId: file.fileId,
					durationSec,
					model: SEGMENT_CLIP_MODEL,
					windows,
					incremental: true,
					complete,
				},
			}),
		});
		if (!res.ok) return false;
		const body = (await res.json().catch(() => ({}))) as { saved?: boolean };
		return body.saved === true;
	} catch {
		return false;
	}
}

export interface SegmentsInTabDeps {
	/** Where an earlier run of the file stopped; the persist route's answer by default. */
	loadResume?: (file: SegmentFileRef) => Promise<{ windows?: Record<string, number[]> } | null>;
	saveWindows?: typeof saveWindowsFromTab;
}

/**
 * The `source_index_segments` job in this tab: the box's result shape, model
 * `clip_vit_b32`. Windows are saved as they are made and a file continues
 * after the ones an earlier run saved; a file whose saves the server did not
 * keep comes back with its windows in the result instead.
 */
export async function indexSegmentsInTab(
	args: Record<string, unknown>,
	onProgress: McpProgress,
	deps: SegmentsInTabDeps = {},
): Promise<unknown> {
	const files = parseFiles(args.files);
	if (!files.length) throw new Error("files is required");
	const lease = await leaseClip("background", (p) => {
		const pct = p.total && p.loaded ? Math.round((p.loaded / p.total) * 8) : 1;
		onProgress({ phase: "models", message: p.message ?? "Loading the picture model…", progress: Math.min(8, pct) });
	});
	try {
		const { isImageFile, openImage, openVideo, loadResumeFromTab } = await import("./browser-vision-index/client");
		const { embedImages } = await import("./browser-clip/client");
		const loadResume = deps.loadResume ?? ((file: SegmentFileRef) => loadResumeFromTab("source_index_segments", file));
		const saveWindows = deps.saveWindows ?? saveWindowsFromTab;
		const out: Array<Record<string, unknown>> = [];
		for (let fi = 0; fi < files.length; fi++) {
			const file = files[fi];
			const url = String(file.url ?? "").trim();
			if (!url) {
				out.push({ provider: file.provider, fileId: file.fileId, error: "url required" });
				continue;
			}
			try {
				onProgress({ phase: "download", message: "Downloading source", progress: 10 });
				const blob = await fetchSource(url);
				const source = isImageFile(file.contentType, url, blob) ? await openImage(blob) : await openVideo(blob);
				try {
					const windows = source.isImage ? [{ t0: 0, t1: 0, times: [0] }] : segmentWindows(source.durationSec);
					const saved = savedWindowStarts(await loadResume(file).catch(() => null), file);
					// Every window this run made, kept in case a save is refused.
					const rows: WindowRow[] = [];
					let pending: WindowRow[] = [];
					// Saves stop at the first one the server does not keep.
					let saving = true;
					const flush = async (complete: boolean) => {
						if (!saving || (!pending.length && !complete)) return;
						const batch = pending;
						pending = [];
						saving = await saveWindows(file, source.durationSec, batch, complete);
					};
					for (let wi = 0; wi < windows.length; wi++) {
						const w = windows[wi];
						if (!saved.has(Number(w.t0.toFixed(2)))) {
							const frames: ImageData[] = [];
							for (const t of segmentEmbedTimes(w)) frames.push(await source.frameAt(t));
							const { dim, vectors } = await embedImages(frames);
							const row = { t0: w.t0, t1: w.t1, embedding: meanUnitVector(vectors, dim, frames.length) };
							rows.push(row);
							pending.push(row);
							if (pending.length >= TAB_SEGMENT_SAVE_EVERY) await flush(false);
						}
						onProgress({
							phase: "index",
							message: `Reading window ${wi + 1} of ${windows.length}${files.length > 1 ? ` (file ${fi + 1} of ${files.length})` : ""}`,
							progress: Math.min(98, 12 + Math.round(((fi + (wi + 1) / windows.length) / files.length) * 86)),
							chunksDone: wi + 1,
							chunksTotal: windows.length,
						});
					}
					await flush(true);
					out.push({
						provider: file.provider,
						fileId: file.fileId,
						durationSec: source.durationSec,
						model: SEGMENT_CLIP_MODEL,
						// Saved as it ran: the finish leaves the rows as they are.
						...(saving ? { chunked: true, windowCount: windows.length } : { windows: rows }),
					});
				} finally {
					source.dispose();
				}
			} catch (err) {
				out.push({ provider: file.provider, fileId: file.fileId, error: err instanceof Error ? err.message : String(err) });
			}
		}
		return { ok: true, model: SEGMENT_CLIP_MODEL, where: "browser", files: out };
	} finally {
		lease.release();
	}
}

/** The `source_search_vision` job in this tab: the words as a CLIP vector; the server ranks the windows. */
export async function searchSegmentsInTab(args: Record<string, unknown>, onProgress: McpProgress): Promise<unknown> {
	const query = String(args.query ?? "").trim();
	if (!query) throw new Error("query is required");
	const lease = await leaseClip("interactive", (p) =>
		onProgress({ phase: "models", message: p.message ?? "Loading the picture model…", progress: 20 }),
	);
	try {
		const { embedText } = await import("./browser-clip/client");
		const vector = await embedText(query);
		return { ok: true, model: SEGMENT_CLIP_MODEL, where: "browser", embedding: Array.from(vector) };
	} finally {
		lease.release();
	}
}
