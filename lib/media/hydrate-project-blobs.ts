/**
 * Fetch remote media blobs into the OpenReel project store before export.
 *
 * `loadTemplateIntoStore` intentionally skips media download (deck text/SVG
 * preview doesn't need it). Export does — without blobs, the video engine
 * paints a black canvas and silently skips footage layers
 * (`if (!mediaItem?.blob) continue` in video-engine).
 *
 * Shared by bulk-generate composite export, regenerate, and MCP render paths.
 */

import {
	resolveWindowToPart,
	type SourcePart,
} from "@/lib/bulk-generate/source-parts";
import { isEagerlyFetchableMediaUrl } from "@/lib/editor/media-url";
import { fetchMediaBlobShared } from "@/lib/media/blob-fetch";
import { measureVideoSize, withVideoSize } from "@/lib/media/measure-video-size";

export type HydrateMediaProgress = (msg: string) => void;

/**
 * Structural views of the store's project, rather than the store's own types.
 *
 * This module reaches the store through a dynamic import to stay out of the
 * editor's dependency graph, so it describes only the fields it reads and writes.
 */
interface MediaItemLike {
	id: string;
	name: string;
	type: unknown;
	blob: Blob | null;
	originalUrl?: string;
	metadata: { duration: number };
	parts?: readonly SourcePart[];
}

interface ClipLike {
	mediaId: string;
	inPoint: number;
	outPoint: number;
}

interface ProjectLike {
	timeline: { tracks: { clips: ClipLike[] }[] };
	mediaLibrary: { items: MediaItemLike[] };
}

export interface HydrateProjectMediaOptions {
	onProgress?: HydrateMediaProgress;
	/**
	 * When true (default), throw if any video/audio media item still has no
	 * blob after fetch — exporting would produce a blank / black video.
	 */
	requireVideoBlobs?: boolean;
}

/** Whether the export can draw it: it decodes a picture the same way (video-engine). */
async function drawable(picture: Blob): Promise<boolean> {
	try {
		(await createImageBitmap(picture)).close();
		return true;
	} catch {
		return false;
	}
}

function isAvMediaType(type: unknown): boolean {
	const t = String(type || "").toLowerCase();
	return t === "video" || t === "audio" || t.includes("video");
}

/** True for the logical row of an upload that was stored as overlapping parts. */
function isChunkedSource(item: { parts?: readonly unknown[] }): boolean {
	return Array.isArray(item.parts) && item.parts.length > 1;
}

/** Media library id for the derived row that holds one part's bytes. */
function partItemId(mediaId: string, index: number): string {
	return `${mediaId}__part${index + 1}`;
}

/**
 * Repoint every clip cut from a chunked source at the single part that contains
 * it, and add a media row per part actually needed.
 *
 * A source too large to store whole exists as N overlapping parts, and the media
 * row's URL is part 1's. Fetching that URL for a clip at the ninety-minute mark
 * either exhausts the tab's memory or renders the opening minutes instead — the
 * failure the 180-second overlap exists to make impossible, since it guarantees
 * any clip window falls entirely inside one part.
 *
 * Only the parts some clip needs are added, so peak memory tracks what the
 * timeline actually uses rather than the size of the source.
 *
 * @throws when a clip's window fits in no single part, which means the manifest
 * and the timeline disagree — silently rendering the wrong footage is worse.
 */
