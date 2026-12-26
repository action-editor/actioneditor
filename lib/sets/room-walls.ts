/**
 * Which surfaces of a room get a picture edit before Blender builds it, and from which photos:
 * the rules of the GPU box (workers/ai-image-video/src/set-cuboid.mjs `bakeSources`, `facesToEdit`,
 * `refsForFace`, `upsertFacePhoto`), for a room run from the tab on the person's own Hugging
 * Face. test/room-walls.test.ts checks both give the
 * same answers.
 *
 * Every wall with a photo is straightened ("rectify"), every wall without one is filled from the
 * uploaded walls ("fill"), and the floor and ceiling are painted ("surface"); a room with no photo
 * at all gets no edits. Every bake draws from the person's own photos (`roomSources`), never from the
 * walls the last one made. Prompts are lib/sets/graph.ts's, the same words as the box's.
 *
 * Pure.
 */

import { fillWallPrompt, isMadePhoto, rectifyWallPrompt } from "@/lib/sets/graph";
import { SET_FACES, type SetFace } from "@/lib/sets/types";

const WALLS = ["PosZ", "NegZ", "PosX", "NegX"] as const;
type Wall = (typeof WALLS)[number];

const WALL_NEIGHBORS: Record<Wall, { left: Wall; right: Wall }> = {
	NegZ: { left: "NegX", right: "PosX" },
	PosZ: { left: "PosX", right: "NegX" },
	PosX: { left: "NegZ", right: "PosZ" },
	NegX: { left: "PosZ", right: "NegZ" },
};

export interface RoomPhoto {
	url: string;
	face: SetFace;
	name?: string;
	/** The person's own photo this picture was made from (SetPhoto.original). */
	original?: string;
	/** Used as it is, never edited again (roomSources). */
	keep?: true;
}

export type RoomEditKind = "rectify" | "fill" | "surface";

export interface RoomEdit {
	face: SetFace;
	kind: RoomEditKind;
}

/** Photos with an address and a face; the first with no face is the far wall, as on the box. */
export function taggedRoomPhotos(photos: unknown): RoomPhoto[] {
	const list = Array.isArray(photos) ? photos : [];
	const out: RoomPhoto[] = [];
	list.forEach((raw, i) => {
		const p = (raw ?? {}) as { url?: unknown; face?: unknown; name?: unknown; original?: unknown; keep?: unknown };
		if (typeof p.url !== "string" || !p.url.trim()) return;
		const face = (p.face || (i === 0 ? "PosZ" : null)) as SetFace | null;
		if (!face || !(SET_FACES as readonly string[]).includes(face)) return;
		out.push({
			url: p.url.trim(),
			face,
			...(typeof p.name === "string" ? { name: p.name } : {}),
			...(typeof p.original === "string" && p.original.trim() ? { original: p.original.trim() } : {}),
			...(p.keep === true ? { keep: true as const } : {}),
		});
	});
	return out;
}

/**
 * What a bake draws from: the person's own photos, those behind the walls made last time included. A straightened
 * wall whose photo was not kept (a bake before 2026-12-26) is used as it is: editing the edit again made it worse
 * each time. Filled walls, floor and ceiling are drawn anew, unless nothing of the person's is left to draw them from.
 */
export function roomSources(photos: unknown): RoomPhoto[] {
	const tagged = taggedRoomPhotos(photos);
	const own = tagged.filter((p) => !isMadePhoto(p));
	const ownFaces = new Set(own.map((p) => p.face));
	return tagged.flatMap((p) => {
		if (p.original) return [{ url: p.original, face: p.face }];
		if (!isMadePhoto(p)) return [p];
		if (ownFaces.has(p.face)) return [];
		return !own.length || p.name?.endsWith(" wall") ? [{ ...p, keep: true as const }] : [];
	});
}

