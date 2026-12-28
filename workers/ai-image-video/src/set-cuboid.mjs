/**
 * Blender sidecar for Sets cuboid rooms. Not a Comfy graph.
 * Salad images without /opt/blender/blender fail the capability probe.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLENDER_BIN, runBlenderPython } from "./blender-spawn.mjs";

const BLENDER = BLENDER_BIN;

const SCRIPT = existsSync("/app/scripts/set-cuboid.py")
	? "/app/scripts/set-cuboid.py"
	: join(process.cwd(), "scripts", "set-cuboid.py");

export function blenderReady() {
	return Boolean(BLENDER && existsSync(SCRIPT));
}

const SET_FACES = ["PosZ", "NegZ", "PosX", "NegX", "floor", "ceiling"];
const SET_WALLS = ["PosZ", "NegZ", "PosX", "NegX"];

const FACE_FILL_LABEL = {
	PosZ: "the far wall",
	NegZ: "the near wall (camera side)",
	PosX: "the right wall",
	NegX: "the left wall",
	floor: "the floor",
	ceiling: "the ceiling",
};

const WALL_NEIGHBORS = {
	NegZ: { left: "NegX", right: "PosX" },
	PosZ: { left: "PosX", right: "NegX" },
	PosX: { left: "NegZ", right: "PosZ" },
	NegX: { left: "PosZ", right: "NegZ" },
};

export function taggedPhotos(photos) {
	const list = Array.isArray(photos) ? photos : [];
	return list
		.filter((p) => p && typeof p.url === "string" && p.url.trim())
		.map((p, i) => ({
			url: String(p.url).trim(),
			face: p.face || (i === 0 ? "PosZ" : null),
			name: typeof p.name === "string" ? p.name : undefined,
			...(typeof p.original === "string" && p.original.trim() ? { original: p.original.trim() } : {}),
			...(p.keep === true ? { keep: true } : {}),
		}))
		.filter((p) => SET_FACES.includes(p.face));
}

/** A picture a bake made with none of the person's photos behind it, by the name bakes give it. */
const madePhoto = (p) => !p.original && /^(PosZ|NegZ|PosX|NegX|floor|ceiling) (wall|fill|surface)$/.test(p.name ?? "");

/**
 * What a bake draws from: the person's own photos, those behind the walls made last time included
 * (lib/sets/room-walls.ts roomSources, the same rules). A straightened wall whose photo was not kept is used as it
 * is: editing the edit again made it worse each time. The rest is drawn anew, unless nothing is left to draw it from.
 */
export function bakeSources(photos) {
	const tagged = taggedPhotos(photos);
	const own = tagged.filter((p) => !madePhoto(p));
	const ownFaces = new Set(own.map((p) => p.face));
	return tagged.flatMap((p) => {
		if (p.original) return [{ url: p.original, face: p.face }];
		if (!madePhoto(p)) return [p];
		if (ownFaces.has(p.face)) return [];
		return !own.length || p.name.endsWith(" wall") ? [{ ...p, keep: true }] : [];
	});
}

/** The pictures Blender builds with: those made now over those the room had. */
export function bakePictures(shown, made) {
	const now = new Set(made.map((p) => p.face));
	return [...taggedPhotos(shown).filter((p) => !now.has(p.face)), ...made];
}

export function missingFaces(photos) {
	const have = new Set(taggedPhotos(photos).map((p) => p.face));
	return SET_FACES.filter((face) => !have.has(face));
}

export function fillWallPrompt(face) {
	if (face === "floor") {
		return "Orthographic top-down photograph of only this room's empty floor surface, filling the entire frame. Match the flooring material and lighting. A flat texture.";
	}
	if (face === "ceiling") {
		return "Orthographic looking-up photograph of only this room's empty ceiling surface, filling the entire frame. Match the ceiling's own paint colour and lighting. A flat texture.";
	}
	const label = FACE_FILL_LABEL[face] || face;
	return `Flat, front-on photograph of only ${label} of this room, filling the entire frame. Orthographic — no fisheye, no floor, no ceiling, no adjacent walls. Empty architectural surface only — no people, no text, no furniture.`;
}

export function rectifyWallPrompt(face) {
	if (face === "floor" || face === "ceiling") return fillWallPrompt(face);
	const nbr = WALL_NEIGHBORS[face] || { left: "NegX", right: "PosX" };
	const label = FACE_FILL_LABEL[face] || face;
	return `Rectify Picture 1 into a flat, front-on photograph of only ${label}, filling the entire frame. Orthographic — no fisheye, no floor, no ceiling, no adjacent walls. Picture 2 is the left-adjacent wall (${FACE_FILL_LABEL[nbr.left]}); the left edge of the result must continue Picture 2's right edge (same paint, trim, and lighting). Picture 3 is the right-adjacent wall (${FACE_FILL_LABEL[nbr.right]}); the right edge of the result must continue Picture 3's left edge. Keep furniture that sits against this wall. No people, no new text, no objects from another wall.`;
}

