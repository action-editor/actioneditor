import { ns, TEST_STORE_ACCOUNT } from "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resetStoreBreaker, STORE_BREAKER_FAILURES, storeBreakerStatus, storeQuery } from "../lib/source/store/turbopuffer";
import { groupStills } from "../lib/source/vision/box-motion";
import type { DetailFace } from "../lib/source/vision/details-shape";
import { reframeOptions } from "../lib/source/vision/reframe-options";
import {
	buildShots,
	canFollowTalking,
	cutAt,
	speakerCuts,
	speakerFace,
	voiceAt,
} from "../lib/source/vision/speaker-shots";
import {
	assignFaces,
	collapseTurns,
	countPeople,
	faceRegions,
	groupByLikeness,
	motionIn,
	pickClips,
	soloSpans,
	peopleSeen,
	runSpeakerIndex,
	settleMatches,
	speakersForFile,
	talkScore,
} from "../workers/ai-image-video/src/speakers.mjs";
import { runVisionTool } from "../workers/ai-image-video/src/vision-dispatch.mjs";
import { memoryDb, memoryStore as sharedMemoryStore, vectorAt, withStore } from "./helpers/look-store";

import { schemaColumn, schemaColumns, schemaHasRls, schemaHasTable } from "./helpers/schema-sql";


/** The namespaces the store's requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** The helper's store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function memoryStore() {
	const store = sharedMemoryStore();
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/** A unit vector pointing mostly along one axis, so two people are far apart and one person is near itself. */
function face(axis: number, jitter = 0): number[] {
	const v = new Array(512).fill(0);
	v[axis] = 1;
	v[(axis + 1) % 512] = jitter;
	const n = Math.hypot(...v);
	return v.map((x) => x / n);
}

// --- worker helpers -------------------------------------------------------

test("turns merge short gaps and number voices by talk time", () => {
	const turns = collapseTurns([
		{ speaker: 3, start: 0, end: 2 },
		{ speaker: 3, start: 2.3, end: 4 },
		{ speaker: 1, start: 4.5, end: 20 },
		{ speaker: 3, start: 21, end: 22 },
	]);
	assert.deepEqual(turns, [
		{ voice: 1, start: 0, end: 4 },
		{ voice: 0, start: 4.5, end: 20 },
		{ voice: 1, start: 21, end: 22 },
	]);
});

test("clips come only from stretches where nobody else talks, inside the stretch and at most 8 s", () => {
	const turns = [
		{ voice: 0, start: 0, end: 30 },
		{ voice: 1, start: 10, end: 12 },
		{ voice: 0, start: 40, end: 44 },
		{ voice: 0, start: 50, end: 56 },
	];
	// The interjection at 10 to 12 s is cut out of the long turn; the rest of it still counts.
	assert.deepEqual(soloSpans(turns, 0), [
		{ start: 0, end: 10 },
		{ start: 12, end: 30 },
		{ start: 40, end: 44 },
		{ start: 50, end: 56 },
	]);
	const clips = pickClips(turns, 0);
	assert.deepEqual(clips[0], { start: 0.5, end: 5 });
	assert.deepEqual(clips[clips.length - 1], { start: 50.5, end: 55.5 });
	assert.equal(clips.length, 7);
	for (const c of clips) {
		assert.ok(c.end - c.start <= 8 && c.end - c.start >= 2, `${c.start}-${c.end}`);
		assert.ok(c.end <= 9.5 || c.start >= 12.5, "no clip covers the other voice");
	}
	// Two seconds alone is too short to read a mouth.
	assert.deepEqual(pickClips(turns, 1), []);
	assert.equal(pickClips([{ voice: 0, start: 0, end: 2000 }], 0).length, 12);
});

test("a testimonial montage gives each main voice the three clips a face needs (VIP Support, 2026-11-12)", () => {
	// The saved turns of Video_3_-_VIP_Support_FINAL.mp4: five people, 4 to 11 s each, handing over within 0.1 to 0.4 s.
	// Whole solo turns of 5 s gave voices 0..4 two, one, none, two and no clips, so none could reach three votes.
	const rows: Array<[number, number, number]> = [
		[4, 3.3, 7.0], [1, 7.0, 10.5], [0, 10.5, 15.0], [2, 14.9, 20.9], [4, 20.9, 22.2], [0, 22.2, 28.1], [3, 28.1, 36.0],
		[1, 36.0, 41.7], [2, 41.7, 52.6], [1, 52.4, 62.7], [0, 62.3, 69.2], [3, 69.2, 77.6], [0, 78.0, 86.9],
	];
	const turns = rows.map(([voice, start, end]) => ({ voice, start, end }));
	for (const voice of [0, 1, 2, 3]) {
		const clips = pickClips(turns, voice);
		assert.ok(clips.length >= 3, `voice ${voice}: ${clips.length} clips`);
		for (const c of clips) {
			assert.ok(c.end - c.start >= 2, `voice ${voice}: ${c.start}-${c.end}`);
			assert.ok(!turns.some((t) => t.voice !== voice && t.start < c.end && t.end > c.start), `voice ${voice}: ${c.start}-${c.end} overlaps another voice`);
		}
	}
	// Voice 4 talks for 3.7 s and 1.2 s: one clip, which no rule can stretch to three.
	assert.equal(pickClips(turns, 4).length, 1);
});

