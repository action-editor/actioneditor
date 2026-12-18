/**
 * Search across every file on This computer, in this browser: the same
 * matchers and fusing rules media_search runs for an account, over the
 * transcripts, index rows and captions kept in IndexedDB (injected here).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { MomentRow } from "../lib/source/vision/moments";
import type { LocalVisionIndex } from "../packages/actioneditor-editor/services/local-sources";
import {
	CAPTION_MIN_COVERAGE,
	findSimilarLocal,
	framesFromMoments,
	type LocalSearchDeps,
	matchMomentCaptions,
	mergeMomentRows,
	momentRowsFromFrames,
	sceneFramesFromIndex,
	searchLocalLibrary,
	wordStem,
} from "../packages/actioneditor-editor/services/local-vision";

const box = { x: 10, y: 10, width: 40, height: 40 };

/** A 512-d face vector along `axis`, leaning a little toward the next axis. */
function faceVec(axis: number, lean = 0): number[] {
	const v = new Array(512).fill(0);
	v[axis] = 1;
	v[axis + 1] = lean;
	return v;
}

function face(tSec: number, embedding: number[]) {
	return { tSec, box, embedding, frameWidth: 640, frameHeight: 360 };
}

type Rec = {
	name: string;
	vision?: LocalVisionIndex | null;
	words?: Array<{ text: string; start: number; end: number }>;
};

function library(records: Record<string, Rec>, embedQuery: LocalSearchDeps["embedQuery"] = async () => null): Partial<LocalSearchDeps> {
	return {
		listLocalSourceVision: async () => Object.entries(records).map(([id, r]) => ({ id, name: r.name, vision: r.vision ?? null })),
		readLocalSource: async (id) => {
			const r = records[id];
			return r ? { name: r.name, vision: r.vision ?? null, transcript: null, transcriptEdits: r.words ?? null } : null;
		},
		embedQuery,
	};
}

const done = (more: Partial<LocalVisionIndex>): LocalVisionIndex => ({ status: "done", updatedAt: 1, ...more });

test("one search over two files fuses what was said and what a caption saw into one moment, best file first", async () => {
	const deps = library({
		a: {
			name: "kitchen.mp4",
			words: [
				{ text: "pour", start: 9.5, end: 9.8 },
				{ text: "the", start: 9.8, end: 9.9 },
				{ text: "coffee", start: 10, end: 10.4 },
				{ text: "now", start: 10.5, end: 10.8 },
			],
			vision: done({ moments: [{ tSec: 11, kind: "scene", caption: "a man pours coffee into a cup" }] }),
		},
		b: {
			name: "desk.mp4",
			vision: done({ objects: [{ tSec: 3, label: "cup", score: 0.9, box }, { tSec: 3.5, label: "cup", score: 0.8, box }] }),
		},
		c: { name: "Coffee Cup Promo.mp4", vision: null },
		d: { name: "beach.mp4", vision: done({ objects: [{ tSec: 1, label: "surfboard", score: 0.9, box }] }) },
	});
	const out = await searchLocalLibrary("coffee cup", {}, deps);
	assert.deepEqual(
		out.results.map((r) => [r.fileId, r.matchedOn, r.momentCount]),
		[
			["a", "transcript", 1],
			["c", "name", 0],
			["b", "object", 1],
		],
	);
	assert.ok(out.results.every((r) => r.source === "local" && r.provider === "Local" && r.url === null));
	const [first, second] = out.moments;
	assert.deepEqual(
		{ ...first, score: Number(first.score.toFixed(2)) },
		{
			provider: "Local",
			fileId: "a",
			sourceId: "__local__",
			name: "kitchen.mp4",
			url: null,
			t0: 9.5,
			t1: 11,
			score: 2.25,
			matchedOn: ["transcript", "caption"],
			snippet: "pour the coffee now",
			stillUrl: null,
		},
	);
	assert.deepEqual([second.fileId, second.t0, second.t1, second.matchedOn, second.snippet], ["b", 3, 4, ["object"], "cup"]);
	assert.equal(out.visual, undefined, "no looks-like pass asked for, and words matched");
	// Only the files asked for; files only when moments are off.
	assert.deepEqual((await searchLocalLibrary("coffee cup", { fileIds: ["b"] }, deps)).results.map((r) => r.fileId), ["b"]);
	const filesOnly = await searchLocalLibrary("coffee cup", { moments: false, limit: 2 }, deps);
	assert.deepEqual(filesOnly.moments, []);
	assert.equal(filesOnly.results.length, 2);
	// Only the matchers asked for.
	assert.deepEqual((await searchLocalLibrary("coffee cup", { sources: ["object"] }, deps)).moments.map((m) => m.fileId), ["b"]);
	// A window on the file's clock.
	assert.deepEqual((await searchLocalLibrary("coffee cup", { fromSec: 5 }, deps)).moments.map((m) => m.fileId), ["a"]);
	assert.deepEqual(await searchLocalLibrary("   ", {}, deps), { results: [], moments: [] });
});