export function photoOnFace(photos, face) {
	return taggedPhotos(photos).find((p) => p.face === face) ?? null;
}

export function upsertFacePhoto(photos, face, url, name) {
	const next = taggedPhotos(photos).filter((p) => p.face !== face);
	next.push({ url, face, name });
	return next;
}

/**
 * The pictures klein draws one surface from. `uploaded` is the room's photos as the user gave them, before any
 * wall was flattened or filled. A filled wall, the floor and the ceiling are drawn from those: drawn from the
 * walls made a moment earlier, three flat fills out of four, the floor of job 92cec89b came out as stained
 * plaster and its ceiling as a wall with lights, where the same prompt on the uploaded photo gave the oak boards.
 *
 * @param {unknown} photos
 * @param {string} face
 * @param {unknown} [uploaded]
 */
export function refsForFace(photos, face, uploaded = null) {
	const tagged = taggedPhotos(photos);
	const by = Object.fromEntries(tagged.map((p) => [p.face, p]));
	const given = uploaded ? taggedPhotos(uploaded).filter((p) => p.url) : [];
	const givenBy = Object.fromEntries(given.map((p) => [p.face, p]));
	if (face === "floor" || face === "ceiling") {
		const from = given.length ? givenBy : by;
		// A photo as taken before a wall already straightened: only the photo shows some floor and ceiling.
		const all = SET_WALLS.map((w) => from[w]).filter(Boolean);
		const walls = [...all.filter((p) => !p.keep), ...all.filter((p) => p.keep)];
		return { image1: walls[0]?.url, image2: walls[1]?.url, image3: walls[2]?.url };
	}
	const nbr = WALL_NEIGHBORS[face] || { left: "NegX", right: "PosX" };
	if (given.length && !givenBy[face]) {
		// A wall with no photo: its uploaded neighbours first, then any other uploaded wall.
		const order = [nbr.left, nbr.right, ...SET_WALLS].filter((w, i, all) => all.indexOf(w) === i);
		const walls = order.map((w) => givenBy[w]).filter(Boolean);
		return { image1: walls[0]?.url, image2: walls[1]?.url, image3: walls[2]?.url };
	}
	const self = by[face];
	const left = by[nbr.left];
	const right = by[nbr.right];
	return {
		image1: self?.url || left?.url || right?.url || tagged[0]?.url,
		image2: left?.url,
		image3: right?.url,
	};
}

/**
 * The one photo a surface is drawn from on the person's own Hugging Face studio: its own; for a wall with none the
 * nearest one beside it; for the floor and the ceiling the first wall photo (before a wall already straightened:
 * only a photo shows some floor and ceiling). The studio's edit model, given the walls beside a wall as klein is,
 * drew one of those instead: a metal shed's wall came back as the bunk beds of the next one (2026-12-27).
 */
export function studioPhotoFor(uploaded, face) {
	const by = Object.fromEntries(taggedPhotos(uploaded).map((p) => [p.face, p]));
	const nbr = WALL_NEIGHBORS[face];
	const others = nbr ? [nbr.left, nbr.right] : SET_WALLS.filter((wall) => by[wall] && !by[wall].keep);
	return [face, ...others, ...SET_WALLS].map((f) => by[f]?.url).find(Boolean);
}

/** The words the studio's edit model is asked with: what the picture shows, never which wall of the room it is. */
const STUDIO_ROOM_WORDS = {
	rectify: "Show the main wall of this photo straight on, as a flat elevation: the camera faces the wall squarely, the wall fills the whole picture from its left end to its right end and from its base to its top edge, and every horizontal and vertical line is straight. Keep the wall's own paint, windows, doors, trim and lighting, and the furniture that stands against it, each in its place.",
	fill: "A flat material sample of this room's wall, photographed straight on: the same wall paint and finish, evenly lit, one unbroken surface that fills the whole picture.",
	floor: "A flat material sample of the bare floor visible at the bottom of this photo, photographed from directly above: the same material and colour as the floor in this photo, evenly lit, one unbroken surface that fills the whole picture.",
	ceiling: "A flat material sample of this room's ceiling, photographed straight on: the same ceiling material and colour, evenly lit, one unbroken surface that fills the whole picture.",
};

export function studioRoomPrompt(kind, face) {
	return STUDIO_ROOM_WORDS[face] ?? STUDIO_ROOM_WORDS[kind];
}

/**
 * The strip of an uploaded wall photo that shows the ceiling: the top 8%, the middle half of the width (the
 * corners hold the side walls). Stretched to a picture it is the ceiling as photographed, and is used as it is:
 * klein, drawing from the whole photo, gave the ceiling the walls' colour, and from this strip gave olive and green.
 */
export const CEILING_BAND = { x: 0.25, y: 0, w: 0.5, h: 0.08 };
/** The size the strip is stretched to. */
export const CEILING_BAND_SIZE = { width: 1024, height: 576 };
/**
 * When the strip is one plain surface: in a picture of it this many cells wide and high, no cell is further than
 * `step` (of 255, in any colour) from the one beside or below it. A photo with no ceiling in it gave the room a
 * ceiling with the corner of a picture frame and a shelf stretched across it (steps of 88 and 194, 2026-12-27).
 */