test("people are counted from faces seen on two stills or more", () => {
	const a = { embedding: face(0) };
	const b = { embedding: face(5) };
	const once = { embedding: face(9) };
	assert.equal(countPeople([[a, b], [{ embedding: face(0, 0.1) }], [b, once], []]), 2);
	assert.equal(countPeople([[a], []]), 0);
});

test("a voice gets the face most of its clips voted for, with at least three votes", () => {
	const votes = new Map([
		[0, [face(0), face(0, 0.1), face(0, 0.05), face(5)]],
		[1, [face(5), face(5, 0.1), face(5, 0.2)]],
		[2, [face(9), face(9)]],
	]);
	const out = assignFaces(votes);
	assert.equal(out.get(0)?.votes, 3);
	assert.equal(out.get(1)?.votes, 3);
	assert.equal(out.has(2), false, "two votes are too few");
	assert.ok((out.get(0)?.embedding[0] ?? 0) > 0.9);
});

test("two voices claiming one face: the one with more votes keeps it", () => {
	const out = assignFaces(
		new Map([
			[0, [face(0), face(0), face(0), face(0)]],
			[1, [face(0), face(0), face(0)]],
		]),
	);
	assert.equal(out.get(0)?.votes, 4);
	assert.equal(out.has(1), false);
});

test("a guest whose clips lost the vote gets the one main person nobody has (Ep. 50 Parts 1 and 4)", () => {
	const host = { embedding: face(0), stills: 20 };
	const guest = { embedding: face(5), stills: 14 };
	const passing = { embedding: face(9), stills: 2 }; // a commenter's avatar
	const voted = new Map([[0, { votes: 9, embedding: face(0) }]]);
	const seconds = new Map([[0, 953], [1, 823], [2, 31]]);
	const { matched, merged } = settleMatches(voted, seconds, [host, guest, passing], 24);
	assert.equal(merged, false);
	assert.equal(matched.get(1)?.by, "elimination");
	assert.ok((matched.get(1)?.embedding[5] ?? 0) > 0.9, "the guest's face");
	assert.equal(matched.has(2), false, "an interjection voice gets nothing");
	assert.equal(matched.get(0)?.votes, 9, "the voted match stays");
});

test("one person talking alone gets that face with no vote (the short clips)", () => {
	const { matched } = settleMatches(new Map(), new Map([[0, 162]]), [{ embedding: face(0), stills: 24 }], 24);
	assert.equal(matched.get(0)?.by, "elimination");
});

test("elimination needs exactly one open voice and one free person", () => {
	const two = [{ embedding: face(0), stills: 20 }, { embedding: face(5), stills: 20 }];
	const seconds = new Map([[0, 600], [1, 500]]);
	assert.equal(settleMatches(new Map(), seconds, two, 24).matched.size, 0, "two open voices, two people: no guess");
	const one = [{ embedding: face(0), stills: 18 }, { embedding: face(5), stills: 3 }];
	assert.equal(
		settleMatches(new Map(), new Map([[0, 135], [1, 38]]), one, 22).matched.get(0)?.by,
		"elimination",
		"an interviewee on camera talking far more than the voice off it (ATE)",
	);
	assert.equal(settleMatches(new Map(), new Map([[0, 135], [1, 100]]), one, 22).matched.size, 0, "no clear lead: no guess");
	const offScreen = new Map([[0, { votes: 6, embedding: face(0) }]]);
	assert.equal(
		settleMatches(offScreen, seconds, [{ embedding: face(0), stills: 24 }], 24).matched.size,
		1,
		"an interviewer off camera has no free person to take",
	);
	assert.equal(
		settleMatches(new Map(), new Map([[0, 162]]), [{ embedding: face(0), stills: 3 }], 24).matched.size,
		0,
		"a face on a few stills is not the one talking",
	);
});

test("one voice with nearly all the talk while two people show matches nobody (Ep. 50 Part 2)", () => {
	const two = [{ embedding: face(0), stills: 20 }, { embedding: face(5), stills: 20 }];
	const voted = new Map([[0, { votes: 9, embedding: face(0) }]]);
	const out = settleMatches(voted, new Map([[0, 1939], [1, 72]]), two, 24);
	assert.equal(out.merged, true);
	assert.equal(out.matched.size, 0, "the voted face is dropped too");
	assert.equal(settleMatches(voted, new Map([[0, 1939]]), [two[0]], 24).merged, false, "one person alone is not a merge");
	const passing = [{ embedding: face(0), stills: 17 }, { embedding: face(5), stills: 2 }];
	const alone = settleMatches(new Map(), new Map([[0, 162]]), passing, 19);
	assert.equal(alone.merged, false, "a face on two stills is not a second person (1AH)");
	assert.equal(alone.matched.get(0)?.by, "elimination");
});

test("people seen carry their mean face and how many stills show them", () => {
	const seen = peopleSeen([[{ embedding: face(0) }], [{ embedding: face(0, 0.1) }, { embedding: face(5) }], []]);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].stills, 2);
});

