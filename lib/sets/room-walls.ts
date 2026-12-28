/**
 * Which surfaces of a room get a picture edit before Blender builds it, from which photo and with
 * which words, for a room run from the tab on the person's own Hugging Face: the rules of the
 * machine (workers/ai-image-video/src/set-cuboid.mjs `bakeSources`, `facesToEdit`),
 * and those it has for the same studio (`studioPhotoFor`, `studioRoomPrompt`, `isPlainSurface`; a GPU box's own
 * model is asked otherwise). test/room-walls.test.ts checks both give the same answers.
 *
 * Every wall with a photo is straightened ("rectify"), every wall without one is filled from the
 * uploaded walls ("fill"), and the floor and ceiling are painted ("surface"); a room with no photo
 * at all gets no edits. Every bake draws from the person's own photos (`roomSources`), never from the
 * walls the last one made.
 *
 * Pure.
 */

import { isMadePhoto } from "@/lib/sets/graph";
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
 * The one photo a surface is drawn from, of the photos the person gave (`roomSources`): its own; for a wall with
 * none the nearest one beside it; for the floor and the ceiling the first wall photo (before a wall already
 * straightened: only a photo shows some floor and ceiling). Given the walls beside a wall as well, the studio's edit
 * model drew one of those instead (2026-12-27).
 */
export function roomEditPhoto(uploaded: unknown, face: SetFace): string | null {
	const by = Object.fromEntries(taggedRoomPhotos(uploaded).map((p) => [p.face, p])) as Partial<Record<SetFace, RoomPhoto>>;
	const beside = WALL_NEIGHBORS[face as Wall] as { left: Wall; right: Wall } | undefined;
	const others = beside ? [beside.left, beside.right] : WALLS.filter((wall) => by[wall] && !by[wall]?.keep);
	return [face, ...others, ...WALLS].map((f) => by[f]?.url).find(Boolean) ?? null;
}

/** The pictures Blender builds with: those made now over those the room had. A surface whose edit failed keeps its look. */
export function roomPictures(shown: unknown, made: RoomPhoto[]): RoomPhoto[] {
	const now = new Set(made.map((p) => p.face));
	return [...taggedRoomPhotos(shown).filter((p) => !now.has(p.face)), ...made];
}

/** What the edit model is asked for: what the picture shows, never which wall of the room it is. */
const WORDS = {
	rectify: "Show the main wall of this photo straight on, as a flat elevation: the camera faces the wall squarely, the wall fills the whole picture from its left end to its right end and from its base to its top edge, and every horizontal and vertical line is straight. Keep the wall's own paint, windows, doors, trim and lighting, and the furniture that stands against it, each in its place.",
	fill: "A flat material sample of this room's wall, photographed straight on: the same wall paint and finish, evenly lit, one unbroken surface that fills the whole picture.",
	floor: "A flat material sample of the bare floor visible at the bottom of this photo, photographed from directly above: the same material and colour as the floor in this photo, evenly lit, one unbroken surface that fills the whole picture.",
	ceiling: "A flat material sample of this room's ceiling, photographed straight on: the same ceiling material and colour, evenly lit, one unbroken surface that fills the whole picture.",
} as const;

export function roomEditPrompt(edit: RoomEdit): string {
	if (edit.face === "floor" || edit.face === "ceiling") return WORDS[edit.face];
	return edit.kind === "rectify" ? WORDS.rectify : WORDS.fill;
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
/**
 * When the strip is one plain surface: in a picture of it this many cells wide and high, no cell is further than
 * `step` (of 255, in any colour) from the one beside or below it. Anything else in it (a beam, a lamp, a picture
 * frame, no ceiling at all) would be stretched across the whole ceiling, so the ceiling is then drawn like the floor.
 */
export const ROOM_CEILING_PLAIN = { columns: 32, rows: 18, step: 24 } as const;

/** `cells`: the RGB of each cell, row by row. */
export function isPlainSurface(cells: ArrayLike<number>, plain: { columns: number; rows: number; step: number } = ROOM_CEILING_PLAIN): boolean {
	const { columns, rows, step } = plain;
	const all = columns * rows * 3;
	if (cells.length < all) return false;
	for (let i = 0; i < all; i++) {
		const column = Math.floor(i / 3) % columns;
		if (column + 1 < columns && Math.abs(cells[i + 3] - cells[i]) > step) return false;
		if (i + columns * 3 < all && Math.abs(cells[i + columns * 3] - cells[i]) > step) return false;
	}
	return true;
}

/** The mean RGB of each cell of a picture's RGBA pixels, row by row. */
export function pictureCells(rgba: ArrayLike<number>, width: number, height: number, columns: number, rows: number): Float32Array {
	const sums = new Float32Array(columns * rows * 3);
	const counts = new Uint32Array(columns * rows);
	for (let y = 0; y < height; y++) {
		const row = Math.min(rows - 1, Math.floor((y * rows) / height));
		for (let x = 0; x < width; x++) {
			const cell = row * columns + Math.min(columns - 1, Math.floor((x * columns) / width));
			const at = (y * width + x) * 4;
			for (let c = 0; c < 3; c++) sums[cell * 3 + c] += rgba[at + c];
			counts[cell] += 1;
		}
	}
	return sums.map((sum, i) => sum / Math.max(1, counts[Math.floor(i / 3)]));
}
