/**
 * A room run from the tab on the person's Hugging Face edits the same surfaces, from the same
 * photo and with the same words, as one their own machine sends to that studio (lib/sets/
 * room-walls.ts against workers/ai-image-video/src/set-cuboid.mjs). A GPU box's own model is
 * asked with the walls beside a wall as well, in words of its own.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	isPlainSurface,
	pictureCells,
	roomEditPhoto,
	roomEditPrompt,
	roomEdits,
	roomPictures,
	roomSources,
	taggedRoomPhotos,
	ROOM_CEILING_BAND,
	ROOM_CEILING_BAND_SIZE,
	ROOM_CEILING_PLAIN,
} from "@/lib/sets/room-walls";
import type { SetFace } from "@/lib/sets/types";

const box = await import("../workers/ai-image-video/src/set-cuboid.mjs");

const u = (name: string) => `https://media.example/${name}.jpg`;
const ROOMS: Array<{ name: string; photos: Array<{ url: string; face?: string; name?: string; original?: string; keep?: boolean }> }> = [
	{ name: "no photos", photos: [] },
	{ name: "far wall only", photos: [{ url: u("far"), face: "PosZ" }] },
	{ name: "a photo with no face", photos: [{ url: u("first") }, { url: u("second") }] },
	{ name: "two walls", photos: [{ url: u("far"), face: "PosZ" }, { url: u("left"), face: "NegX" }] },
	{ name: "a wall and the floor", photos: [{ url: u("right"), face: "PosX" }, { url: u("floor"), face: "floor" }] },
	{
		name: "every surface",
		photos: ["PosZ", "NegZ", "PosX", "NegX", "floor", "ceiling"].map((face) => ({ url: u(face), face, name: face })),
	},
	{
		name: "baked once, its photos kept",
		photos: [
			{ url: u("made-far"), face: "PosZ", name: "PosZ wall", original: u("far") },
			{ url: u("made-left"), face: "NegX", name: "NegX wall", original: u("left") },
			{ url: u("made-near"), face: "NegZ", name: "NegZ fill" },
			{ url: u("made-floor"), face: "floor", name: "floor surface" },
		],
	},
	{
		name: "baked before photos were kept",
		photos: [
			{ url: u("made-far"), face: "PosZ", name: "PosZ wall" },
			{ url: u("made-near"), face: "NegZ", name: "NegZ fill" },
			{ url: u("made-ceiling"), face: "ceiling", name: "ceiling surface" },
		],
	},
	{
		name: "baked before photos were kept, then a new photo of one wall",
		photos: [
			{ url: u("made-far"), face: "PosZ", name: "PosZ wall" },
			{ url: u("made-left"), face: "NegX", name: "NegX wall" },
			{ url: u("made-near"), face: "NegZ", name: "NegZ fill" },
			{ url: u("new-left"), face: "NegX", name: "IMG_2041.jpg" },
		],
	},
	{ name: "a kept wall beside a photo", photos: [{ url: u("made-far"), face: "PosZ", keep: true }, { url: u("left"), face: "NegX" }] },
];
const FACES: SetFace[] = ["PosZ", "NegZ", "PosX", "NegX", "floor", "ceiling"];

/** The box leaves `name: undefined` on a photo with none; the same photo either way. */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

test("the same photos are kept and the same surfaces edited, in the same order", () => {
	for (const room of ROOMS) {
		assert.deepEqual(plain(taggedRoomPhotos(room.photos)), plain(box.taggedPhotos(room.photos)), room.name);
		assert.deepEqual(roomEdits(room.photos), box.facesToEdit(room.photos, { rectify: true }), room.name);
	}
});