test("a moving mouth outscores a still one, and a moving head does not count as talking", () => {
	const w = 40;
	const h = 40;
	const box = { x: 0, y: 0, width: 40, height: 40 };
	const { mouth, upper } = faceRegions(box, 1);
	const make = (moveMouth: boolean, moveUpper: boolean) =>
		[0, 1, 2, 3].map((f) => {
			const frame = new Uint8Array(w * h);
			for (let y = 0; y < h; y++)
				for (let x = 0; x < w; x++) {
					const inMouth = y >= mouth.y0 && y < mouth.y1 && x >= mouth.x0 && x < mouth.x1;
					const inUpper = y >= upper.y0 && y < upper.y1 && x >= upper.x0 && x < upper.x1;
					frame[y * w + x] = (inMouth && moveMouth) || (inUpper && moveUpper) ? (f % 2) * 40 : 0;
				}
			return frame;
		});
	assert.ok(motionIn(make(true, false), w, h, mouth) > 30);
	const talking = talkScore(make(true, false), w, h, box, 1);
	const nodding = talkScore(make(true, true), w, h, box, 1);
	const still = talkScore(make(false, false), w, h, box, 1);
	assert.ok(talking > nodding && nodding > still, `${talking} ${nodding} ${still}`);
});

test("one file end to end with fakes: voices, turns and each voice's face", async () => {
	// Left face (person A) talks 0–30 s, right face (person B) 30–60 s.
	const left = { box: { x: 100, y: 100, width: 200, height: 200 }, embedding: face(0) };
	const right = { box: { x: 900, y: 100, width: 200, height: 200 }, embedding: face(5) };
	let speaking: "left" | "right" = "left";
	const progress: string[] = [];
	const out = await speakersForFile(
		{ provider: "supabase", fileId: "f1", url: "https://x/v.mp4" },
		((p: { message: string }) => {
			progress.push(p.message);
		}) as unknown as () => void,
		{
			local: true,
			audio: async () => new Float32Array(16000 * 60),
			frame: async (ss: number) => {
				speaking = ss < 30 ? "left" : "right";
				return { width: 1280, height: 720 };
			},
			faces: async () => [left, right],
			separate: async (_samples: Float32Array, numClusters: number) => {
				assert.equal(numClusters, 2, "the face count sets the voice count");
				return [
					{ speaker: 0, start: 0, end: 6 },
					{ speaker: 0, start: 7, end: 13 },
					{ speaker: 0, start: 14, end: 20 },
					{ speaker: 0, start: 21, end: 29 },
					{ speaker: 1, start: 30, end: 36 },
					{ speaker: 1, start: 37, end: 43 },
					{ speaker: 1, start: 44, end: 50 },
					{ speaker: 1, start: 51, end: 59 },
				];
			},
			gray: async (_clip: unknown, w: number, h: number) => {
				const scale = w / 1280;
				const talker = speaking === "left" ? left : right;
				const { mouth } = faceRegions(talker.box, scale);
				return [0, 1, 2, 3, 4].map((f) => {
					const frame = new Uint8Array(w * h);
					for (let y = mouth.y0; y < mouth.y1; y++) for (let x = mouth.x0; x < mouth.x1; x++) frame[y * w + x] = (f % 2) * 60;
					return frame;
				});
			},
		},
	);
	assert.equal(out.people, 2);
	assert.equal(out.voices.length, 2);
	type Voice = { voice: number; embedding: number[]; votes: number };
	const voices = out.voices as unknown as Voice[];
	const v0 = voices.find((v) => v.voice === 0) as Voice;
	const v1 = voices.find((v) => v.voice === 1) as Voice;
	assert.ok(v0.votes >= 3 && v1.votes >= 3);
	// Whichever voice talked first is the left face.
	const first = out.turns[0].voice;
	const firstFace = (first === 0 ? v0 : v1).embedding;
	assert.ok(firstFace[0] > 0.9, "the first talker is matched to the left face");
	assert.ok(progress.some((m) => m.startsWith("Matching voices to faces")));
});

test("a failed file is reported and the rest go on", async () => {
	const out = await runSpeakerIndex(
		{ files: [{ provider: "p", fileId: "bad", url: "" }, { provider: "p", fileId: "silent", url: "u" }] },
		() => {},
		async () => {},
		{ local: true, separate: async () => [], audio: async () => new Float32Array(10) },
	);
	assert.equal(out.ok, false);
	assert.equal(out.files.length, 2);
	assert.match(String(out.files[0].error), /no URL/);
	assert.match(String(out.files[1].error), /no sound/);
});

test("the pass reads the box's local copy, not the URL, and releases it", async () => {
	const asked: string[] = [];
	let released = 0;
	const cache = {
		acquire: async (file: { url: string }) => {
			asked.push(file.url);
			return { path: "/cache/abc.bin", size: 1, release: () => void released++ };
		},
	};
	let read = "";
	await assert.rejects(
		speakersForFile({ provider: "p", fileId: "f", url: "https://cdn/v.mp4" }, () => {}, {
			sourceCache: cache,
			separate: async () => [],
			audio: async (url: string) => {
				read = url;
				return new Float32Array(10);
			},
		}),
		/no sound/,
	);
	assert.deepEqual(asked, ["https://cdn/v.mp4"]);
	assert.equal(read, "/cache/abc.bin", "ffmpeg reads the local copy");
	assert.equal(released, 1, "the copy is released even when the file fails");
});

