import assert from "node:assert/strict";
import test from "node:test";
import { pickMusicBed, tileMusicBed } from "../packages/actioneditor-editor/editor/generate/music-bed";

type Item = Parameters<typeof pickMusicBed>[0][number];
const item = (id: string, mood: string[] = []): Item =>
	({ id, name: id, category: "music", subcategory: "lofi", duration: 30, tags: [], mood, previewUrl: "", downloadUrl: "", isBuiltin: true, license: "royalty-free" }) as unknown as Item;

test("the bed is the calmest library track that exists", () => {
	assert.equal(pickMusicBed([item("music-epic-moment", ["tense"]), item("music-chill-wave", ["calm"])])?.id, "music-chill-wave");
	assert.equal(pickMusicBed([item("music-x", ["energetic"]), item("music-y", ["calm"])])?.id, "music-y");
	assert.equal(pickMusicBed([item("music-x", ["energetic"])])?.id, "music-x");
	assert.equal(pickMusicBed([]), null);
});

test("the bed tiles the timeline and the last clip is cut to the end", () => {
	assert.deepEqual(tileMusicBed(47.8, 30), [
		{ start: 0, duration: 30 },
		{ start: 30, duration: 17.799999999999997 },
	]);
	assert.deepEqual(tileMusicBed(30, 30), [{ start: 0, duration: 30 }]);
	assert.deepEqual(tileMusicBed(0, 30), []);
});
