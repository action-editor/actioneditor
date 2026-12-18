/**
 * Who is talking has one set of rules in two files: the boxes'
 * (workers/ai-image-video/src/speakers.mjs) and the app's copy a tab runs
 * (lib/source/vision/shared/speakers-core.ts). The same sound, faces and
 * frames must give the same voices, turns and faces from both.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	SPEAKER_EMBEDDING_FILE,
	SPEAKER_MIN_DURATION_OFF,
	SPEAKER_MIN_DURATION_ON,
	SPEAKER_SEGMENTATION_FILE,
} from "../lib/source/vision/shared/speakers-models";

import * as core from "../lib/source/vision/shared/speakers-core";
import * as box from "../workers/ai-image-video/src/speakers.mjs";

function face(axis: number, jitter = 0): number[] {
	const v = new Array(512).fill(0);
	v[axis] = 1;
	v[(axis + 1) % 512] = jitter;
	const n = Math.hypot(...v);
	return v.map((x) => x / n);
}

/** A repeatable stream of numbers in 0..1. */
function rng(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s * 1103515245 + 12345) & 0x7fffffff;
		return s / 0x7fffffff;
	};
}

function talk(seed: number, voices: number, lengthSec: number) {
	const next = rng(seed);
	const segments: Array<{ speaker: number; start: number; end: number }> = [];
	for (let t = 0; t < lengthSec; ) {
		const length = 0.4 + next() * 11;
		const speaker = Math.floor(next() * voices);
		segments.push({ speaker, start: t, end: Math.min(lengthSec, t + length) });
		// Sometimes the next one starts before this one ends, sometimes after a gap.
		t += length + (next() - 0.35) * 1.5;
	}
	return segments;
}

test("turns, solo stretches and clips are cut the same", () => {
	for (const [seed, voices, length] of [
		[1, 2, 600],
		[2, 3, 240],
		[3, 5, 4300],
		[4, 1, 90],
		[5, 6, 45],
	]) {
		const segments = talk(seed, voices, length);
		const turns = core.collapseTurns(segments);
		assert.deepEqual(turns, box.collapseTurns(segments), `turns ${seed}`);
		assert.deepEqual([...core.voiceSeconds(turns)], [...box.voiceSeconds(turns)]);
		for (let v = 0; v < voices; v++) {
			assert.deepEqual(core.soloSpans(turns, v), box.soloSpans(turns, v), `solo ${seed}/${v}`);
			assert.deepEqual(core.pickClips(turns, v), box.pickClips(turns, v), `clips ${seed}/${v}`);
			assert.deepEqual(core.pickClips(turns, v, 4), box.pickClips(turns, v, 4));
		}
	}
});

test("faces group, vote and settle the same", () => {
	const next = rng(9);
	const stills = Array.from({ length: 24 }, (_, i) =>
		[0, 7, 19]
			.filter((axis) => next() < (axis === 19 ? 0.15 : 0.8) || i === 0)
			.map((axis) => ({ box: { x: axis * 10, y: 0, width: 120, height: 120 }, embedding: face(axis, next() * 0.6) })),
	);
	assert.deepEqual(core.peopleSeen(stills), box.peopleSeen(stills));
	assert.equal(core.countPeople(stills), box.countPeople(stills));
	const votes = new Map<number, number[][]>([
		[0, [face(0, 0.1), face(0, 0.3), face(0), face(7, 0.2)]],
		[1, [face(7), face(7, 0.4), face(7, 0.1), face(0, 0.2), face(0)]],
		[2, [face(19), face(19, 0.2)]],
		[3, []],
	]);
	const mine = core.assignFaces(votes);
	const theirs = box.assignFaces(votes);
	assert.deepEqual([...mine], [...theirs]);
	const people = core.peopleSeen(stills);
	for (const seconds of [
		new Map([[0, 300], [1, 200], [2, 90], [3, 2]]),
		new Map([[0, 970], [1, 20], [2, 10]]),
		new Map([[0, 135], [1, 38]]),
	]) {
		const a = core.settleMatches(mine, seconds, people, 20);
		const b = box.settleMatches(theirs, seconds, people, 20);
		assert.equal(a.merged, b.merged);
		assert.deepEqual([...a.matched], [...b.matched]);
		const open = core.settleMatches(new Map(), seconds, people, 20);
		assert.deepEqual([...open.matched], [...box.settleMatches(new Map(), seconds, people, 20).matched]);
	}
});

