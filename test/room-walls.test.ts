/**
 * A room run from the tab on the person's Hugging Face edits the same surfaces, from the same
 * photos and with the same words, as one run on a GPU box (lib/sets/room-walls.ts against
 * workers/ai-image-video/src/set-cuboid.mjs).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { roomEditName, roomEditPrompt, roomEditRefs, roomEdits, roomPictures, roomSources, taggedRoomPhotos, withFacePhoto, ROOM_CEILING_BAND, ROOM_CEILING_BAND_SIZE } from "@/lib/sets/room-walls";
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

const boxRefs = (photos: unknown, face: string, uploaded: unknown) => {
	const r = box.refsForFace(photos, face, uploaded) as { image1?: string; image2?: string; image3?: string };
	return [r.image1, r.image2, r.image3].filter(Boolean);
};

test("the same photos are kept and the same surfaces edited, in the same order", () => {
	for (const room of ROOMS) {
		assert.deepEqual(plain(taggedRoomPhotos(room.photos)), plain(box.taggedPhotos(room.photos)), room.name);
		assert.deepEqual(roomEdits(room.photos), box.facesToEdit(room.photos, { rectify: true }), room.name);
	}
});

test("each surface is drawn from the same pictures, before and after other walls were made", () => {
	for (const room of ROOMS) {
		for (const face of FACES) {
			assert.deepEqual(roomEditRefs(room.photos, face, room.photos), boxRefs(room.photos, face, room.photos), `${room.name}: ${face}`);
			assert.deepEqual(roomEditRefs(room.photos, face), boxRefs(room.photos, face, null), `${room.name}: ${face}, no uploads`);
		}
		// Part way through: some walls already made, the uploads unchanged.
		let made: unknown = room.photos;
		let boxMade: unknown = box.taggedPhotos(room.photos);
		for (const edit of roomEdits(room.photos).slice(0, 2)) {
			made = withFacePhoto(made, edit.face, u(`made-${edit.face}`), roomEditName(edit));
			boxMade = box.upsertFacePhoto(boxMade, edit.face, u(`made-${edit.face}`), roomEditName(edit));
			assert.deepEqual(plain(made), plain(boxMade), `${room.name}: after ${edit.face}`);
		}
		for (const face of FACES) {
			assert.deepEqual(roomEditRefs(made, face, room.photos), boxRefs(made, face, room.photos), `${room.name}: ${face} part way`);
		}
	}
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
	assert.deepEqual(roomEditRefs(from, "ceiling", from), [u("new-left"), u("made-far")], "a photo shows the ceiling, a straightened wall does not");
});

test("the prompts and the ceiling strip are the box's", () => {
	for (const face of FACES) {
		assert.equal(roomEditPrompt({ face, kind: "rectify" }), box.rectifyWallPrompt(face));
		assert.equal(roomEditPrompt({ face, kind: "fill" }), box.fillWallPrompt(face));
		assert.equal(roomEditPrompt({ face, kind: "surface" }), box.fillWallPrompt(face));
	}
	assert.deepEqual({ ...ROOM_CEILING_BAND }, box.CEILING_BAND);
	assert.deepEqual({ ...ROOM_CEILING_BAND_SIZE }, box.CEILING_BAND_SIZE);
});