function resolveChunkedSources(
	store: {
		getState: () => { project: ProjectLike | null };
		setState: (patch: { project: ProjectLike }) => void;
	},
	onProgress?: HydrateMediaProgress,
): void {
	const project = store.getState().project;
	if (!project) return;

	const chunked = new Map<string, MediaItemLike>();
	for (const item of project.mediaLibrary.items) {
		if (isChunkedSource(item)) chunked.set(item.id, item);
	}
	if (chunked.size === 0) return;

	const neededParts = new Map<string, { item: MediaItemLike; index: number }>();
	const tracks = project.timeline.tracks.map((track) => {
		const clips = track.clips.map((clip) => {
			const source = chunked.get(clip.mediaId);
			if (!source?.parts) return clip;
			const resolved = resolveWindowToPart(
				source.parts as SourcePart[],
				clip.inPoint,
				clip.outPoint,
			);
			if (!resolved?.part.url) {
				throw new Error(
					`Cannot export: "${source.name || source.id}" is split into parts and the part covering ` +
						`${clip.inPoint.toFixed(1)}s–${clip.outPoint.toFixed(1)}s has no playable URL. ` +
						`Re-upload the source to split it again, then retry.`,
				);
			}
			const index = (source.parts as SourcePart[]).indexOf(resolved.part);
			if (resolved.clamped) {
				// The overlap is sized so no ordinary clip straddles a seam; a clamped
				// window means this one is longer than the overlap, and the footage
				// beyond the seam is not in the part being used.
				console.warn(
					`[hydrateProjectMediaBlobs] clip window ${clip.inPoint}s–${clip.outPoint}s of "${source.name}" ` +
						`crosses a part boundary and was clamped to part ${index + 1}`,
				);
			}
			const id = partItemId(source.id, index);
			neededParts.set(id, { item: source, index });
			return {
				...clip,
				mediaId: id,
				// The part is its own little file, so the clip's source offsets have to
				// be local to it rather than global to the source.
				inPoint: resolved.localStartSec,
				outPoint: resolved.localEndSec,
			};
		});
		return { ...track, clips };
	});

	if (neededParts.size === 0) return;
	onProgress?.(
		`Resolving ${neededParts.size} part${neededParts.size === 1 ? "" : "s"} of split source${chunked.size === 1 ? "" : "s"}…`,
	);

	const existing = new Set(project.mediaLibrary.items.map((i) => i.id));
	const derived: MediaItemLike[] = [];
	for (const [id, { item, index }] of neededParts) {
		if (existing.has(id)) continue;
		const part = (item.parts as SourcePart[])[index];
		derived.push({
			...item,
			id,
			name: `${item.name} (part ${index + 1})`,
			blob: null,
			originalUrl: part.url,
			parts: undefined,
			metadata: { ...item.metadata, duration: part.durationSec },
		});
	}

	store.setState({
		project: {
			...project,
			timeline: { ...project.timeline, tracks },
			mediaLibrary: {
				...project.mediaLibrary,
				items: [...project.mediaLibrary.items, ...derived],
			},
		},
	});
}

export async function hydrateProjectMediaBlobs(
	opts: HydrateProjectMediaOptions = {},
): Promise<{ fetched: number; failed: number }> {
	const { onProgress, requireVideoBlobs = true } = opts;
	const { useProjectStore } = await import(
		"@/packages/actioneditor-editor/stores/project-store"
	);

	if (!useProjectStore.getState().project) return { fetched: 0, failed: 0 };
	// Chunked sources first: their `originalUrl` addresses part 1 alone, so
	// fetching it would either OOM the tab on a multi-gigabyte source or, worse,
	// quietly render the first stretch of footage in place of the clip that was
	// actually cut. Each clip is repointed at the part holding its window.
	resolveChunkedSources(
		useProjectStore as unknown as Parameters<typeof resolveChunkedSources>[0],
		onProgress,
	);

	const project = useProjectStore.getState().project;
	if (!project) return { fetched: 0, failed: 0 };

	const toFetch = project.mediaLibrary.items.filter(
		(item) => item.originalUrl && !item.blob && !isChunkedSource(item),
	);

	let failed = 0;
	if (toFetch.length > 0) {
		onProgress?.(
			`Fetching ${toFetch.length} media file${toFetch.length === 1 ? "" : "s"}…`,
		);

		const results = await Promise.allSettled(
			toFetch.map(async (item) => {
				// Stall-guarded: a download that stops sending fails this item
				// instead of leaving the export waiting forever.
				return { id: item.id, blob: await fetchMediaBlobShared(item.originalUrl!) };
			}),
		);

		failed = results.filter((r) => r.status === "rejected").length;
		if (failed > 0) {
			const msgs = results
				.filter((r): r is PromiseRejectedResult => r.status === "rejected")
				.map((r) => r.reason?.message || "Unknown");
			console.error(
				`[hydrateProjectMediaBlobs] ${failed}/${toFetch.length} fetches failed:`,
				msgs,
			);
		}

		const after = useProjectStore.getState().project;
		const items = after.mediaLibrary.items.map((item) => {
			const hit = results.find(
				(r) => r.status === "fulfilled" && r.value.id === item.id,
			);
			return hit && hit.status === "fulfilled"
				? { ...item, blob: hit.value.blob, isPlaceholder: false }
				: item;
		}) as typeof after.mediaLibrary.items;

		useProjectStore.setState({
			project: {
				...after,
				mediaLibrary: { ...after.mediaLibrary, items },
			},
		});

		// Brief pause so decoders can latch onto new blobs before export starts.
		await new Promise((r) => setTimeout(r, 300));
	}

	if (requireVideoBlobs) {
		const finalProject = useProjectStore.getState().project;
		const missing = (finalProject?.mediaLibrary.items ?? []).filter(
			(item) =>
				isAvMediaType(item.type) &&
				item.originalUrl &&
				!item.blob &&
				// The logical row of a chunked source is never fetched — its parts are,
				// and they are what the clips now point at.
				!isChunkedSource(item),
		);
		if (missing.length > 0) {
			const names = missing.map((m) => m.name || m.id).join(", ");
			throw new Error(
				`Cannot export: ${missing.length} media file(s) failed to load (${names}). ` +
					`Source URLs may have expired — re-select the source and retry.`,
			);
		}
	}

	return { fetched: toFetch.length - failed, failed };
}