test("a mouth's motion is scored the same", () => {
	const next = rng(4);
	const w = 640;
	const h = 360;
	const frames = Array.from({ length: 12 }, () => Uint8Array.from({ length: w * h }, () => Math.floor(next() * 256)));
	for (const b of [
		{ x: 100, y: 80, width: 200, height: 220 },
		{ x: 1100, y: 500, width: 300, height: 300 },
		{ x: -40, y: -10, width: 90, height: 90 },
	]) {
		assert.deepEqual(core.faceRegions(b, 0.5), box.faceRegions(b, 0.5));
		assert.equal(core.talkScore(frames, w, h, b, 0.5), box.talkScore(frames, w, h, b, 0.5));
	}
});

test("one file end to end: the box's pass and the tab's rules give the same answer", async () => {
	const left = { box: { x: 100, y: 100, width: 200, height: 200 }, embedding: face(0) };
	const right = { box: { x: 900, y: 100, width: 200, height: 200 }, embedding: face(5) };
	const samples = new Float32Array(16000 * 120);
	const segments = talk(11, 2, 120);
	const talkerAt = (sec: number) => {
		const s = segments.find((x) => sec >= x.start && sec < x.end);
		return s && s.speaker === 1 ? right : left;
	};
	let now = left;
	const frame = async (ss: number) => {
		now = talkerAt(ss);
		return { width: 1280, height: 720 };
	};
	const faces = async () => [left, right];
	const gray = async (_clip: unknown, w: number, h: number) => {
		const { mouth } = core.faceRegions(now.box, w / 1280);
		return [0, 1, 2, 3, 4].map((f) => {
			const out = new Uint8Array(w * h);
			for (let y = mouth.y0; y < mouth.y1; y++) for (let x = mouth.x0; x < mouth.x1; x++) out[y * w + x] = (f % 2) * 60;
			return out;
		});
	};
	const theirs = await box.speakersForFile({ provider: "supabase", fileId: "f1", url: "https://x/v.mp4" }, () => {}, {
		local: true,
		audio: async () => samples,
		frame,
		faces,
		separate: async () => segments,
		gray,
	});
	const mine = await core.speakersFromParts({ samples, frameAt: frame, faces, separate: async () => segments, gray });
	assert.equal(mine.model, theirs.model);
	assert.equal(mine.model, box.SPEAKERS_MODEL_ID);
	assert.equal(mine.durationSec, theirs.durationSec);
	assert.equal(mine.people, theirs.people);
	assert.deepEqual(mine.turns, theirs.turns);
	assert.deepEqual(mine.voices, theirs.voices);
	assert.ok(mine.voices.some((v) => v.votes >= 3), "a face was matched, so the comparison covers the votes");
});

// ─── A long file in pieces ───────────────────────────────────────────────────

/** A voiceprint on one axis, bent a little toward another so no two are identical. */
function print(axis: number, jitter = 0): number[] {
	const v = new Array(192).fill(0);
	v[axis] = 1;
	v[(axis + 7) % 192] = jitter;
	return v;
}