test("each surface is drawn from one photo, the same one on both", () => {
	for (const room of ROOMS) {
		const sources = roomSources(room.photos);
		for (const face of FACES) assert.equal(roomEditPhoto(sources, face), box.studioPhotoFor(box.bakeSources(room.photos), face) ?? null, `${room.name}: ${face}`);
	}
	const two = [{ url: u("bunks"), face: "PosZ" }, { url: u("shed"), face: "NegX" }];
	const from = (photos: unknown) => Object.fromEntries(FACES.map((face) => [face, roomEditPhoto(photos, face)?.split("/").pop()?.replace(".jpg", "") ?? null]));
	// Its own photo and no other: the shed's wall came back as the bunk beds beside it (2026-12-27).
	assert.deepEqual(from(two), { PosZ: "bunks", NegX: "shed", NegZ: "shed", PosX: "bunks", floor: "bunks", ceiling: "bunks" });
	// A photo of the floor or the ceiling is what that surface is drawn from.
	assert.equal(from([...two, { url: u("oak"), face: "floor" }]).floor, "oak");
	assert.deepEqual(from([]), { PosZ: null, NegX: null, NegZ: null, PosX: null, floor: null, ceiling: null });
});

test("both draw from the same sources", () => {
	for (const room of ROOMS) assert.deepEqual(plain(roomSources(room.photos)), plain(box.bakeSources(room.photos)), room.name);
	const made = [{ url: u("now"), face: "PosZ" as SetFace, name: "PosZ wall" }];
	for (const room of ROOMS) assert.deepEqual(plain(roomPictures(room.photos, made)), plain(box.bakePictures(room.photos, made)), room.name);
});

test("a bake draws from the person's own photos, and never edits a wall it made", () => {
	const sources = (name: string) => plain(roomSources(ROOMS.find((r) => r.name === name)?.photos));
	const edits = (name: string) => roomEdits(roomSources(ROOMS.find((r) => r.name === name)?.photos)).map((e) => `${e.kind} ${e.face}`);

	assert.deepEqual(sources("baked once, its photos kept"), [
		{ url: u("far"), face: "PosZ" },
		{ url: u("left"), face: "NegX" },
	]);
	assert.deepEqual(edits("baked once, its photos kept"), ["rectify PosZ", "rectify NegX", "fill NegZ", "fill PosX", "surface floor", "surface ceiling"]);

	// Nothing of the person's is left: what was made stays as it is, and only what is missing is drawn.
	assert.deepEqual(edits("baked before photos were kept"), ["fill PosX", "fill NegX", "surface floor"]);

	// The new photo takes its wall over; the old straightened wall stays, and the rest is drawn anew.
	const mixed = "baked before photos were kept, then a new photo of one wall";
	assert.deepEqual(edits(mixed), ["rectify NegX", "fill NegZ", "fill PosX", "surface floor", "surface ceiling"]);
	const from = roomSources(ROOMS.find((r) => r.name === mixed)?.photos);
	assert.equal(roomEditPhoto(from, "ceiling"), u("new-left"), "a photo shows the ceiling, a straightened wall does not");
});