export const CEILING_PLAIN = { columns: 32, rows: 18, step: 24 };

/** `cells`: the RGB of each cell, row by row. */
export function isPlainSurface(cells, { columns, rows, step } = CEILING_PLAIN) {
	if (cells.length < columns * rows * 3) return false;
	for (let i = 0; i < columns * rows * 3; i++) {
		const column = Math.floor(i / 3) % columns;
		if (column + 1 < columns && Math.abs(cells[i + 3] - cells[i]) > step) return false;
		if (i + columns * 3 < columns * rows * 3 && Math.abs(cells[i + columns * 3] - cells[i]) > step) return false;
	}
	return true;
}

/** The ceiling as a wall photo shows it, a JPEG. Null when the photo cannot be read, or shows no plain ceiling there. */
export async function ceilingStrip(url) {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
		if (!res.ok) return null;
		const { cropImageBand, pictureCells } = await import("./ffmpeg-media.mjs");
		const strip = await cropImageBand(new Uint8Array(await res.arrayBuffer()), CEILING_BAND, CEILING_BAND_SIZE, "jpg");
		return isPlainSurface(await pictureCells(strip, CEILING_PLAIN.columns, CEILING_PLAIN.rows)) ? strip : null;
	} catch (e) {
		console.warn("[set] ceiling strip skipped", e?.message ?? e);
		return null;
	}
}

export function facesToEdit(photos, opts = {}) {
	const have = taggedPhotos(photos);
	const haveFace = new Set(have.map((p) => p.face));
	const kept = new Set(have.filter((p) => p.keep).map((p) => p.face));
	const out = [];
	if (opts.rectify) {
		for (const wall of SET_WALLS) {
			if (haveFace.has(wall)) out.push({ face: wall, kind: "rectify" });
		}
		for (const wall of SET_WALLS) {
			if (!haveFace.has(wall) && have.length) out.push({ face: wall, kind: "fill" });
		}
		if (have.length) {
			out.push({ face: "floor", kind: "surface" });
			out.push({ face: "ceiling", kind: "surface" });
		}
		return out.filter((edit) => !kept.has(edit.face));
	}
	for (const face of missingFaces(photos)) {
		out.push({
			face,
			kind: face === "floor" || face === "ceiling" ? "surface" : "fill",
		});
	}
	return out;
}

async function localizePhotos(photos, dir) {
	const out = [];
	for (const p of taggedPhotos(photos)) {
		let url = p.url;
		try {
			const res = await fetch(url, {
				headers: { "User-Agent": "OpenReelSetBake/1" },
				signal: AbortSignal.timeout(60_000),
			});
			if (res.ok) {
				const buf = Buffer.from(await res.arrayBuffer());
				const raw = join(dir, `${p.face}.img`);
				writeFileSync(raw, buf);
				url = raw;
				const webp =
					buf.length >= 12 &&
					buf[0] === 0x52 &&
					buf[8] === 0x57 &&
					buf[9] === 0x45 &&
					buf[10] === 0x42;
				if (webp) {
					const jpg = join(dir, `${p.face}.jpg`);
					try {
						const { spawnSync } = await import("node:child_process");
						const ran = spawnSync("ffmpeg", ["-y", "-i", raw, jpg], { stdio: "ignore" });
						if (ran.status === 0 && existsSync(jpg)) url = jpg;
					} catch {
						// set-cuboid.py also converts webp
					}
				}
			}
		} catch {
			// Blender urllib is the fallback
		}
		out.push({ ...p, url });
	}
	return out;
}

/**
 * What a bake's result says about the surfaces it could not make. A room of bare photos with open walls
 * passed for a finished one (2026-12-27).
 */
export function leftOut(edits, madeFaces, why) {
	const skipped = edits.map((e) => e.face).filter((face) => !madeFaces.includes(face));
	if (skipped.length === 0) return {};
	const reason = String(why ?? "").trim().replace(/[.!?]?$/, ".");
	return { skipped, note: `The room was built without new pictures for ${skipped.join(", ")}. ${reason} Build it again to make them.` };
}

export async function bakeSetCuboid(spec) {
	if (!BLENDER) throw new Error("Blender is not installed on this box");
	if (!existsSync(SCRIPT)) throw new Error("set-cuboid.py missing");
	const dir = mkdtempSync(join(tmpdir(), "set-cuboid-"));
	try {
		const specPath = join(dir, "room.json");
		const outPath = join(dir, "room.glb");
		const photos = await localizePhotos(spec?.photos, dir);
		writeFileSync(specPath, JSON.stringify({ ...spec, photos }), "utf8");
		await runBlenderPython({
			scriptPath: SCRIPT,
			scriptArgs: ["--spec", specPath, "--out", outPath],
			timeoutMs: 5 * 60_000,
			workDir: dir,
		});
		if (!existsSync(outPath)) throw new Error("Blender produced no GLB");
		return readFileSync(outPath);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