test("the dispatcher runs the speakers pass and sends its result as done", async () => {
	const patches: Array<{ status?: string; result?: unknown }> = [];
	const result = { ok: true, model: "m", files: [] };
	const out = await runVisionTool(
		{ jobId: "j1", tool: "source_index_speakers", args: { files: [] } },
		{
			patchJob: async (p: { status?: string; result?: unknown }) => {
				patches.push(p);
				// The app always answers a write; no reply at all is sent again (patchUntilAnswered).
				return { ok: true };
			},
			instanceId: "box",
			runSpeakerIndex: async () => result,
		},
	);
	assert.equal(out.handled, true);
	assert.deepEqual(patches.find((p) => p.status === "done")?.result, result);
});

test("each finished file is saved as it goes, then listed done; a refused or failed file rides in the done result", async () => {
	type Patch = { status?: string; result?: { partial?: boolean; doneFiles?: unknown[]; files?: unknown[] }; speakerChunk?: { fileId: string } };
	const patches: Patch[] = [];
	const entry = (fileId: string, ok = true) =>
		ok
			? { ok: true, provider: "p", fileId, people: 2, voices: [{ voice: 0 }, { voice: 1 }], turns: [{ voice: 0, start: 0, end: 4 }] }
			: { ok: false, provider: "p", fileId, error: "boom" };
	await runVisionTool(
		{
			jobId: "j1",
			tool: "source_index_speakers",
			args: {
				files: ["old", "a", "refused", "bad"].map((fileId) => ({ provider: "p", fileId })),
				resume: { files: [{ provider: "p", fileId: "old" }] },
			},
		},
		{
			patchJob: async (p: Patch) => {
				patches.push(p);
				return { ok: true, saved: p.speakerChunk ? p.speakerChunk.fileId !== "refused" : false };
			},
			instanceId: "box",
			runSpeakerIndex: async (
				args: { files: Array<{ fileId: string }> },
				_report: unknown,
				onFile: (f: unknown, e: unknown) => Promise<unknown>,
			) => {
				assert.deepEqual(args.files.map((f) => f.fileId), ["a", "refused", "bad"], "a file the last holder saved is skipped");
				const files = [];
				for (const f of args.files) files.push(await onFile(f, entry(f.fileId, f.fileId !== "bad")));
				return { ok: true, model: "m", files };
			},
		},
	);
	assert.deepEqual(patches.filter((p) => p.speakerChunk).map((p) => p.speakerChunk?.fileId), ["a", "refused"], "a failed file is not sent mid-job");
	const notes = patches.filter((p) => p.result?.partial);
	assert.deepEqual(
		notes.at(-1)?.result?.doneFiles,
		[{ provider: "p", fileId: "old" }, { provider: "p", fileId: "a" }],
		"only a saved file is listed done",
	);
	const final = patches.find((p) => p.status === "done")?.result?.files as Array<Record<string, unknown>>;
	assert.deepEqual(final.map((f) => [f.fileId, f.saved ?? f.resumed ?? false]), [["old", true], ["a", true], ["refused", false], ["bad", false]]);
	assert.equal((final[2].voices as unknown[]).length, 2, "the refused file keeps its voices for the done save");
	assert.equal(final[1].voices, 2, "a saved file keeps only its counts");
});