test("pieces: the same cuts, the same stretches for a voiceprint, the same stamp", () => {
	for (const d of [1, 59, 299.9, 300, 359.9, 360, 360.1, 600, 659, 661, 1505.3, 10800]) {
		assert.deepEqual(core.chunkSpans(d), box.chunkSpans(d), `cuts of ${d} s`);
		const spans = core.chunkSpans(d);
		assert.equal(spans[0].start, 0);
		assert.equal(spans[spans.length - 1].end, d, "the pieces cover the file");
		spans.forEach((s, i) => {
			if (i) assert.equal(s.start, spans[i - 1].end);
			assert.ok(s.end - s.start >= Math.min(d, core.CHUNK_TAIL_MIN_SEC), "no piece is a sliver");
			assert.ok(s.end - s.start < core.CHUNK_SEC + core.CHUNK_TAIL_MIN_SEC);
		});
	}
	assert.equal(core.chunkSpans(359.9).length, 1, "a short tail joins the piece before it");
	assert.equal(core.chunkSpans(360).length, 2);
	assert.equal(core.CHUNK_SEC, box.CHUNK_SEC);
	assert.ok(core.CHUNK_MARGIN_SEC > 0 && core.CHUNK_MARGIN_SEC < core.CHUNK_TAIL_MIN_SEC);
	assert.ok(core.partsStamp(2).includes(`c${core.CHUNK_SEC}m${core.CHUNK_MARGIN_SEC}t${core.PIECE_THRESHOLD}|`), "pieces cut or separated another way are not reused");
	// A piece is separated by likeness; the face count is applied when the pieces are joined.
	const boxSrc = read("workers/ai-image-video/src/speakers.mjs");
	assert.match(boxSrc, /spans\.length === 1 \? await separate\(piece, numClusters, VOICE_THRESHOLD\) : await separate\(piece, -1, PIECE_THRESHOLD\)/);
	for (const [name, value] of Object.entries({
		PIECE_THRESHOLD: core.PIECE_THRESHOLD,
		CHUNK_MARGIN_SEC: core.CHUNK_MARGIN_SEC,
		CHUNK_TAIL_MIN_SEC: core.CHUNK_TAIL_MIN_SEC,
		PRINT_MAX_SEC: core.PRINT_MAX_SEC,
		PRINT_MIN_SEC: core.PRINT_MIN_SEC,
		PRINT_SAME: core.PRINT_SAME,
		PRINT_SURE: core.PRINT_SURE,
		SPEAKER_PARTS_VERSION: core.SPEAKER_PARTS_VERSION,
	})) {
		assert.ok(boxSrc.includes(`const ${name} = ${value};`), `the box's ${name} is the tab's`);
	}
	for (const n of [-1, 0, 2, 6]) assert.equal(core.partsStamp(n), box.partsStamp(n));
	assert.notEqual(core.partsStamp(2), core.partsStamp(3), "a piece separated for another voice count is not reused");
	for (const [seed, voices] of [[21, 2], [22, 4]] as const) {
		const segments = talk(seed, voices, 300);
		for (let v = 0; v < voices; v++) {
			const mine = core.printSpans(segments, v);
			assert.deepEqual(mine, box.printSpans(segments, v));
			const total = mine.reduce((sum, s) => sum + (s.end - s.start), 0);
			assert.ok(total <= core.PRINT_MAX_SEC + 1e-9);
			assert.ok(mine.every((s, i) => !i || s.start >= mine[i - 1].start), "in time order");
		}
	}
});