/**
 * Throws when a picture on the timeline did not arrive, or is none the export can draw: a dead link often
 * answers with a web page, and an SVG is not decoded. The export leaves such a picture out without a word.
 * For a video that nobody looks at before it is used.
 */
export async function requirePictures(): Promise<void> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { timeline, mediaLibrary } = useProjectStore.getState().project;
	const shown = new Set(timeline.tracks.flatMap((t) => (t.hidden ? [] : t.clips.map((c) => c.mediaId))));
	const lost: string[] = [];
	for (const item of mediaLibrary.items) {
		// Without an address it is a field that was left empty; with a data: one it is part of the template.
		if (item.type !== "image" || !shown.has(item.id) || !item.originalUrl || item.originalUrl.startsWith("data:")) continue;
		// A luma matte counts as a picture, and may be a video.
		if (item.blob?.type.startsWith("video/")) continue;
		if (!item.blob || !(await drawable(item.blob))) lost.push(item.name || item.id);
	}
	if (lost.length > 0) {
		throw new Error(`Cannot export: ${lost.length} picture(s) could not be loaded (${lost.join(", ")}). Check that each address opens a PNG, JPG, WebP or GIF picture.`);
	}
}

/** How long opening a template waits on one small (image/audio) download. */
export const PREVIEW_EAGER_FETCH_MS = 60_000;
/** Silence after which a small download is given up while opening. */
export const PREVIEW_EAGER_STALL_MS = 20_000;

/**
 * Which media a template open must download before it reports done, and which
 * can arrive later.
 *
 * Mirrors the editor host's first load: images and audio are small and the
 * engines need their bytes, so the open waits for them (bounded). Videos are
 * not waited on — Preview streams frames from the remote URL until a blob
 * lands — because a source can be hundreds of MB, and waiting on it is what
 * held editor_open at 20% when that download was slow or failed.
 */
export function splitPreviewHydration<
	T extends { type: unknown; originalUrl?: string; blob: Blob | null; parts?: readonly unknown[] },
>(items: readonly T[]): { eager: T[]; background: T[] } {
	const eager: T[] = [];
	const background: T[] = [];
	for (const item of items) {
		if (item.blob || isChunkedSource(item)) continue;
		const url = item.originalUrl ?? "";
		// In-memory URLs cost nothing to read; merge tokens and placeholder CDNs
		// are not media at all.
		const local = url.startsWith("blob:") || url.startsWith("data:");
		if (!local && !isEagerlyFetchableMediaUrl(url)) continue;
		if (!local && String(item.type || "").toLowerCase().includes("video")) {
			background.push(item);
		} else {
			eager.push(item);
		}
	}
	return { eager, background };
}

interface MediaItemWithSize {
	blob: Blob | null;
	originalUrl?: string;
	metadata: { width: number; height: number; sizeAssumed?: boolean };
}

/**
 * These items with the files that items of the same address have here already.
 * For a project that takes the place of an earlier state of itself: nothing is
 * fetched twice, and no picture is gone from the preview for a moment.
 */
export function withFilesHere<T extends MediaItemWithSize>(
	items: readonly T[],
	here: readonly MediaItemWithSize[],
): T[] {
	const held = new Map(here.flatMap((item) => (item.blob && item.originalUrl ? [[item.originalUrl, item] as const] : [])));
	return items.map((item) => {
		const same = item.blob || !item.originalUrl ? undefined : held.get(item.originalUrl);
		if (!same) return item;
		const { width, height, sizeAssumed } = same.metadata;
		return withVideoSize({ ...item, blob: same.blob, isPlaceholder: false }, sizeAssumed ? null : { width, height });
	});
}