test("the done save skips files saved as they went, and the route saves a chunk only for the job holding the file", async () => {
	const src = readFileSync(join(process.cwd(), "lib/source/vision/speakers.ts"), "utf8");
	assert.match(src, /if \(found && alreadySaved\(found\)\) continue;/);
	const route = readFileSync(join(process.cwd(), "app/api/worker/jobs/route.ts"), "utf8");
	assert.match(route, /row\?\.tool === "source_index_speakers" &&[\s\S]{0,160}jobHoldingFile\(\[row\], body\.speakerChunk\.provider, body\.speakerChunk\.fileId\)/);
	assert.match(route, /persistSpeakerChunk\(/);
	const { persistSpeakerResult } = await import("../lib/source/vision/speakers");
	const touched: string[] = [];
	const supabase = {
		from(table: string) {
			touched.push(table);
			const chain: Record<string, unknown> = {};
			for (const m of ["select", "eq", "update", "delete", "match", "insert", "upsert", "maybeSingle"]) chain[m] = () => chain;
			chain.then = (ok: (v: unknown) => unknown) => ok({ data: null, error: null });
			return chain;
		},
		rpc: async () => ({ error: null }),
	} as never;
	await persistSpeakerResult({
		supabase,
		userId: "u",
		result: { files: [{ ok: true, provider: "p", fileId: "a", saved: true, voices: 2 }, { ok: true, provider: "p", fileId: "b", resumed: true }] },
		files: [{ provider: "p", fileId: "a" }, { provider: "p", fileId: "b" }],
	});
	assert.deepEqual(touched, [], "nothing is rewritten or marked failed");
});

test("the save puts each voice's face in the store before any row, replacing the file's voices there, and its rows hold no vector", async () => {
	const { persistSpeakerResult } = await import("../lib/source/vision/speakers");
	const { readSpeakers, SPEAKER_NAMESPACE } = await import("../lib/source/store/people");
	const file = { provider: "p", fileId: "f" };
	const match = { provider: "p", provider_file_id: "f" };
	const db = memoryDb({
		source_vision_index: [{ ...match, user_id: "u", speakers_status: "running", speakers_store_at: null }],
		// An earlier run's voice, saved before the move with its face on the row.
		source_speakers: [{ ...match, voice: 5, model: "pass", embedding: `[${face(9).join(",")}]` }],
		source_speaker_turns: [{ ...match, voice: 5, start_sec: 0, end_sec: 3 }],
	});
	const store = memoryStore();
	// How many row changes were made when the store took its first write.
	let rowChangesBeforeStore = -1;
	const watched = async (url: string, init: RequestInit) => {
		if (rowChangesBeforeStore < 0 && !url.endsWith("/query")) rowChangesBeforeStore = db.writes.length;
		return store.fetch(url, init);
	};
	const save = (voices: Array<{ voice: number; embedding: number[] | null }>) =>
		persistSpeakerResult({
			supabase: db.client as never,
			userId: "u",
			result: {
				model: "pass",
				files: [{ ok: true, ...file, model: "pass", voices: voices.map((v) => ({ ...v, seconds: 3, clips: 3, votes: 3 })), turns: [{ voice: 0, start: 0, end: 4 }] }],
			},
			files: [file],
		});
	await withStore(watched, () =>
		save([
			{ voice: 0, embedding: face(0) },
			{ voice: 1, embedding: null },
			{ voice: 2, embedding: face(7) },
		]),
	);
	assert.equal(rowChangesBeforeStore, 0, "the store is written before any row changes");
	// In the account's own namespace, never the shared name.
	assert.ok(sentTo.has(ns(SPEAKER_NAMESPACE)));
	assert.ok([...sentTo].every((n) => n.startsWith(`a${TEST_STORE_ACCOUNT}-`)), [...sentTo].join(", "));
	assert.deepEqual(db.tables.source_speakers.map((r) => r.voice), [0, 1, 2], "the earlier run's voice is replaced");
	assert.ok(db.tables.source_speakers.every((r) => !("embedding" in r)), "a row names no vector");
	assert.deepEqual(
		(await withStore(store.fetch, () => readSpeakers(file))).map((s) => [s.voice, s.model, s.embedding.indexOf(1)]),
		[
			[0, "pass", 0],
			[2, "pass", 7],
		],
		"a voice matched to no face has no record",
	);
	assert.ok(db.tables.source_vision_index[0].speakers_store_at, "marked: none of the file's voices is left to copy");
	assert.equal(db.tables.source_vision_index[0].speakers_status, "done");

	// Run again: voice 2 is not found any more, and its record goes with its row.
	await withStore(store.fetch, () => save([{ voice: 0, embedding: face(0, 0.1) }]));
	assert.deepEqual(store.records(SPEAKER_NAMESPACE).map((r) => r.speaker), [0]);
	assert.deepEqual(db.tables.source_speakers.map((r) => r.voice), [0]);

	// A store that refuses fails the save and leaves the rows as they were.
	const rows = JSON.stringify([db.tables.source_speakers, db.tables.source_speaker_turns]);
	const refuse = async () => new Response("refused", { status: 422 });
	await assert.rejects(withStore(refuse, () => save([{ voice: 3, embedding: face(3) }])), /422/);
	assert.equal(JSON.stringify([db.tables.source_speakers, db.tables.source_speaker_turns]), rows);
	assert.deepEqual(store.records(SPEAKER_NAMESPACE).map((r) => r.speaker), [0]);
});

test("a save while the breaker holds reads still labels its faces, and one the store answers no read for clears the earlier run's labels", async () => {
	const { persistSpeakerResult } = await import("../lib/source/vision/speakers");
	const { putDetections, SPEAKER_NAMESPACE } = await import("../lib/source/store/people");
	const file = { provider: "p", fileId: "f" };
	const match = { provider: "p", provider_file_id: "f" };
	const scene = () =>
		memoryDb({
			source_vision_index: [{ ...match, user_id: "u", store_at: "2026-11-16T00:00:00Z", speakers_status: "running", speakers_store_at: "2026-11-16T00:00:00Z" }],
			source_speakers: [{ ...match, voice: 5, model: "pass" }],
			source_speaker_turns: [{ ...match, voice: 5, start_sec: 0, end_sec: 3 }],
			// Labelled by the earlier run, whose voice 5 this save replaces.
			source_face_embeddings: [{ ...match, id: "r1", t_sec: 1, speaker: 5 }],
		});
	const save = (db: ReturnType<typeof memoryDb>) =>
		persistSpeakerResult({
			supabase: db.client as never,
			userId: "u",
			result: { model: "pass", files: [{ ok: true, ...file, model: "pass", voices: [{ voice: 0, embedding: face(0), seconds: 3, clips: 3, votes: 3 }], turns: [{ voice: 0, start: 0, end: 4 }] }] },
			files: [file],
		});
	const store = memoryStore();
	// The face's own vector, in the store as the index saved it: like the new run's voice 0.
	await withStore(store.fetch, () => putDetections("face", file, [{ id: "r1", tSec: 1, embedding: face(0, 0.1) }], []));
	const said: string[] = [];
	const warn = console.warn;
	try {
		// Searches failed elsewhere on this server: three in a row hold every read.
		resetStoreBreaker();
		const failing = async () => new Response("unavailable", { status: 503 });
		for (let i = 0; i < STORE_BREAKER_FAILURES; i++) {
			await assert.rejects(storeQuery("ns", [{ rank_by: ["id", "asc"], limit: 1 }], { env: { TURBOPUFFER_API_KEY: "k" }, fetch: failing }));
		}
		assert.equal(storeBreakerStatus().state, "open");
		console.warn = (...args: unknown[]) => {
			said.push(args.map(String).join(" "));
		};
		const held = scene();
		await withStore(store.fetch, () => save(held));
		// A save writes, and writes are never held: the voices and turns are the new run's.
		assert.deepEqual(store.records(SPEAKER_NAMESPACE).map((r) => r.speaker), [0]);
		assert.deepEqual(held.tables.source_speakers.map((r) => r.voice), [0]);
		assert.deepEqual(held.tables.source_speaker_turns.map((r) => r.voice), [0]);
		assert.equal(held.tables.source_vision_index[0].speakers_status, "done");
		// Nothing labels the file again until its next save, so labelling's reads are sent too.
		assert.deepEqual(held.tables.source_face_embeddings.map((r) => r.speaker), [0], "labelled with the new run's voice");
		assert.deepEqual(said.filter((s) => s.startsWith("[speakers] face labels")), []);

		// The store takes the save's writes and answers no read: voice 5 may be no one
		// now, so the face is left with no label rather than a wrong one.
		resetStoreBreaker();
		const down = scene();
		const noReads = async (url: string, init: RequestInit) => (url.endsWith("/query") ? new Response("unavailable", { status: 503 }) : store.fetch(url, init));
		await withStore(noReads, () => save(down));
		assert.deepEqual(down.tables.source_speakers.map((r) => r.voice), [0]);
		assert.equal(down.tables.source_vision_index[0].speakers_status, "done");
		assert.deepEqual(down.tables.source_face_embeddings.map((r) => r.speaker), [null]);
		assert.equal(said.filter((s) => s.startsWith("[speakers] face labels failed; the earlier labels are cleared")).length, 1, said.join("\n"));
	} finally {
		console.warn = warn;
		resetStoreBreaker();
	}
});

test("clip links find the same voice in other files through the store, never through a vector left in a row", async () => {
	const { speakerLinks } = await import("../lib/clip/links/store");
	const { putSpeakers, readSpeakers } = await import("../lib/source/store/people");
	const H = "HighLevel";
	const index = (fileId: string, marked: boolean, status = "done") => ({
		provider: H,
		provider_file_id: fileId,
		speakers_status: status,
		speakers_store_at: marked ? "2026-11-16T00:00:00Z" : null,
	});
	const turn = (fileId: string, voice: number, start: number, end: number) => ({ provider: H, provider_file_id: fileId, voice, start_sec: start, end_sec: end });
	const pgv = (v: number[]) => `[${v.join(",")}]`;
	const db = memoryDb({
		source_vision_index: [index("a", true), index("b", false), index("c", true), index("d", true), index("e", false, "running")],
		// Rows as passes saved them before the move: their vectors are never read; only the store's count.
		source_speakers: [
			{ provider: H, provider_file_id: "b", voice: 0, model: "m", embedding: pgv(vectorAt(face(0), 0.9, 3)) },
			{ provider: H, provider_file_id: "e", voice: 0, model: "m", embedding: pgv(face(0)) },
		],
		source_speaker_turns: [turn("a", 0, 0, 10), turn("a", 1, 10, 20), turn("b", 0, 0, 10), turn("c", 2, 5, 15), turn("d", 0, 0, 10), turn("e", 0, 0, 10)],
	});
	const note = (fileId: string, t0: number, t1: number, score = 0.5) => ({ provider: H, fileId, t0, t1, title: `${fileId}@${t0}`, score });
	const notes = [note("a", 0, 10), note("a", 10, 20)];
	const candidates = [note("b", 0, 10, 0.9), note("c", 5, 15, 0.8), note("d", 0, 10, 0.9), note("e", 0, 10, 0.9)];
	const store = memoryStore();
	const links = await withStore(store.fetch, async () => {
		// In the store: file a's two voices, file b's (copied there before the columns were dropped), file c's, and file d's from another pass.
		await putSpeakers({ provider: H, fileId: "a" }, [{ voice: 0, embedding: face(0) }, { voice: 1, embedding: face(1) }], { model: "m" });
		await putSpeakers({ provider: H, fileId: "b" }, [{ voice: 0, embedding: vectorAt(face(0), 0.9, 3) }], { model: "m" });
		await putSpeakers({ provider: H, fileId: "c" }, [{ voice: 2, embedding: vectorAt(face(1), 0.8, 4) }], { model: "m" });
		await putSpeakers({ provider: H, fileId: "d" }, [{ voice: 0, embedding: face(0) }], { model: "other" });
		return speakerLinks(db.client as never, { provider: H, fileId: "a" }, notes, candidates);
	});
	assert.deepEqual(
		links.map((l) => [l.kind, l.a.fileId, l.a.t0, l.b.fileId, l.b.t0, Math.round(l.strength * 100)]),
		[
			["speaker", "a", 0, "b", 0, 80],
			["speaker", "a", 10, "c", 5, 60],
		],
		"file b matched from the store; another pass's voice and file e, whose only vector is in its row, are not",
	);
	assert.deepEqual(notes.map((n) => (n as { speaker?: string }).speaker), ["Speaker 1", "Speaker 2"]);
	const marks = Object.fromEntries(db.tables.source_vision_index.map((r) => [r.provider_file_id, Boolean(r.speakers_store_at)]));
	assert.deepEqual(marks, { a: true, b: false, c: true, d: true, e: false }, "a link changes no mark");
	await withStore(store.fetch, async () => {
		assert.deepEqual(await readSpeakers({ provider: H, fileId: "e" }), [], "nothing is copied from a row");
	});
});

// --- shots and the cut ------------------------------------------------------

test("shots drop interjections, hold at least 3 s and keep the speaker through silence", () => {
	const shots = buildShots([
		{ voice: 0, start: 0, end: 10 },
		{ voice: 1, start: 10.2, end: 11 }, // "yeah"
		{ voice: 0, start: 11, end: 20 },
		{ voice: 1, start: 25, end: 26.5 }, // a short answer still cuts: 1.5 s
		{ voice: 0, start: 27, end: 40 },
		{ voice: 1, start: 40.5, end: 50 },
	]);
	// 0 answers at 27, 2 s after the cut to 1, so that cut waits until 28.
	assert.deepEqual(
		shots.map((s) => [s.voice, s.start]),
		[
			[0, 0],
			[1, 25],
			[0, 28],
			[1, 40.5],
		],
	);
	assert.equal(buildShots([{ voice: 0, start: 0, end: 10 }, { voice: 1, start: 1, end: 4 }]).length, 1, "too little left after the wait");
	assert.equal(voiceAt(shots, 22), 0, "silence keeps the last speaker");
	assert.equal(voiceAt(shots, -1), null);
});

test("speakerFace takes the voice's own largest face and refuses a thumbnail", () => {
	const faces = [
		{ box: { x: 0, y: 0, width: 300, height: 300 }, speaker: 0 },
		{ box: { x: 1000, y: 0, width: 50, height: 50 }, speaker: 1 },
		{ box: { x: 500, y: 0, width: 200, height: 200 }, speaker: null },
	];
	assert.equal(speakerFace(faces, 0, 1920)?.x, 0);
	assert.equal(speakerFace(faces, 1, 1920), null, "50 px of 1920 is a thumbnail");
	assert.equal(speakerFace(faces, 2, 1920), null);
	assert.equal(speakerFace(faces, null, 1920), null);
	assert.equal(canFollowTalking([{ voice: 0, start: 0, end: 1 }], faces), true);
	assert.equal(canFollowTalking([], faces), false);
	assert.equal(canFollowTalking([{ voice: 0, start: 0, end: 1 }], [{ speaker: null }]), false);
});

const row = (t: number, x: number, width: number, speaker: number | null): DetailFace => ({
	tSec: t,
	box: { x, y: 100, width, height: width },
	speaker,
});

test("the cut opens each shot on the talker, holds still, and shows the whole picture for a thumbnail", () => {
	const shots = buildShots([
		{ voice: 0, start: 0, end: 20 },
		{ voice: 1, start: 20, end: 60 },
	]);
	const rows: DetailFace[] = [];
	for (let t = 0; t < 60; t += 4) {
		// The face drifts a little: no new cut for that.
		rows.push(row(t, 100 + t, 300, 0), row(t, 1200, 300, 1));
	}
	// From 40 s a screen share: voice 1 is a corner tile.
	const stills = groupStills(rows.map((r) => (r.tSec >= 40 && r.speaker === 1 ? { ...r, box: { x: 1800, y: 0, width: 60, height: 60 } } : r)));
	const cuts = speakerCuts(shots, stills, 1920);
	assert.deepEqual(
		cuts.map((c) => [c.start, c.voice, c.box ? c.box.x : null]),
		[
			[0, 0, 100],
			[20, 1, 1200],
			[40, 1, null],
		],
	);
	assert.equal(cutAt(cuts, 10)?.box?.x, 100, "held where the shot opened");
	assert.equal(cutAt(cuts, 50)?.box, null);
	assert.equal(cutAt(cuts, 50)?.whole, true, "a corner tile shows the whole picture");
	assert.equal(cutAt(cuts, 10)?.whole, undefined);
	assert.equal(cutAt(cuts, -1), null);
	// A voice with no face at all is not a thumbnail: the window goes to the automatic subject.
	const gone = speakerCuts(shots, groupStills(rows.filter((r) => !(r.tSec >= 40 && r.speaker === 1))), 1920);
	assert.equal(cutAt(gone, 50)?.box, null);
	assert.equal(cutAt(gone, 50)?.whole, undefined);
});

test("one still without the face is a miss, not a cut", () => {
	const shots = [{ voice: 0, start: 0, end: 40 }];
	const rows: DetailFace[] = [];
	for (let t = 0; t < 40; t += 4) if (t !== 16) rows.push(row(t, 100, 300, 0));
	rows.push(row(16, 900, 300, null));
	const cuts = speakerCuts(shots, groupStills(rows), 1920);
	assert.equal(cuts.length, 1);
});

test("Follow whoever is talking comes first, and its window is the cut's face or the automatic one", () => {
	const base = {
		frame: { width: 1920, height: 1080 },
		target: { width: 1080, height: 1920 },
		t: 10,
		faces: [row(10, 100, 300, 0)],
		objects: [],
		text: [],
		nearFaces: [],
		nearObjects: [],
	};
	const onFace = reframeOptions({ ...base, talking: { face: { x: 100, y: 100, width: 300, height: 300 } } }).options[0];
	assert.equal(onFace.choice.mode, "speaker");
	assert.equal(onFace.choice.label, "Follow whoever is talking");
	assert.ok(onFace.crop.width < 1920);
	// A voice with no face on screen: the window keeps its shape and sits in the middle, or on the automatic subject.
	const none = reframeOptions({ ...base, talking: { face: null } }).options[0];
	assert.equal(none.choice.mode, "speaker");
	assert.ok(none.crop.width < 1920);
	assert.ok(Math.abs(none.crop.x + none.crop.width / 2 - 960) < 2);
	const onAuto = reframeOptions({ ...base, talking: { face: null }, auto: { box: { x: 1500, y: 100, width: 300, height: 300 }, face: true } }).options.find((o) => o.choice.mode === "speaker");
	assert.ok(onAuto && onAuto.crop.x > 960);
	// A thumbnail speaker beside a shared screen: the whole picture, whatever the automatic subject is.
	const tile = reframeOptions({ ...base, talking: { face: null, whole: true }, auto: { box: { x: 1800, y: 0, width: 60, height: 60 }, face: true } }).options.find((o) => o.choice.mode === "speaker");
	assert.deepEqual(tile?.crop, { x: 0, y: 0, width: 1920, height: 1080 });
	assert.equal(tile?.textCut, 0);
	assert.notEqual(reframeOptions(base).options[0].choice.mode, "speaker");
});

// --- wiring -------------------------------------------------------------------

test("an index that finishes after the voices were saved labels its faces again", () => {
	const persist = readFileSync(join(process.cwd(), "lib/source/vision/persist.ts"), "utf8");
	// Both ways an index finishes (in one result, or chunk by chunk) label the faces saved since.
	assert.equal(persist.split("await labelSavedFaces(").length - 1, 2);
	// Its reads are sent while the breaker holds reads; a store that does not answer leaves the
	// labels there (the voices did not change), where a save of the voices clears them.
	const labelSaved = persist.slice(persist.indexOf("async function labelSavedFaces("), persist.indexOf("const FILE_ID_CHUNK"));
	assert.match(labelSaved, /await labelFaceSpeakers\(supabase, file, SPEAKER_FACE_MIN, \{ failFast: false \}\);/);
	assert.doesNotMatch(labelSaved, /clearFaceSpeakers/);
	assert.match(read("lib/source/vision/speakers.ts"), /await labelFaceSpeakers\(supabase, file, SPEAKER_FACE_MIN, \{ failFast: false \}\);[\s\S]{0,900}await clearFaceSpeakers\(supabase, file\)/);
	// The likeness is measured where the face vectors live, not by a database function.
	assert.doesNotMatch(persist + read("lib/source/vision/speakers.ts"), /rpc\("label_face_speakers"/);
	assert.match(read("lib/source/vision/face-speakers.ts"), /detectionsLike\)\(\s*"face",/);
});

test("only the vision image carries the voice models, after the weight bake", () => {
	const docker = read("workers/vision/Dockerfile");
	const bake = docker.indexOf("bake-vision-weights.sh");
	const models = docker.indexOf("nemo_en_titanet_small.onnx");
	const pkg = docker.indexOf("sherpa-onnx-node@");
	// The whole tree, last; two translation files are copied earlier for their install.
	const src = docker.indexOf("COPY workers/ai-image-video/src ./src\n");
	assert.ok(bake > 0 && models > bake && pkg > models && src > pkg);
	assert.match(docker, /sha256sum -c/);
	assert.doesNotMatch(read("workers/ai-image-video/package.json"), /sherpa-onnx/);
});

test("the speakers pass goes only to boxes that report the models", () => {
	const features = read("lib/fleet/features.ts");
	assert.match(features, /source_index_speakers: "speakers"/);
	assert.match(read("workers/vision/src/server.mjs"), /speakers: speakersReady\(\)/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /params\.set\("speakers"/);
	assert.match(read("lib/fleet/worker-heartbeat.ts"), /speakers/);
});

test("the schema has the voice tables, the status columns and each face's speaker", () => {
	for (const table of ["source_speakers", "source_speaker_turns"]) {
		assert.ok(schemaHasTable(table), table);
		assert.ok(schemaHasRls(table), `${table}: row level security`);
	}
	for (const column of ["speakers_status", "speakers_model", "speakers_error"]) {
		assert.ok(schemaColumns("source_vision_index").includes(column), column);
	}
	assert.equal(schemaColumn("source_face_embeddings", "speaker"), '"speaker" integer');
});

test("faces group by the group's mean, so a dark first face does not split one person in two", () => {
	const D = 8;
	const vec = (parts: Array<[number, number]>) => {
		const v = new Array(D).fill(0);
		for (const [i, x] of parts) v[i] += x;
		const n = Math.hypot(...v);
		return v.map((x) => x / n);
	};
	// One person: a dark face, a half-lit one, and lit ones that are below the
	// bar against the dark face alone (0.45) but well above it against the mean.
	const dark = vec([[0, 1], [1, 1.3]]);
	const mid = vec([[0, 1], [1, 0.6], [2, 0.4]]);
	const lit = (k: number) => vec([[0, 1], [2, 0.9 + k * 0.02]]);
	const other = (k: number) => vec([[4, 1], [5, 0.3 + k * 0.05]]);
	const items = [dark, mid, lit(0), dark, lit(1), lit(2), other(0), other(1), lit(3)].map((embedding, i) => ({ embedding, i }));
	const groups = groupByLikeness(items).map((g: { items: Array<{ i: number }> }) => g.items.map((x) => x.i).sort((a, b) => a - b));
	assert.deepEqual(groups, [
		[0, 1, 2, 3, 4, 5, 8],
		[6, 7],
	]);
});