test("pieces: voices are told apart across pieces by voiceprint, the same on a box and in a tab", () => {
	// Three pieces. Voice A is 0 in the first, 1 in the second, 0 in the third; B the other; C only in the third.
	const piece = (start: number, order: number[], prints: Array<number[] | null>): core.SpeakerChunkPart => ({
		start,
		end: start + 300,
		segments: Array.from({ length: 30 }, (_, i) => ({ start: start + i * 10, end: start + i * 10 + 9, speaker: order[i % order.length] })),
		prints: order.map((voice, k) => ({ voice, seconds: 0, embedding: prints[k] })).filter((p) => p.voice === order.indexOf(p.voice) || true),
	});
	const A = (j: number) => print(0, j);
	const B = (j: number) => print(50, j);
	const C = (j: number) => print(120, j);
	const chunks = [
		piece(0, [0, 1], [A(0.1), B(0.1)]),
		piece(300, [0, 1], [B(0.2), A(0.2)]),
		piece(600, [0, 1, 2], [A(0.3), B(0.3), C(0.1)]),
	];
	for (const target of [-1, 3, 2, 6]) {
		const mine = core.stitchVoices(chunks, target);
		assert.deepEqual(mine, box.stitchVoices(chunks, target), `target ${target}`);
	}
	const byVoice = (segments: core.VoiceSegment[], at: number) => segments.find((s) => s.start === at)?.speaker;
	const free = core.stitchVoices(chunks, -1);
	assert.equal(new Set(free.map((s) => s.speaker)).size, 3, "no face count: three voiceprints, three voices");
	assert.equal(byVoice(free, 0), byVoice(free, 310), "A is one voice in the first two pieces");
	assert.equal(byVoice(free, 0), byVoice(free, 600));
	assert.equal(byVoice(free, 10), byVoice(free, 300), "and so is B");
	assert.notEqual(byVoice(free, 0), byVoice(free, 10));
	assert.equal(byVoice(free, 0), 0, "numbered by who is heard first");
	assert.equal(byVoice(free, 10), 1);
	assert.equal(byVoice(free, 620), 2);
	assert.deepEqual(core.stitchVoices(chunks, 3), free, "the faces count three: the same three");
	assert.equal(new Set(core.stitchVoices(chunks, 2).map((s) => s.speaker)).size, 2, "the faces count two: the two most alike join");
	assert.equal(new Set(core.stitchVoices(chunks, 6).map((s) => s.speaker)).size, 3, "a count above what is heard adds no voice");

	// Two people show but one voice talks: a piece told to find two splits it, and the split joins again.
	const one = [
		piece(0, [0, 1], [A(0.05), A(0.1)]),
		piece(300, [0, 1], [A(0.15), A(0.2)]),
	];
	assert.equal(new Set(core.stitchVoices(one, 2).map((s) => s.speaker)).size, 1);
	assert.deepEqual(core.stitchVoices(one, 2), box.stitchVoices(one, 2));

	// A voice barely heard in its piece founds nothing: it joins the voice it sounds most like.
	const brief: core.SpeakerChunkPart = {
		start: 900,
		end: 1200,
		segments: [
			{ start: 900, end: 1100, speaker: 0 },
			{ start: 1100, end: 1101, speaker: 1 },
			{ start: 1102, end: 1103, speaker: 2 },
		],
		prints: [
			{ voice: 0, seconds: 200, embedding: B(0.25) },
			{ voice: 1, seconds: 1, embedding: print(170, 0.4) },
			{ voice: 2, seconds: 1, embedding: null },
		],
	};
	const withBrief = core.stitchVoices([...chunks, brief], -1);
	assert.deepEqual(withBrief, box.stitchVoices([...chunks, brief], -1));
	assert.equal(new Set(withBrief.map((s) => s.speaker)).size, 3, "no fourth voice from a second of sound");
	assert.equal(byVoice(withBrief, 1102), byVoice(withBrief, 900), "no voiceprint: the voice its piece hears most");

	// One piece is the file separated whole: nothing is renumbered.
	const whole = talk(31, 3, 200);
	assert.deepEqual(core.stitchVoices([{ start: 0, end: 200, segments: whole, prints: [] }], 3), whole);
	assert.deepEqual(box.stitchVoices([{ start: 0, end: 200, segments: whole, prints: [] }], 3), whole);
});

/** A file of under 16 minutes whose runner hears voice A on axis 0 and B on axis 50, numbered differently in each piece. */
function longFile() {
	const durationSec = 940;
	const samples = new Float32Array(16000 * durationSec);
	const truth = talk(41, 2, durationSec);
	const left = { box: { x: 100, y: 100, width: 200, height: 200 }, embedding: face(0) };
	const right = { box: { x: 900, y: 100, width: 200, height: 200 }, embedding: face(5) };
	const calls = { stills: 0, separate: [] as number[], prints: 0 };
	// The piece is known by where its samples start in the file's buffer: its own start less the margin.
	const startOf = (piece: Float32Array) => piece.byteOffset / 4 / 16000;
	const pieceOf = (piece: Float32Array) => Math.round((startOf(piece) + core.CHUNK_MARGIN_SEC) / 300 - 0.1);
	const flip = (idx: number) => idx % 2 === 1;
	const separate = async (piece: Float32Array) => {
		const idx = pieceOf(piece);
		calls.separate.push(idx);
		const from = startOf(piece);
		const to = from + piece.length / 16000;
		return truth
			.filter((s) => s.end > from && s.start < to)
			.map((s) => ({ start: Math.max(s.start, from) - from, end: Math.min(s.end, to) - from, speaker: flip(idx) ? 1 - s.speaker : s.speaker }));
	};
	const voiceprints = async (piece: Float32Array, spans: core.Span[][]) => {
		calls.prints++;
		const idx = pieceOf(piece);
		// Voices come sorted by their number in the piece.
		return spans.map((_, local) => print((flip(idx) ? 1 - local : local) === 0 ? 0 : 50, 0.05 * (idx + 1)));
	};
	const frame = async () => {
		calls.stills++;
		return { width: 1280, height: 720 };
	};
	const faces = async () => [left, right];
	const gray = async () => [] as Uint8Array[];
	return { durationSec, samples, truth, calls, separate, voiceprints, frame, faces, gray };
}