/** The edits a room gets from its sources, in the box's order: walls to straighten, walls to fill, then floor and ceiling. */
export function roomEdits(photos: unknown): RoomEdit[] {
	const have = taggedRoomPhotos(photos);
	const haveFace = new Set(have.map((p) => p.face));
	const kept = new Set(have.filter((p) => p.keep).map((p) => p.face));
	const out: RoomEdit[] = [];
	for (const wall of WALLS) if (haveFace.has(wall)) out.push({ face: wall, kind: "rectify" });
	for (const wall of WALLS) if (!haveFace.has(wall) && have.length) out.push({ face: wall, kind: "fill" });
	if (have.length) {
		out.push({ face: "floor", kind: "surface" });
		out.push({ face: "ceiling", kind: "surface" });
	}
	return out.filter((edit) => !kept.has(edit.face));
}

/**
 * The (up to three) pictures one surface is drawn from. `uploaded` is the room's photos as the
 * person gave them: a filled wall, the floor and the ceiling are drawn from those, never from walls
 * made a moment earlier (the box's note on job 92cec89b).
 */
export function roomEditRefs(photos: unknown, face: SetFace, uploaded: unknown = null): string[] {
	const tagged = taggedRoomPhotos(photos);
	const by = Object.fromEntries(tagged.map((p) => [p.face, p])) as Partial<Record<SetFace, RoomPhoto>>;
	const given = uploaded ? taggedRoomPhotos(uploaded) : [];
	const givenBy = Object.fromEntries(given.map((p) => [p.face, p])) as Partial<Record<SetFace, RoomPhoto>>;
	const urls = (list: Array<RoomPhoto | undefined>) => list.map((p) => p?.url).filter((u): u is string => Boolean(u)).slice(0, 3);
	if (face === "floor" || face === "ceiling") {
		const from = given.length ? givenBy : by;
		// A photo as taken before a wall already straightened: only the photo shows some floor and ceiling.
		const walls = WALLS.map((w) => from[w]);
		return urls([...walls.filter((p) => !p?.keep), ...walls.filter((p) => p?.keep)]);
	}
	const nbr = WALL_NEIGHBORS[face as Wall] ?? { left: "NegX", right: "PosX" };
	if (given.length && !givenBy[face]) {
		// A wall with no photo: its uploaded neighbours first, then any other uploaded wall.
		const order = [nbr.left, nbr.right, ...WALLS].filter((w, i, all) => all.indexOf(w) === i);
		return urls(order.map((w) => givenBy[w]));
	}
	const first = by[face]?.url || by[nbr.left]?.url || by[nbr.right]?.url || tagged[0]?.url;
	if (!first) return [];
	// The box sends image1..image3 with a gap for a missing neighbour; the Space's edit packs its pictures the same way.
	return [first, by[nbr.left]?.url, by[nbr.right]?.url].filter((u): u is string => Boolean(u));
}

/** The pictures Blender builds with: those made now over those the room had. A surface whose edit failed keeps its look. */
export function roomPictures(shown: unknown, made: RoomPhoto[]): RoomPhoto[] {
	const now = new Set(made.map((p) => p.face));
	return [...taggedRoomPhotos(shown).filter((p) => !now.has(p.face)), ...made];
}

/** The room's photos with one surface's picture put in (or replaced). */
export function withFacePhoto(photos: unknown, face: SetFace, url: string, name: string): RoomPhoto[] {
	return [...taggedRoomPhotos(photos).filter((p) => p.face !== face), { url, face, name }];
}

/** The prompt for one edit: the box's words. */
export function roomEditPrompt(edit: RoomEdit): string {
	return edit.kind === "rectify" ? rectifyWallPrompt(edit.face) : fillWallPrompt(edit.face);
}

/** The name an edited surface's photo gets, as on the box. */
export function roomEditName(edit: RoomEdit): string {
	return edit.kind === "surface" ? `${edit.face} surface` : edit.kind === "rectify" ? `${edit.face} wall` : `${edit.face} fill`;
}

/**
 * The strip of an uploaded wall photo that shows the ceiling: the top 8%, the middle half of the
 * width, stretched to 1024×576 and used as it is (the box's CEILING_BAND: an edit model turned
 * that neutral strip olive and then green).
 */
export const ROOM_CEILING_BAND = { x: 0.25, y: 0, w: 0.5, h: 0.08 } as const;
export const ROOM_CEILING_BAND_SIZE = { width: 1024, height: 576 } as const;