type ProjectStoreLike = {
	getState: () => { project: ProjectLike | null };
	setState: (patch: { project: ProjectLike }) => void;
};

/** Makes a change that is not an edit: the project counts as saved after it when it did before (services/auto-save.ts). */
type Carry = (change: () => void) => void;

/**
 * Give a downloaded blob to the item it was fetched for, unless the store has
 * moved on: a different template loaded, the item was removed, or its source
 * changed while the download ran.
 */
function patchBlob(
	store: ProjectStoreLike,
	carry: Carry,
	id: string,
	url: string,
	blob: Blob,
	size: { width: number; height: number } | null = null,
): boolean {
	const project = store.getState().project;
	if (!project) return false;
	let hit = false;
	const items = project.mediaLibrary.items.map((item) => {
		if (item.id !== id || item.originalUrl !== url || item.blob) return item;
		hit = true;
		return withVideoSize({ ...item, blob, isPlaceholder: false }, size);
	});
	if (!hit) return false;
	carry(() =>
		store.setState({
			project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } },
		}),
	);
	return true;
}

/**
 * Fetch the videos one at a time after the open has returned, so the tab never
 * holds several large sources mid-download at once. Failures are logged:
 * Preview keeps streaming from the URL, and an export re-requests the blob
 * (joining a download still running here) and reports its own error.
 */
async function hydrateVideosInBackground(
	store: ProjectStoreLike,
	carry: Carry,
	items: readonly MediaItemLike[],
): Promise<void> {
	for (const item of items) {
		const url = item.originalUrl;
		if (!url) continue;
		try {
			const blob = await fetchMediaBlobShared(url);
			patchBlob(store, carry, item.id, url, blob, await measureVideoSize(blob));
		} catch (err) {
			console.warn(
				`[hydrateProjectMediaForPreview] Background video download failed for ${item.id} (preview streams the URL):`,
				err,
			);
		}
	}
}

/**
 * Media hydration for opening a template (editor_open, session wakes, in-place
 * template switches). Waits only for small media, each with a stall and total
 * timeout, and starts the video downloads in the background. Always settles.
 */
export async function hydrateProjectMediaForPreview(
	opts: { onProgress?: HydrateMediaProgress } = {},
): Promise<{ fetched: number; failed: number; deferred: number }> {
	const { onProgress } = opts;
	const [{ useProjectStore }, { autoSaveManager }] = await Promise.all([
		import("@/packages/actioneditor-editor/stores/project-store"),
		import("@/packages/actioneditor-editor/services/auto-save"),
	]);
	const store = useProjectStore as unknown as ProjectStoreLike;
	if (!store.getState().project) return { fetched: 0, failed: 0, deferred: 0 };
	// Pointing clips at the parts that hold them is part of the open, not an
	// edit: a template that counted as saved still does. So is a file, with the
	// size read from it.
	const carry: Carry = (change) => autoSaveManager.carryProjectSaved(change);
	carry(() => resolveChunkedSources(store, onProgress));
	const project = store.getState().project;
	if (!project) return { fetched: 0, failed: 0, deferred: 0 };

	const { eager, background } = splitPreviewHydration(project.mediaLibrary.items);

	let failed = 0;
	if (eager.length > 0) {
		onProgress?.(
			`Fetching ${eager.length} media file${eager.length === 1 ? "" : "s"}…`,
		);
		const results = await Promise.allSettled(
			eager.map(async (item) => {
				const url = item.originalUrl as string;
				const blob = await fetchMediaBlobShared(url, {
					stallMs: PREVIEW_EAGER_STALL_MS,
					totalMs: PREVIEW_EAGER_FETCH_MS,
				});
				patchBlob(store, carry, item.id, url, blob);
			}),
		);
		const rejected = results.filter(
			(r): r is PromiseRejectedResult => r.status === "rejected",
		);
		failed = rejected.length;
		if (failed > 0) {
			console.warn(
				`[hydrateProjectMediaForPreview] ${failed}/${eager.length} media downloads failed:`,
				rejected.map((r) => r.reason?.message || String(r.reason)),
			);
		}
	}
	if (background.length > 0) void hydrateVideosInBackground(store, carry, background);
	return { fetched: eager.length - failed, failed, deferred: background.length };
}
