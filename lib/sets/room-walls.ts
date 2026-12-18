/**
 * Which surfaces of a room get a picture edit before Blender builds it, and from which photos:
 * the rules of the GPU box (workers/ai-image-video/src/set-cuboid.mjs `facesToEdit`,
 * `refsForFace`, `upsertFacePhoto`), for a room run from the tab on the person's own Hugging
 * Face. test/room-walls.test.ts checks both give the
 * same answers.
 *
 * Every wall with a photo is straightened ("rectify"), every wall without one is filled from the
 * uploaded walls ("fill"), and the floor and ceiling are painted ("surface"); a room with no photo
 * at all gets no edits. Prompts are lib/sets/graph.ts's, the same words as the box's.
 *
 * Pure.
 */

import { fillWallPrompt, rectifyWallPrompt } from "@/lib/sets/graph";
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
		const p = (raw ?? {}) as { url?: unknown; face?: unknown; name?: unknown };
		if (typeof p.url !== "string" || !p.url.trim()) return;
		const face = (p.face || (i === 0 ? "PosZ" : null)) as SetFace | null;
		if (!face || !(SET_FACES as readonly string[]).includes(face)) return;
		out.push({ url: p.url.trim(), face, ...(typeof p.name === "string" ? { name: p.name } : {}) });
	});
	return out;
}

/** The edits a room gets, in the box's order: walls to straighten, walls to fill, then floor and ceiling. */
export function roomEdits(photos: unknown): RoomEdit[] {
	const have = taggedRoomPhotos(photos);
	const haveFace = new Set(have.map((p) => p.face));
	const out: RoomEdit[] = [];
	for (const wall of WALLS) if (haveFace.has(wall)) out.push({ face: wall, kind: "rectify" });
	for (const wall of WALLS) if (!haveFace.has(wall) && have.length) out.push({ face: wall, kind: "fill" });
	if (have.length) {
		out.push({ face: "floor", kind: "surface" });
		out.push({ face: "ceiling", kind: "surface" });
	}
	return out;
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
		return urls(WALLS.map((w) => from[w]));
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