test("a long file: pieces are separated one by one and saved, and the answer is the same on a box and in a tab", async () => {
	const boxSide = longFile();
	const boxSaved: Array<{ kind: string; idx: number; stamp: string; payload: unknown }> = [];
	const theirs = await box.speakersForFile({ provider: "supabase", fileId: "f1", url: "https://x/v.mp4" }, () => {}, {
		local: true,
		audio: async () => boxSide.samples,
		frame: boxSide.frame,
		faces: boxSide.faces,
		separate: boxSide.separate,
		voiceprints: boxSide.voiceprints,
		gray: boxSide.gray,
		parts: { load: async () => null, save: async (kind: string, idx: number, stamp: string, payload: unknown) => void boxSaved.push({ kind, idx, stamp, payload }) },
	});
	const tabSide = longFile();
	const tabSaved: Array<{ kind: string; idx: number; stamp: string; payload: unknown }> = [];
	const mine = await core.speakersFromParts({
		samples: tabSide.samples,
		frameAt: tabSide.frame,
		faces: tabSide.faces,
		separate: tabSide.separate,
		voiceprints: tabSide.voiceprints,
		gray: tabSide.gray,
		parts: { load: async () => null, save: async (kind, idx, stamp, payload) => void tabSaved.push({ kind, idx, stamp, payload }) },
	});
	assert.deepEqual(mine.turns, theirs.turns);
	assert.deepEqual(mine.voices, theirs.voices);
	assert.equal(mine.people, 2);
	assert.deepEqual(JSON.parse(JSON.stringify(tabSaved)), JSON.parse(JSON.stringify(boxSaved)), "a box and a tab save the same parts");
	assert.deepEqual(tabSaved.map((p) => `${p.kind}${p.idx}`), ["people0", "chunk0", "chunk1", "chunk2"], "940 s is three pieces; the last holds the short tail");
	assert.deepEqual(tabSide.calls.separate, [0, 1, 2]);
	assert.equal(tabSaved[0].stamp, core.partsStamp(0));
	assert.equal(tabSaved[1].stamp, core.partsStamp(2));
	// Each piece was heard with its margins, and kept only what is inside it.
	const second = tabSaved[2].payload as core.SpeakerChunkPart;
	assert.equal(second.start, 300);
	assert.ok(second.segments.every((s) => s.start >= 300 && s.end <= 600));
	assert.ok(tabSide.truth.some((s) => s.start < 300 && s.end > 300), "a turn runs over the cut");
	// The pieces number the voices differently; the file's turns are the truth's all the same.
	assert.deepEqual(mine.turns, core.collapseTurns(tabSide.truth));
	// Without voiceprints the file is separated whole, as it was before pieces.
	const wholeSide = longFile();
	const whole = await core.speakersFromParts({ samples: wholeSide.samples, frameAt: wholeSide.frame, faces: wholeSide.faces, separate: wholeSide.separate, gray: wholeSide.gray });
	assert.deepEqual(wholeSide.calls.separate, [0]);
	assert.deepEqual(whole.turns, mine.turns);
});