test("a caption matches by its words, stemmed, and the moment is the caption's own time", async () => {
	const deps = library({
		trip: {
			name: "trip.mp4",
			// A re-index is running: the captions kept from the last pass still search.
			vision: {
				status: "running",
				updatedAt: 1,
				moments: [
					{ tSec: 4, kind: "scene", caption: "a city street at night" },
					{ tSec: 12.5, tEndSec: 14, kind: "scene", caption: "Waves roll onto a quiet beach at sunset", stillUrl: "https://x.test/s.jpg" },
				],
			},
		},
	});
	const out = await searchLocalLibrary("sunsets on the beach", {}, deps);
	assert.equal(out.moments.length, 1);
	assert.deepEqual(
		[out.moments[0].t0, out.moments[0].t1, out.moments[0].matchedOn, out.moments[0].snippet, out.moments[0].stillUrl],
		[12.5, 14, ["caption"], "Waves roll onto a quiet beach at sunset", "https://x.test/s.jpg"],
	);
	assert.equal(CAPTION_MIN_COVERAGE, 0.5);
	const rows: MomentRow[] = [{ tSec: 2, kind: "scene", caption: "a red car parked outside", setting: "street" }];
	assert.deepEqual(matchMomentCaptions(rows, "red car").map((m) => [m.t0, m.score]), [[2, 1]]);
	assert.deepEqual(matchMomentCaptions(rows, "red truck").map((m) => m.score), [0.5], "half the words is a weaker match");
	assert.deepEqual(matchMomentCaptions(rows, "blue truck"), []);
	assert.deepEqual(matchMomentCaptions(rows, "street cars").map((m) => m.score), [1], "the setting counts, and plurals meet");
	assert.deepEqual(matchMomentCaptions([{ tSec: 1, kind: "scene", caption: "Puppies running" }], "puppy runs").map((m) => m.score), [1]);
	assert.deepEqual(
		["cups", "walking", "danced", "dance", "puppies", "boxes", "shopping", "falling", "speed", "need", "bus"].map(wordStem),
		["cup", "walk", "danc", "danc", "puppy", "box", "shop", "fall", "speed", "need", "bus"],
	);
});

test("a looks-like search runs one query vector over every file's kept stills", async () => {
	const clip = (model: string) => ({ model, dim: 3, times: [0, 1.5, 30], embeddings: new Float32Array([0.3, 0, 0, 0.29, 0, 0, 0.05, 0, 0]) });
	const deps = library(
		{
			a: { name: "sea.mp4", vision: done({ clip: clip("Xenova/clip-vit-base-patch32") }) },
			b: { name: "plain.mp4", vision: done({}) },
		},
		async () => new Float32Array([1, 0, 0]),
	);
	const out = await searchLocalLibrary("sunset", { visual: true }, deps);
	assert.deepEqual(out.visual, { status: "done", model: "Xenova/clip-vit-base-patch32", skippedFiles: 1 });
	assert.equal(out.moments.length, 1);
	assert.deepEqual([out.moments[0].fileId, out.moments[0].matchedOn, out.moments[0].t0], ["a", ["visual"], 0]);
	// No file has the vectors: said, not guessed.
	const none = await searchLocalLibrary("sunset", { visual: true }, library({ b: { name: "plain.mp4", vision: done({}) } }));
	assert.equal(none.visual?.status, "none");
	assert.deepEqual(none.moments, []);
	// Words matched nothing and visual was not asked for: the stills are tried anyway.
	const fallback = await searchLocalLibrary("sunset", {}, deps);
	assert.deepEqual(fallback.moments.map((m) => m.matchedOn), [["visual"]]);
});

