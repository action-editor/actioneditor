/**
 * engine-clips-reopen.ts — what a reopened template needs to show its Lottie,
 * stickers and 3D.
 *
 * A Lottie, a sticker, a 3D scene and a 3D object have no ShotStack asset.
 * Their clips ride the extension blob (`lottieClips`, `stickerClips`,
 * `sceneClips`, `object3dClips`, lib/editor/ext-sync.ts) and an open puts
 * them back in their engines (lib/editor/reconstruct-template-graphics.ts). Two things
 * they need were in neither the edit nor the blob:
 *
 * - Their rows. An edit writes a track only for a ShotStack clip on it
 *   (lib/editor/sideband/track-meta.ts), so a graphics row holding only Lottie or
 *   stickers, a scene's row and an object's row were not saved, and a clip put
 *   back on a row that is not there is neither drawn (the compositor draws each
 *   row's own clips) nor listed. A save lists those rows with the order of every
 *   row (`engineTracks`); an open puts back each one the edit did not, where it was.
 * - A 3D object's model file. The object names its library item by id and no
 *   asset names that item, so an open made no item and the object had no model.
 *   A save writes the item's address on the object (`modelSrc`); the converter
 *   makes the item from it as it makes every item from a clip's src, so an open
 *   on this device puts its bytes back, names it and keeps it as it does any
 *   other file (services/local-projects.ts, local-media-names.ts,
 *   guest-library-keep.ts).
 *
 * No engine imports: the converter runs server-side too.
 */

import { isLocalTemplateId, localMediaUrl } from "./session";
import type { EngineClipExt, EngineTrackRowExt, EngineTracksExt, OpenReelExtensions } from "./extensions";
import { trackMetaFor } from "./sideband/track-meta";

type Json = Record<string, unknown>;

/** The row type each bucket's clips sit on. */
export const ENGINE_ROW_TYPE = {
	lottieClips: "graphics",
	stickerClips: "graphics",
	pluginClips: "graphics",
	sceneClips: "scene3d",
	object3dClips: "object3d",
} as const;

export type EngineBucket = keyof typeof ENGINE_ROW_TYPE;
const BUCKETS = Object.keys(ENGINE_ROW_TYPE) as EngineBucket[];

/** A new row's name when the save did not list it, as adding one names it. */
const ROW_NAME: Record<string, string> = { graphics: "Graphics", scene3d: "3D Scene", object3d: "3D Object" };

interface RowLike {
	id?: string;
	type?: string;
	name?: unknown;
	muted?: unknown;
	hidden?: unknown;
	locked?: unknown;
}

/** An address that still names the file after a reload: not this page's `blob:` or an inline `data:`. */
export function isLastingSrc(src: unknown): src is string {
	return typeof src === "string" && src.length > 0 && !src.startsWith("blob:") && !src.startsWith("data:");
}

// ── Save ─────────────────────────────────────────────────────────────────

/**
 * What a save lists: the rows these clips sit on (id, type, name and the
 * switches that are on) and the order of every row, top first. A clip whose
 * row the project in hand does not have keeps the row `previous` listed for
 * it. Undefined when no clip names a row.
 */
export function engineRowsForSave(
	tracks: readonly RowLike[] | null | undefined,
	buckets: Partial<Record<EngineBucket, readonly EngineClipExt[] | null | undefined>>,
	previous?: EngineTracksExt | null,
): EngineTracksExt | undefined {
	const used = new Set<string>();
	for (const key of BUCKETS) {
		for (const clip of buckets[key] ?? []) if (clip?.trackId) used.add(clip.trackId);
	}
	if (!used.size) return undefined;
	const list = tracks ?? [];
	const rows: EngineTrackRowExt[] = list
		.filter((t): t is RowLike & { id: string } => typeof t.id === "string" && used.has(t.id))
		.map((t) => ({ ...trackMetaFor(t), type: String(t.type ?? "") }));
	const have = new Set(rows.map((r) => r.id));
	for (const row of Array.isArray(previous?.rows) ? previous.rows : []) {
		if (row?.id && used.has(row.id) && !have.has(row.id)) {
			rows.push(row);
			have.add(row.id);
		}
	}
	if (!rows.length) return undefined;
	const order = list.length ? list.map((t) => String(t.id ?? "")) : Array.isArray(previous?.order) ? previous.order : [];
	return { order, rows };
}

/** The library item a 3D object's model file is, by id; null for a primitive or an object with its own `url`. */
export function modelMediaIdOf(source: unknown): string | null {
	if (!source || typeof source !== "object") return null;
	const s = source as Json;
	if (s.kind !== "glb" && s.kind !== "avatar") return null;
	if (typeof s.url === "string" && s.url) return null;
	return typeof s.mediaId === "string" && s.mediaId ? s.mediaId : null;
}

/**
 * Each object on a model file, with the file's address (`modelSrc`) when its
 * library item has one that lasts. An object whose item is not in the library
 * keeps the address it was opened with.
 */
export function withModelSources<T extends EngineClipExt>(
	objects: readonly T[],
	items: ReadonlyArray<{ id: string; originalUrl?: string | null }> | null | undefined,
): T[] {
	return objects.map((clip) => {
		const mediaId = modelMediaIdOf((clip as unknown as Json).source);
		if (!mediaId) return clip;
		const src = items?.find((item) => item.id === mediaId)?.originalUrl;
		if (!isLastingSrc(src) || src === clip.modelSrc) return clip;
		return { ...clip, modelSrc: src };
	});
}