test("a long file resumed: saved people and pieces are not done again, on a box or in a tab", async () => {
	const first = longFile();
	const saved: core.SavedSpeakerParts = { people: null, chunks: {} };
	const keep = async (kind: "people" | "chunk", idx: number, stamp: string, payload: core.SpeakerPeoplePart | core.SpeakerChunkPart) => {
		// As the database hands them back: through JSON.
		const part = JSON.parse(JSON.stringify({ stamp, payload }));
		if (kind === "people") saved.people = part;
		else (saved.chunks as Record<number, unknown>)[idx] = part;
	};
	const full = await core.speakersFromParts({
		samples: first.samples,
		frameAt: first.frame,
		faces: first.faces,
		separate: first.separate,
		voiceprints: first.voiceprints,
		gray: first.gray,
		parts: { load: async () => null, save: keep },
	});
	// The run stopped after the second piece: the third is not saved.
	const stopped: core.SavedSpeakerParts = { people: saved.people, chunks: { 0: saved.chunks?.[0], 1: saved.chunks?.[1] } };

	const tab = longFile();
	const resaved: string[] = [];
	const again = await core.speakersFromParts({
		samples: tab.samples,
		frameAt: tab.frame,
		faces: tab.faces,
		separate: tab.separate,
		voiceprints: tab.voiceprints,
		gray: tab.gray,
		parts: { load: async () => stopped, save: async (kind, idx) => void resaved.push(`${kind}${idx}`) },
	});
	assert.deepEqual(again, full);
	assert.deepEqual(tab.calls.separate, [2], "only the piece that was not saved");
	assert.equal(tab.calls.prints, 1);
	assert.deepEqual(resaved, ["chunk2"]);
	// The stills for the count are not read again; only the clips' stills are.
	const fresh = longFile();
	await core.speakersFromParts({ samples: fresh.samples, frameAt: fresh.frame, faces: fresh.faces, separate: fresh.separate, voiceprints: fresh.voiceprints, gray: fresh.gray });
	assert.equal(fresh.calls.stills - tab.calls.stills, core.COUNT_STILLS);

	const onBox = longFile();
	const theirs = await box.speakersForFile({ provider: "supabase", fileId: "f1", url: "https://x/v.mp4" }, () => {}, {
		local: true,
		audio: async () => onBox.samples,
		frame: onBox.frame,
		faces: onBox.faces,
		separate: onBox.separate,
		voiceprints: onBox.voiceprints,
		gray: onBox.gray,
		parts: { load: async () => stopped, save: async () => {} },
	});
	assert.deepEqual(onBox.calls.separate, [2], "a box picks up a tab's pieces");
	assert.deepEqual(theirs.turns, full.turns);
	assert.deepEqual(theirs.voices, full.voices);

	// Parts made under other rules, or for another length of file, are not read.
	for (const stale of [
		{ people: saved.people, chunks: { 0: { ...saved.chunks?.[0], stamp: core.partsStamp(3) } } },
		{ people: { ...saved.people, payload: { ...saved.people?.payload, durationSec: 500 } }, chunks: {} },
		{ people: saved.people, chunks: { 0: { stamp: core.partsStamp(2), payload: { ...saved.chunks?.[0]?.payload, start: 30 } } } },
	] as core.SavedSpeakerParts[]) {
		const run = longFile();
		const out = await core.speakersFromParts({
			samples: run.samples,
			frameAt: run.frame,
			faces: run.faces,
			separate: run.separate,
			voiceprints: run.voiceprints,
			gray: run.gray,
			parts: { load: async () => stale, save: async () => {} },
		});
		assert.deepEqual(run.calls.separate, [0, 1, 2]);
		assert.deepEqual(out.turns, full.turns);
	}
	// A save or a read that fails costs the resume, not the file.
	const shaky = longFile();
	const out = await core.speakersFromParts({
		samples: shaky.samples,
		frameAt: shaky.frame,
		faces: shaky.faces,
		separate: shaky.separate,
		voiceprints: shaky.voiceprints,
		gray: shaky.gray,
		parts: {
			load: async () => {
				throw new Error("offline");
			},
			save: async () => {
				throw new Error("offline");
			},
		},
	});
	assert.deepEqual(out.turns, full.turns);
});

// ─── The tab's separator is the box's ────────────────────────────────────────

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the tab reads the box's voice models and passes the box's settings", () => {
	const docker = read("workers/vision/Dockerfile");
	assert.ok(docker.includes(`ARG SPEAKER_EMBEDDING_SHA=${SPEAKER_EMBEDDING_FILE.sha256}`), "the embedding model is the box's file");
	assert.match(docker, /sherpa-onnx-pyannote-segmentation-3-0\.tar\.bz2/);
	assert.match(SPEAKER_SEGMENTATION_FILE.url, /sherpa-onnx-pyannote-segmentation-3-0\/resolve\/[0-9a-f]{40}\/model\.onnx$/);
	assert.match(SPEAKER_EMBEDDING_FILE.url, /\/resolve\/[0-9a-f]{40}\/nemo_en_titanet_small\.onnx$/);
	for (const file of [SPEAKER_SEGMENTATION_FILE, SPEAKER_EMBEDDING_FILE]) {
		assert.match(file.sha256, /^[0-9a-f]{64}$/);
		assert.ok(file.bytes > 1_000_000);
	}
	const diarize = read("workers/ai-image-video/src/speakers-diarize.mjs");
	assert.ok(diarize.includes(`minDurationOn: ${SPEAKER_MIN_DURATION_ON},`));
	assert.ok(diarize.includes(`minDurationOff: ${SPEAKER_MIN_DURATION_OFF},`));
	assert.match(diarize, /clustering: numClusters > 0 \? \{ numClusters \} : \{ numClusters: -1, threshold \},/);
	const worker = read("public/lib/sherpa-speakers/speakers-worker.js");
	assert.match(worker, /clustering: numClusters > 0 \? \{ numClusters \} : \{ numClusters: -1, threshold: Number\(m\.threshold\) \},/);
	assert.match(worker, /minDurationOn: Number\(m\.minDurationOn\),\s*minDurationOff: Number\(m\.minDurationOff\),/);
	const client = read("packages/actioneditor-editor/services/browser-speakers/client.ts");
	assert.match(client, /minDurationOn: SPEAKER_MIN_DURATION_ON/);
	assert.match(client, /minDurationOff: SPEAKER_MIN_DURATION_OFF/);
	assert.match(read("lib/source/vision/shared/speakers-core.ts"), /spans\.length === 1 \? await deps\.separate\(piece, numClusters, VOICE_THRESHOLD\) : await deps\.separate\(piece, -1, PIECE_THRESHOLD\)/);
	assert.equal(core.VOICE_THRESHOLD, 0.9);
	assert.match(read("workers/ai-image-video/src/speakers.mjs"), /const VOICE_THRESHOLD = 0\.9;/);
});

