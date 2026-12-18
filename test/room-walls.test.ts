/**
 * A room run from the tab on the person's Hugging Face edits the same surfaces, from the same
 * photos and with the same words, as one run on a GPU box (lib/sets/room-walls.ts against
 * workers/ai-image-video/src/set-cuboid.mjs).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { roomEditName, roomEditPrompt, roomEditRefs, roomEdits, taggedRoomPhotos, withFacePhoto, ROOM_CEILING_BAND, ROOM_CEILING_BAND_SIZE } from "@/lib/sets/room-walls";
import type { SetFace } from "@/lib/sets/types";

const box = await import("../workers/ai-image-video/src/set-cuboid.mjs");

const u = (name: string) => `https://media.example/${name}.jpg`;
const ROOMS: Array<{ name: string; photos: Array<{ url: string; face?: string; name?: string }> }> = [
	{ name: "no photos", photos: [] },
	{ name: "far wall only", photos: [{ url: u("far"), face: "PosZ" }] },
	{ name: "a photo with no face", photos: [{ url: u("first") }, { url: u("second") }] },
	{ name: "two walls", photos: [{ url: u("far"), face: "PosZ" }, { url: u("left"), face: "NegX" }] },
	{ name: "a wall and the floor", photos: [{ url: u("right"), face: "PosX" }, { url: u("floor"), face: "floor" }] },
	{
		name: "every surface",
		photos: ["PosZ", "NegZ", "PosX", "NegX", "floor", "ceiling"].map((face) => ({ url: u(face), face, name: face })),
	},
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

test("the prompts and the ceiling strip are the box's", () => {
	for (const face of FACES) {
		assert.equal(roomEditPrompt({ face, kind: "rectify" }), box.rectifyWallPrompt(face));
		assert.equal(roomEditPrompt({ face, kind: "fill" }), box.fillWallPrompt(face));
		assert.equal(roomEditPrompt({ face, kind: "surface" }), box.fillWallPrompt(face));
	}
	assert.deepEqual({ ...ROOM_CEILING_BAND }, box.CEILING_BAND);
	assert.deepEqual({ ...ROOM_CEILING_BAND_SIZE }, box.CEILING_BAND_SIZE);
});