// ── Open ─────────────────────────────────────────────────────────────────

/** A model file's library item, shaped as the converter's items (lib/template/converter.ts ORMediaItem). */
export interface ModelLibraryItem {
	id: string;
	name: string;
	type: "model";
	fileHandle: null;
	blob: null;
	metadata: {
		duration: number;
		width: number;
		height: number;
		frameRate: number;
		codec: string;
		sampleRate: number;
		channels: number;
		fileSize: number;
	};
	thumbnailUrl: null;
	waveformData: null;
	originalUrl: string;
}

/**
 * The library items the saved 3D objects' model files are: one per item id an
 * object names, at the address saved with it (`modelSrc`), under that id so the
 * object finds it. An object saved before the address was, in a project kept on
 * this device, names the blob its import stored the file under, which is the
 * item's id: the item is made at `local://<id>`, and the open puts the bytes
 * back if they are still here.
 */
export function modelItemsFromExtension(
	ext: Pick<OpenReelExtensions, "object3dClips"> | null | undefined,
	projectId: string | null | undefined,
): ModelLibraryItem[] {
	const out = new Map<string, ModelLibraryItem>();
	for (const clip of ext?.object3dClips ?? []) {
		const mediaId = modelMediaIdOf((clip as unknown as Json).source);
		if (!mediaId || out.has(mediaId)) continue;
		const src = isLastingSrc(clip.modelSrc)
			? clip.modelSrc
			: isLocalTemplateId(projectId)
				? localMediaUrl(mediaId)
				: null;
		if (!src) continue;
		const name = src.split("?")[0].split("/").pop() || "model";
		out.set(mediaId, {
			id: mediaId,
			name,
			type: "model",
			fileHandle: null,
			blob: null,
			metadata: {
				duration: 0,
				width: 0,
				height: 0,
				frameRate: 0,
				codec: /\.(glb|gltf|vrm)$/i.exec(name)?.[1]?.toLowerCase() ?? "glb",
				sampleRate: 0,
				channels: 0,
				fileSize: 0,
			},
			thumbnailUrl: null,
			waveformData: null,
			originalUrl: src,
		});
	}
	return [...out.values()];
}

interface RestorableProject {
	timeline: { tracks: Array<{ id: string; type?: string; [k: string]: unknown }> };
	lottieClips?: ReadonlyArray<{ trackId?: string }>;
	stickerClips?: ReadonlyArray<{ trackId?: string }>;
	pluginClips?: ReadonlyArray<{ trackId?: string }>;
	sceneClips?: ReadonlyArray<{ trackId?: string }>;
	object3dClips?: ReadonlyArray<{ trackId?: string }>;
}

/**
 * Put back the rows the restored Lottie, sticker and 3D clips sit on that the
 * edit did not keep. A row the save listed comes back with its name and
 * switches, above the first row that was below it and is here. A row an older
 * save did not list comes back named as a new one: a graphics or scene row on
 * top, an object row at the bottom, where adding one puts it. Mutates `project`;
 * returns how many rows it added.
 */
export function restoreEngineRows(
	project: RestorableProject,
	ext: Pick<OpenReelExtensions, "engineTracks"> | null | undefined,
): number {
	const tracks = project.timeline.tracks;
	const here = new Set(tracks.map((t) => t.id));
	const wanted = new Map<string, string>();
	for (const key of BUCKETS) {
		for (const clip of project[key] ?? []) {
			const id = clip?.trackId;
			if (typeof id === "string" && id && !here.has(id) && !wanted.has(id)) wanted.set(id, ENGINE_ROW_TYPE[key]);
		}
	}
	if (!wanted.size) return 0;

	const saved = ext?.engineTracks;
	const order = Array.isArray(saved?.order) ? saved.order : [];
	const savedRows = Array.isArray(saved?.rows) ? saved.rows : [];
	const rank = new Map(order.map((id, i) => [id, i]));
	const ids = [...wanted.keys()].sort((a, b) => (rank.get(a) ?? Number.POSITIVE_INFINITY) - (rank.get(b) ?? Number.POSITIVE_INFINITY));
	let top = 0;
	for (const id of ids) {
		const kind = wanted.get(id) as string;
		const meta = savedRows.find((r) => r?.id === id);
		const type = typeof meta?.type === "string" && meta.type ? meta.type : kind;
		const count = tracks.filter((t) => t.type === type).length;
		const row = {
			id,
			type,
			name: typeof meta?.name === "string" && meta.name ? meta.name : `${ROW_NAME[type] ?? "Track"} ${count + 1}`,
			clips: [],
			transitions: [],
			locked: meta?.locked === true,
			hidden: meta?.hidden === true,
			muted: meta?.muted === true,
			solo: false,
		};
		const at = rank.get(id);
		if (at !== undefined) {
			const below = order.slice(at + 1).find((other) => tracks.some((t) => t.id === other));
			const index = below === undefined ? tracks.length : tracks.findIndex((t) => t.id === below);
			tracks.splice(index, 0, row);
		} else if (type === "object3d") {
			tracks.push(row);
		} else {
			tracks.splice(top, 0, row);
			top += 1;
		}
	}
	return ids.length;
}