test("the browser build is the boxes' sherpa-onnx release, and the checked-in file is that build", () => {
	const build = read("scripts/build-speakers-wasm.sh");
	const release = build.match(/SHERPA_REF="\$\{SHERPA_REF:-v([\d.]+)\}"/);
	assert.ok(release, "the release pin");
	assert.ok(read("workers/vision/Dockerfile").includes(`sherpa-onnx-node@${release[1]} `), "the same release as the boxes' sherpa-onnx-node");
	assert.match(build, /EMSDK_VERSION="\$\{EMSDK_VERSION:-4\.0\.23\}"/);
	const wasm = readFileSync(join(process.cwd(), "public/lib/sherpa-speakers/sherpa-speakers.wasm"));
	assert.equal(createHash("sha256").update(wasm).digest("hex"), "a0f420dfb41094f3fe3f92ac6bb7fd4bd2b6f3dc0af2cc4a32a7788de237ae8b");
	const glue = read("public/lib/sherpa-speakers/sherpa-speakers.js");
	assert.match(glue, /createSherpaSpeakers/);
	assert.doesNotMatch(glue, /NODERAWFS/);
	// The voiceprint extractor a long file's pieces are stitched with.
	for (const name of ["SherpaOnnxCreateSpeakerEmbeddingExtractor", "SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding", "SherpaOnnxOnlineStreamAcceptWaveform"]) {
		assert.ok(build.includes(`"${name}"`), `the build exports ${name}`);
		assert.ok(glue.includes(`_${name}`), `the checked-in build has ${name}`);
	}
	// A new build is asked for under a new mark, so no browser runs the old one from its cache.
	const client = read("packages/actioneditor-editor/services/browser-speakers/client.ts");
	assert.match(client, /const WORKER_URL = "\/lib\/sherpa-speakers\/speakers-worker\.js\?v=2";/);
	const worker = read("public/lib/sherpa-speakers/speakers-worker.js");
	assert.match(worker, /importScripts\(`\.\/sherpa-speakers\.js\$\{self\.location\.search\}`/);
	assert.match(worker, /"\.\/sherpa-speakers\.wasm" : path\) \+ self\.location\.search/);
});

test("a tab takes who-is-talking only when the relay offered it, and its result is saved like a box's", () => {
	const relayClient = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(relayClient, /job\.tool === "source_index_speakers" && job\.args\?\.__browserIndex !== true && !editorVisionHere\) return false;/);
	assert.match(read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"), /source_index_speakers: sourceIndexSpeakers,/);
	const route = read("app/api/mcp/jobs/route.ts");
	assert.match(route, /job\?\.tool === "source_index_speakers"[\s\S]{0,900}await persistSpeakerResult\(/);
	assert.match(route, /job\?\.tool === "source_index_speakers"[\s\S]{0,900}await markSpeakersError\(/);
	assert.match(route, /j\.tool === "source_index_speakers"\) &&\s*j\.args\?\.__comfyJob !== true/, "a tab's poll skips files already saved");
	assert.equal(core.SPEAKERS_MODEL_ID, "pyannote-seg-3.0+titanet-small");
});