test("the words are the same, and none of them names another wall or what to leave out", () => {
	for (const face of FACES) {
		for (const kind of ["rectify", "fill", "surface"] as const) {
			if (kind === "surface" && face !== "floor" && face !== "ceiling") continue;
			const words = roomEditPrompt({ face, kind });
			assert.equal(words, box.studioRoomPrompt(kind, face), `${kind} ${face}`);
			assert.doesNotMatch(words, /\b(no|not|without|only|neighbou?r|adjacent|Picture \d)\b/i, `${kind} ${face}`);
		}
	}
	assert.match(roomEditPrompt({ face: "NegX", kind: "rectify" }), /Keep the wall's own paint, windows, doors/);
	// "This room's floor" drew oak planks and table legs for a concrete one; the floor to be seen at the bottom of the photo is the right one.
	assert.match(roomEditPrompt({ face: "floor", kind: "surface" }), /the bare floor visible at the bottom of this photo/);
	assert.match(roomEditPrompt({ face: "ceiling", kind: "surface" }), /this room's ceiling/);
	// klein keeps its own: it was asked with the walls beside a wall, and drew them well.
	assert.match(box.rectifyWallPrompt("PosZ"), /Picture 2 is the left-adjacent wall/);
	assert.match(box.fillWallPrompt("floor"), /top-down/);
	assert.match(box.fillWallPrompt("ceiling"), /looking-up/);
});

/** The cells of a strip drawn from `at(x, y)`, one grey or RGB value per cell. */
const strip = (at: (x: number, y: number) => number | [number, number, number]) => {
	const { columns, rows } = ROOM_CEILING_PLAIN;
	return Array.from({ length: columns * rows }, (_, i) => at(i % columns, Math.floor(i / columns))).flatMap((v) => (Array.isArray(v) ? v : [v, v, v]));
};

test("the strip is the ceiling only when it is one plain surface, by the same rule on both", () => {
	assert.deepEqual({ ...ROOM_CEILING_BAND }, box.CEILING_BAND);
	assert.deepEqual({ ...ROOM_CEILING_BAND_SIZE }, box.CEILING_BAND_SIZE);
	assert.deepEqual({ ...ROOM_CEILING_PLAIN }, box.CEILING_PLAIN);
	const cases: Array<[string, number[], boolean]> = [
		["white, darker to one side", strip((x) => 240 - x * 4), true],
		["a soft shadow in the middle", strip((x, y) => 210 - 30 * Math.exp(-((x - 16) ** 2 + (y - 9) ** 2) / 30)), true],
		["the wall begins half way down", strip((_, y) => (y < 9 ? 235 : 190)), false],
		["a lamp", strip((x, y) => ((x - 20) ** 2 + (y - 5) ** 2 < 6 ? 255 : 180)), false],
		["a beam of the same grey in another colour", strip((x) => (x > 10 && x < 15 ? [150, 128, 90] : [128, 128, 128])), false],
		["the corner of a frame in the last cells", strip((x, y) => (x > 29 && y > 15 ? 20 : 120)), false],
		["nothing read", [], false],
	];
	for (const [name, cells, plainOne] of cases) {
		assert.equal(isPlainSurface(cells), plainOne, name);
		assert.equal(box.isPlainSurface(cells), plainOne, `${name}, on a machine`);
	}
	// A picture of 4 by 2 pixels as 2 by 1 cells.
	const rgba: number[] = [];
	for (const v of [10, 30, 100, 100, 20, 40, 200, 200]) rgba.push(v, v + 1, v + 2, 255);
	assert.deepEqual([...pictureCells(rgba, 4, 2, 2, 1)], [25, 26, 27, 150, 151, 152]);
});

test("a machine cuts the ceiling out of a photo that shows it, and leaves one that does not to the edit model", async (t) => {
	try {
		execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
	} catch {
		t.skip("no ffmpeg here");
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "room-strip-"));
	const photo = (name: string, filter: string) => {
		const file = join(dir, name);
		execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0xe8e6e0:s=800x600", "-vf", filter, "-frames:v", "1", "-q:v", "2", file]);
		return readFileSync(file);
	};
	const before = globalThis.fetch;
	try {
		// A white ceiling over a green wall, and the same room with a dark beam along the top.
		const pictures: Record<string, Buffer> = {
			"https://x.test/ceiling.jpg": photo("ceiling.jpg", "drawbox=y=120:h=480:w=800:x=0:color=0x7fa07a:t=fill"),
			"https://x.test/beam.jpg": photo("beam.jpg", "drawbox=y=20:h=18:w=800:x=0:color=0x302010:t=fill"),
		};
		globalThis.fetch = (async (url: string) => (pictures[url] ? new Response(new Uint8Array(pictures[url])) : new Response("", { status: 404 }))) as unknown as typeof fetch;
		const cut = await box.ceilingStrip("https://x.test/ceiling.jpg");
		assert.ok(cut && cut.byteLength > 1_000);
		const { pictureCells: cellsOnMachine } = await import("../workers/ai-image-video/src/ffmpeg-media.mjs");
		const cells = await cellsOnMachine(cut, 2, 1);
		assert.equal(cells.length, 6);
		for (const [i, v] of [0xe8, 0xe6, 0xe0].entries()) assert.ok(Math.abs(cells[i] - v) < 6, `the ceiling's own colour: ${[...cells]}`);
		assert.equal(await box.ceilingStrip("https://x.test/beam.jpg"), null);
		assert.equal(await box.ceilingStrip("https://x.test/gone.jpg"), null);
	} finally {
		globalThis.fetch = before;
		rmSync(dir, { recursive: true, force: true });
	}
});