test("files like this one: the same person ranks first, and the file itself is never in the list", async () => {
	const personA = faceVec(0);
	const personB = faceVec(5);
	const look = (axis: number, lean = 0) => {
		const v = new Array(8).fill(0);
		v[axis] = 1;
		v[(axis + 1) % 8] = lean;
		return v;
	};
	const deps = library({
		self: {
			name: "interview.mp4",
			vision: done({
				durationSec: 20,
				faces: [face(1, personA), face(2, personA), face(10, personB)],
				appearance: [{ tSec: 1, box, embedding: look(0) }],
				moments: [{ tSec: 2, kind: "scene", caption: "a woman laughing in a kitchen" }],
			}),
		},
		twin: { name: "b-roll.mp4", vision: done({ faces: [face(5, personA), face(6, faceVec(0, 0.05))] }) },
		// The file's second person, a little less alike.
		other: { name: "street.mp4", vision: done({ faces: [face(3, faceVec(5, 0.3))] }) },
		lookalike: {
			name: "similar.mp4",
			vision: done({
				appearance: [{ tSec: 8, box, embedding: look(0, 1.2) }],
				moments: [{ tSec: 3, kind: "scene", caption: "a kitchen counter" }],
			}),
		},
		stranger: { name: "cat.mp4", vision: done({ faces: [face(1, faceVec(9))], moments: [{ tSec: 1, kind: "scene", caption: "a cat sleeping" }] }) },
	});
	const out = await findSimilarLocal("self", {}, deps);
	const ids = out.results.map((r) => r.fileId);
	assert.equal(ids[0], "twin", "the same face first");
	assert.ok(ids.includes("other"), "the second person in the file");
	assert.ok(ids.includes("lookalike"), "a similar look");
	assert.ok(!ids.includes("self") && !ids.includes("stranger"));
	const twin = out.moments.find((m) => m.fileId === "twin");
	assert.deepEqual([twin?.matchedOn, twin?.snippet, twin?.t0], [["entity"], "same person", 5]);
	// Like the moment at 10 s: only the person on screen then.
	const atTen = await findSimilarLocal("self", { tSec: 10 }, deps);
	assert.deepEqual(atTen.results.map((r) => r.fileId), ["other"]);
	await assert.rejects(() => findSimilarLocal("gone", {}, deps), /no longer on this computer/);
	// A caption with the same words finds the shot too.
	const captions = library({
		self: { name: "a.mp4", vision: done({ durationSec: 4, moments: [{ tSec: 2, kind: "scene", caption: "a woman laughing in a kitchen" }] }) },
		near: { name: "b.mp4", vision: done({ moments: [{ tSec: 7, kind: "scene", caption: "In the kitchen, a laughing woman" }] }) },
	});
	assert.deepEqual((await findSimilarLocal("self", {}, captions)).moments.map((m) => [m.fileId, m.t0, m.matchedOn]), [["near", 7, ["caption"]]]);
});

test("scene lines prefer the picture model's captions, and fall back to the index rows", () => {
	const frames = sceneFramesFromIndex({
		durationSec: 12,
		objects: [{ tSec: 0.5, label: "dog", score: 0.9, box }],
		moments: [
			{ tSec: 4, kind: "scene", caption: "a dog runs on the grass" },
			{ tSec: 0, kind: "scene", caption: "a kitchen, morning light" },
			{ tSec: 6, kind: "ask", caption: "is there a dog?", structured: { answer: "yes" } },
			{ tSec: 8, kind: "scene" },
		],
	});
	assert.deepEqual(frames, [
		{ t: 0, description: "a kitchen, morning light" },
		{ t: 4, description: "a dog runs on the grass" },
	]);
	// No captions: the lines come from the labels, as before.
	assert.deepEqual(sceneFramesFromIndex({ durationSec: 4, objects: [{ tSec: 0.5, label: "dog", score: 0.9, box }], moments: [] }), [
		{ t: 0, description: "dog" },
	]);
});

test("timeline frames and moment rows convert both ways, one row per time", () => {
	const frames = [
		{
			t: 1.23456,
			description: "  A man pours coffee  ",
			imageUrl: "https://x.test/still.jpg",
			structured: { caption: "A man pours coffee", setting: "kitchen", action: "pouring", mood: "calm", camera: "close-up" },
		},
		{ t: 3, description: "" },
		{ t: Number.NaN, description: "lost" },
		{ t: 5, description: "first" },
		{ t: 5.0001, description: "second" },
	];
	const rows = momentRowsFromFrames(frames);
	assert.deepEqual(rows, [
		{ tSec: 1.235, kind: "scene", caption: "A man pours coffee", setting: "kitchen", action: "pouring", mood: "calm", camera: "close-up", stillUrl: "https://x.test/still.jpg" },
		{ tSec: 5, kind: "scene", caption: "second", stillUrl: null },
	]);
	assert.deepEqual(framesFromMoments(rows), [
		{
			t: 1.235,
			description: "A man pours coffee",
			imageUrl: "https://x.test/still.jpg",
			structured: { caption: "A man pours coffee", setting: "kitchen", action: "pouring", mood: "calm", camera: "close-up" },
		},
		{ t: 5, description: "second", structured: { caption: "second" } },
	]);
	assert.deepEqual(momentRowsFromFrames(framesFromMoments(rows)), rows, "the round trip keeps every field");
	assert.deepEqual(momentRowsFromFrames([{ t: 0, description: "a still" }], "caption"), [{ tSec: 0, kind: "caption", caption: "a still", stillUrl: null }]);
	const merged = mergeMomentRows(rows, [{ tSec: 5.0004, kind: "scene", caption: "redone" }, { tSec: 5, kind: "ask", caption: "q" }]);
	assert.deepEqual(merged.map((r) => [r.tSec, r.kind, r.caption]), [
		[1.235, "scene", "A man pours coffee"],
		[5, "ask", "q"],
		[5.0004, "scene", "redone"],
	]);
});
