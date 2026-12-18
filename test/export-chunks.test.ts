/**
 * Fast export in steps — the chunks a copy join draws and saves, and the
 * sound it copies.
 *
 * Three pure parts: the key a chunk is saved under (it must change when
 * anything in the chunk changes and stay put when something elsewhere does),
 * the bytes of a saved chunk, and the row of sound packets (which stretches
 * are copied from the source and where they land).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AudioCopyPlan,
	chunkMixRun,
	type CopyAudioFormat,
	layOutAudioRuns,
	planAudioCopy,
	rowFromCopies,
	settleCopyRun,
	slideAt,
	slotCount,
	slotTime,
} from "../packages/actioneditor-core/src/export/copy-join-audio";
import { chunkRenderSpan } from "../packages/actioneditor-core/src/export/copy-join-plan";
import {
	chunkKey,
	chunkSignature,
	exportBuildId,
	setExportBuildId,
} from "../packages/actioneditor-core/src/export/export-chunk-key";
import { createExportOutputFile } from "../packages/actioneditor-core/src/export/export-output-file";
import {
	MemoryChunkStore,
	parseChunk,
	serializeChunk,
} from "../packages/actioneditor-core/src/export/export-chunk-store";
import type { Project } from "../packages/actioneditor-core/src/types/project";

const TRANSFORM = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };

function clip(id: string, mediaId: string, startTime: number, duration: number, extra: object = {}) {
	return {
		id,
		mediaId,
		trackId: "v1",
		startTime,
		duration,
		inPoint: 0,
		outPoint: duration,
		effects: [],
		audioEffects: [],
		transform: TRANSFORM,
		volume: 1,
		keyframes: [],
		...extra,
	};
}

function text(id: string, startTime: number, duration: number, value = "Hello") {
	return { id, trackId: "t1", startTime, duration, text: value, style: { fontSize: 40 } };
}

function project(extra: Record<string, unknown> = {}, tracks?: unknown[]): Project {
	return {
		id: "p",
		name: "p",
		createdAt: 0,
		modifiedAt: 0,
		settings: { width: 1280, height: 720, frameRate: 30, sampleRate: 48000, channels: 2 },
		mediaLibrary: {
			items: ["a", "b", "music"].map((id) => ({
				id,
				name: id,
				type: id === "music" ? "audio" : "video",
				blob: { size: id.length * 1000, type: "video/mp4", lastModified: 5 },
				fileHandle: null,
				metadata: { width: 1280, height: 720, duration: 100 },
				thumbnailUrl: null,
				waveformData: null,
			})),
		},
		timeline: {
			tracks: tracks ?? [
				{ id: "v1", type: "video", name: "V1", clips: [clip("c1", "a", 0, 60), clip("c2", "b", 60, 60)], transitions: [], locked: false, hidden: false, muted: false, solo: false },
				{ id: "t1", type: "text", name: "T", clips: [], transitions: [], locked: false, hidden: false, muted: false, solo: false },
			],
			subtitles: [],
			duration: 120,
			markers: [],
		},
		textClips: [text("x1", 5, 4), text("x2", 70, 4)],
		...extra,
	} as unknown as Project;
}

function edit(base: Project, change: (p: any) => void): Project {
	const copy = JSON.parse(JSON.stringify(base));
	change(copy);
	return copy as Project;
}

// ── chunk keys ──────────────────────────────────────────────────────────────

test("a chunk's key ignores edits outside the chunk", () => {
	const base = project();
	const at = { start: 0, end: 10 };
	const before = chunkSignature(base, at, "picture");
	// A title a minute later, a rename, a longer timeline, a new marker.
	const later = edit(base, (p) => {
		p.textClips[1].text = "Changed";
		p.name = "renamed";
		p.modifiedAt = 99;
		p.timeline.duration = 400;
		p.timeline.markers.push({ id: "m", time: 3 });
		p.timeline.tracks[0].clips[1].transform.opacity = 0.5;
	});
	assert.equal(chunkSignature(later, at, "picture"), before);
});

test("a chunk's key changes with anything inside the chunk", () => {
	const base = project();
	const at = { start: 0, end: 10 };
	const before = chunkSignature(base, at, "picture");
	const changes: Array<(p: any) => void> = [
		(p) => { p.textClips[0].text = "Changed"; },
		(p) => { p.textClips[0].startTime = 6; },
		(p) => { p.textClips[0].style.fontSize = 41; },
		(p) => { p.timeline.tracks[0].clips[0].transform.opacity = 0.5; },
		(p) => { p.timeline.tracks[0].clips[0].inPoint = 1; },
		(p) => { p.timeline.tracks[0].hidden = true; },
		(p) => { p.settings.width = 1920; },
		(p) => { p.mediaLibrary.items[0].blob.size = 7; },
		(p) => { p.colorGrading = { c1: { lift: 0.1 } }; },
		(p) => { p.masks = [{ id: "m1", clipId: "c1", shape: "ellipse" }]; },
		(p) => { p.somethingNew = { strength: 2 }; },
		(p) => { p.textClips.push({ id: "x3", trackId: "t1", startTime: 9, duration: 30, text: "late" }); },
	];
	for (const [i, change] of changes.entries()) {
		assert.notEqual(chunkSignature(edit(base, change), at, "picture"), before, `change ${i} went unnoticed`);
	}
	// The encoder's setup is part of the key too.
	assert.notEqual(chunkSignature(base, at, "picture", { bitrate: 1 }), chunkSignature(base, at, "picture", { bitrate: 2 }));
});

test("settings for clips outside the chunk do not reach its key", () => {
	const base = project({ colorGrading: { c1: { lift: 0.1 } }, masks: [{ id: "m1", clipId: "c1", shape: "ellipse" }] });
	const at = { start: 0, end: 10 };
	const before = chunkSignature(base, at, "picture");
	const other = edit(base, (p) => {
		p.colorGrading.c2 = { lift: 0.9 };
		p.masks.push({ id: "m2", clipId: "c2", shape: "rectangle" });
		p.speed = [{ clipId: "c2", baseSpeed: 2 }];
	});
	assert.equal(chunkSignature(other, at, "picture"), before);
	const mine = edit(base, (p) => { p.colorGrading.c1.lift = 0.2; });
	assert.notEqual(chunkSignature(mine, at, "picture"), before);
});

test("a chunk that only moved, or whose ids were handed out again, keeps its key", () => {
	const base = project();
	const before = chunkSignature(base, { start: 60, end: 70 }, "picture");
	// Five seconds inserted at the front: everything slides.
	const slid = edit(base, (p) => {
		for (const c of p.timeline.tracks[0].clips) c.startTime += 5;
		for (const t of p.textClips) t.startTime += 5;
	});
	assert.equal(chunkSignature(slid, { start: 65, end: 75 }, "picture"), before);
	assert.notEqual(chunkSignature(slid, { start: 60, end: 70 }, "picture"), before);
	// Reopened: new clip and track ids, same content.
	const text = JSON.stringify(base).replaceAll('"c2"', '"zz9"').replaceAll('"x2"', '"qq1"').replaceAll('"v1"', '"track-9"');
	assert.equal(chunkSignature(JSON.parse(text), { start: 60, end: 70 }, "picture"), before);
});

test("the picture's key ignores the mix and the mix's key ignores the picture", () => {
	const base = project();
	const at = { start: 0, end: 10 };
	const louder = edit(base, (p) => { p.timeline.tracks[0].clips[0].volume = 0.5; });
	assert.equal(chunkSignature(louder, at, "picture"), chunkSignature(base, at, "picture"));
	assert.notEqual(chunkSignature(louder, at, "sound"), chunkSignature(base, at, "sound"));
	const faded = edit(base, (p) => {
		p.timeline.tracks[0].clips[0].transform.opacity = 0.5;
		p.textClips[0].text = "Changed";
	});
	assert.equal(chunkSignature(faded, at, "sound"), chunkSignature(base, at, "sound"));
	assert.notEqual(chunkSignature(faded, at, "picture"), chunkSignature(base, at, "picture"));
});

test("a transition's reach pulls the next clip into the key", () => {
	const base = project();
	const at = { start: 50, end: 59.5 };
	const next = edit(base, (p) => { p.timeline.tracks[0].clips[1].transform.opacity = 0.5; });
	assert.equal(chunkSignature(next, at, "picture"), chunkSignature(base, at, "picture"));
	assert.notEqual(chunkSignature(next, at, "picture", null, 1), chunkSignature(base, at, "picture", null, 1));
});

test("chunkKey is a stable file name", async () => {
	const key = await chunkKey(chunkSignature(project(), { start: 0, end: 10 }, "picture"));
	assert.match(key, /^[0-9a-f]{64}$/);
	assert.equal(key, await chunkKey(chunkSignature(project(), { start: 0, end: 10 }, "picture")));
});

// ── saved chunks ────────────────────────────────────────────────────────────

test("a saved chunk reads back as it was written, and a cut-off file reads as nothing", async () => {
	const chunk = {
		codec: "avc1.640028",
		description: new Uint8Array([1, 100, 0, 40, 255]),
		packets: [
			{ data: new Uint8Array([1, 2, 3, 4]), key: true, timestamp: 0, duration: 1 / 30 },
			{ data: new Uint8Array([9, 8]), key: false, timestamp: 1 / 30, duration: 1 / 30 },
		],
	};
	const bytes = serializeChunk(chunk);
	const back = parseChunk(bytes);
	assert.ok(back);
	assert.equal(back.codec, chunk.codec);
	assert.deepEqual([...(back.description as Uint8Array)], [1, 100, 0, 40, 255]);
	assert.deepEqual(back.packets.map((p) => [[...p.data], p.key, p.timestamp]), [[[1, 2, 3, 4], true, 0], [[9, 8], false, 1 / 30]]);
	assert.equal(parseChunk(bytes.subarray(0, bytes.length - 1)), null);
	assert.equal(parseChunk(new Uint8Array(40)), null);

	const store = new MemoryChunkStore();
	assert.equal(await store.has("k"), false);
	await store.put("k", chunk);
	assert.equal(await store.has("k"), true);
	assert.equal((await store.get("k"))?.packets.length, 2);
});

// ── drawn chunks ────────────────────────────────────────────────────────────

test("a render span is cut at fixed points of the timeline, on its own frames", () => {
	const chunks = chunkRenderSpan({ kind: "render", start: 12.4, end: 47.4 }, 25);
	assert.equal(chunks.reduce((sum, c) => sum + c.frames, 0), 875);
	assert.deepEqual(chunks.map((c) => Math.round(c.start * 100) / 100), [12.4, 20, 30, 40]);
	for (let i = 1; i < chunks.length; i++) assert.equal(chunks[i].start, chunks[i - 1].end);
	// Trimming the start changes only the first chunk.
	const trimmed = chunkRenderSpan({ kind: "render", start: 14.4, end: 47.4 }, 25);
	assert.deepEqual(trimmed.slice(1).map((c) => [c.start, c.frames]), chunks.slice(1).map((c) => [c.start, c.frames]));
	// No sliver chunks: a cut within a second of an edge is left out.
	const sliver = chunkRenderSpan({ kind: "render", start: 9.5, end: 20.4 }, 30);
	assert.deepEqual(sliver.map((c) => c.frames), [327]);
	assert.deepEqual(chunkRenderSpan({ kind: "render", start: 3, end: 3.02 }, 30).map((c) => c.frames), [1]);
});

// ── sound ───────────────────────────────────────────────────────────────────

function audioFormat(mediaId: string, extra: Partial<CopyAudioFormat> = {}): CopyAudioFormat {
	return { mediaId, codec: "aac", codecString: "mp4a.40.2", sampleRate: 48000, channels: 2, frameSamples: 1024, firstTimestamp: 0, endTimestamp: 100, bitrate: 128000, ...extra };
}

const AUDIO = { id: "a1", type: "audio", name: "A", transitions: [], locked: false, hidden: false, muted: false, solo: false };
const VIDEO = { id: "v1", type: "video", name: "V", transitions: [], locked: false, hidden: false, muted: false, solo: false };

function plan(tracks: unknown[], formats = [audioFormat("a"), audioFormat("b")], options: object = {}) {
	return planAudioCopy(project({}, tracks), new Map(formats.map((f) => [f.mediaId, f])), { duration: 120, ...options });
}

test("sound is copied where one video plays alone and unchanged", () => {
	const result = plan([
		{ ...VIDEO, clips: [clip("c1", "a", 0, 60), clip("c2", "b", 60, 60, { inPoint: 10, outPoint: 70 })] },
		{ ...AUDIO, clips: [clip("m1", "music", 20, 15)] },
	]);
	assert.ok(result.ok);
	assert.deepEqual(result.ranges.map((r) => [r.clipId, r.start, r.end, r.shift]), [
		["c1", 0, 20, 0],
		["c1", 35, 60, 0],
		["c2", 60, 120, 50],
	]);
	assert.equal(result.copySeconds, 105);
});

test("anything the mixer would change keeps a clip's sound in the mix", () => {
	const blockers: object[] = [
		{ volume: 0.8 },
		{ fade: { fadeIn: 1, fadeOut: 0 } },
		{ audioEffects: [{ id: "e", type: "eq", params: {}, enabled: true }] },
		{ effects: [{ id: "e", type: "pan", params: { value: -0.5 }, enabled: true }] },
		{ automation: { volume: [{ time: 0, value: 1 }] } },
		{ speed: 2 },
		{ reversed: true },
	];
	for (const extra of blockers) {
		const result = plan([{ ...VIDEO, clips: [clip("c1", "a", 0, 60, extra)] }]);
		assert.equal(result.ok, false, JSON.stringify(extra));
	}
	assert.equal(plan([{ ...VIDEO, volume: 0.5, clips: [clip("c1", "a", 0, 60)] }]).ok, false);
	assert.equal(plan([{ ...VIDEO, muted: true, clips: [clip("c1", "a", 0, 60)] }]).ok, false);
	assert.equal(plan([{ ...VIDEO, solo: true, clips: [clip("c1", "a", 0, 60)] }]).ok, false);
	// A speed ramp the clip's own field does not show.
	const ramped = plan([{ ...VIDEO, clips: [clip("c1", "a", 0, 60)] }], undefined, {
		speedOf: () => ({ speed: 1, reversed: false, variable: true }),
	});
	assert.equal(ramped.ok, false);
	// Mono sound cannot sit in a stereo track; asked for another rate, neither can 48 kHz.
	assert.equal(plan([{ ...VIDEO, clips: [clip("c1", "a", 0, 60)] }], [audioFormat("a", { channels: 1 })]).ok, false);
	assert.equal(plan([{ ...VIDEO, clips: [clip("c1", "a", 0, 60)] }], undefined, { sampleRate: 44100 }).ok, false);
	// A muted music track is silent, so it blocks nothing.
	const muted = plan([
		{ ...VIDEO, clips: [clip("c1", "a", 0, 60)] },
		{ ...AUDIO, muted: true, clips: [clip("m1", "music", 0, 60)] },
	]);
	assert.ok(muted.ok && muted.copySeconds === 60);
});

test("the format with the most copied time names the track", () => {
	const result = plan(
		[{ ...VIDEO, clips: [clip("c1", "a", 0, 30), clip("c2", "b", 30, 90)] }],
		[audioFormat("a", { sampleRate: 44100 }), audioFormat("b")],
	);
	assert.ok(result.ok);
	assert.equal(result.sampleRate, 48000);
	assert.deepEqual(result.ranges.map((r) => r.clipId), ["c2"]);
});

test("copied runs land on whole packets, inside their range, at most half a packet off", () => {
	const grid = { sampleRate: 48000, frameSamples: 1024, lead: 2112 };
	const frame = 1024 / 48000;
	const copy: AudioCopyPlan = {
		ok: true,
		ranges: [
			{ start: 0, end: 20, mediaId: "a", clipId: "c1", shift: 0 },
			{ start: 35.0071, end: 60, mediaId: "a", clipId: "c1", shift: 0.0033 },
		],
		sampleRate: 48000,
		channels: 2,
		frameSamples: 1024,
		codecString: "mp4a.40.2",
		copySeconds: 45,
		bitrate: null,
	};
	// The source's packets start 2112 samples early, as an AAC file's do.
	const runs = layOutAudioRuns(copy, grid, 60, () => -2112 / 48000);
	assert.deepEqual(runs.map((r) => r.kind), ["mix", "copy", "mix", "copy", "mix"]);
	// The row has no gap and no overlap, and covers the timeline.
	assert.equal(runs[0].from, 0);
	for (let i = 1; i < runs.length; i++) assert.equal(runs[i].from, runs[i - 1].to);
	assert.equal(runs[runs.length - 1].to, slotCount(grid, 60));
	assert.ok(slotTime(grid, slotCount(grid, 60)) >= 60);
	for (const [i, run] of runs.entries()) {
		if (run.kind !== "copy") continue;
		const range = copy.ranges[i === 1 ? 0 : 1];
		// Even slid half a packet, the copied sound and the half-packet it leans
		// on at each end stay inside the range.
		assert.ok(slotTime(grid, run.from) - frame / 2 >= range.start - 1e-9);
		assert.ok(slotTime(grid, run.to + 1) + frame / 2 <= range.end + 1e-9);
		// The run starts on one of the source's own packets, the nearest one.
		assert.ok(Math.abs(run.sourceStart - (slotTime(grid, run.from) - range.shift + run.offset)) < 1e-9);
		assert.ok(Math.abs(run.offset) <= frame / 2 + 1e-12);
		const packets = (run.sourceStart + 2112 / 48000) / frame;
		assert.ok(Math.abs(packets - Math.round(packets)) < 1e-6);
	}
	// A mix run takes the slide of the copy beside it; between two it crosses over.
	const [lead, first, between, second, tail] = runs as any[];
	assert.equal(first.offset, 0);
	assert.notEqual(second.offset, 0);
	assert.deepEqual([lead.slide.before, lead.slide.after], [first.offset, first.offset]);
	assert.deepEqual([between.slide.before, between.slide.after], [first.offset, second.offset]);
	assert.deepEqual([tail.slide.before, tail.slide.after], [second.offset, second.offset]);
	assert.ok(between.slide.at > between.from && between.slide.at < between.to);
	const at = between.slide.at * 1024;
	assert.equal(slideAt(between, grid, at - 513).mix, 0);
	assert.equal(slideAt(between, grid, at).mix, 0.5);
	assert.equal(slideAt(between, grid, at + 512).mix, 1);
	assert.equal(slideAt(lead, grid, 0).mix, 0);
	for (const piece of chunkMixRun(between)) assert.deepEqual(piece.slide, between.slide);
});

test("mixed stretches are cut at fixed slots of the row", () => {
	assert.deepEqual(chunkMixRun({ kind: "mix", from: 100, to: 2500 }).map((r) => [r.from, r.to]), [[100, 1024], [1024, 2048], [2048, 2500]]);
	// A sliver past a cut stays with the chunk before it.
	assert.deepEqual(chunkMixRun({ kind: "mix", from: 0, to: 1030 }).map((r) => [r.from, r.to]), [[0, 1030]]);
	assert.deepEqual(chunkMixRun({ kind: "mix", from: 5, to: 9 }).map((r) => [r.from, r.to]), [[5, 9]]);
});

test("a join moves to the quietest packet within reach, and the row closes around it", () => {
	const grid = { sampleRate: 48000, frameSamples: 1024, lead: 2112 };
	const run = { kind: "copy" as const, from: 100, to: 600, mediaId: "a", sourceStart: 2, offset: 0.001 };
	// Loud everywhere but slots 120 and 570; 700 is quieter still but out of reach.
	const energy = (slot: number) => (slot === 120 ? 0.01 : slot === 570 ? 0.02 : slot === 700 ? 0 : 1);
	const settled = settleCopyRun(run, grid, energy);
	assert.equal(settled.from, 120);
	assert.equal(settled.to, 570);
	assert.ok(Math.abs(settled.sourceStart - (2 + (20 * 1024) / 48000)) < 1e-12);
	assert.equal(settled.offset, run.offset);
	// Nothing quieter in reach: the run stays as it was.
	assert.equal(settleCopyRun(run, grid, () => 1), run);
	// A short run searches only a quarter of its own length.
	const short = { ...run, from: 100, to: 140 };
	assert.equal(settleCopyRun(short, grid, energy).from, 100);
	const row = rowFromCopies([settled], 800);
	assert.deepEqual(row.map((r) => [r.kind, r.from, r.to]), [["mix", 0, 120], ["copy", 120, 570], ["mix", 570, 800]]);
});

test("a new build of the app changes every chunk's key", () => {
	const base = project();
	const at = { start: 0, end: 10 };
	try {
		setExportBuildId("build-a");
		const a = chunkSignature(base, at, "picture");
		assert.equal(chunkSignature(base, at, "picture"), a);
		const sound = chunkSignature(base, at, "sound");
		setExportBuildId("build-b");
		assert.notEqual(chunkSignature(base, at, "picture"), a);
		assert.notEqual(chunkSignature(base, at, "sound"), sound);
	} finally {
		setExportBuildId(null);
	}
	// Outside a Next build there is no build id to read.
	assert.equal(exportBuildId(), process.env.PUBLIC_ASSET_VERSION || "dev");
});

test("the export's output file takes writes out of order, and empties", async () => {
	// Node has no OPFS, so this is the in-memory file: same calls, same result.
	const file = await createExportOutputFile("video/mp4");
	assert.equal(file.onDisk, false);
	await file.writable.write(new Uint8Array([1, 2, 3, 4]));
	await file.writable.seek(8);
	await file.writable.write(new Uint8Array([9, 9]).buffer);
	await file.writable.seek(1);
	await file.writable.write(new Uint8Array([7]));
	await file.writable.close();
	let blob = await file.blob();
	assert.equal(blob.type, "video/mp4");
	assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 7, 3, 4, 0, 0, 0, 0, 9, 9]);
	await file.writable.truncate(0);
	await file.writable.seek(0);
	await file.writable.write(new Uint8Array([5]));
	blob = await file.blob();
	assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [5]);
	// Bigger than the first buffer, so it has to grow.
	const big = await createExportOutputFile("video/mp4", { disk: false });
	await big.writable.seek(20 * 1024 * 1024);
	await big.writable.write(new Uint8Array([1]));
	assert.equal((await big.blob()).size, 20 * 1024 * 1024 + 1);
	await big.discard();
	assert.equal((await big.blob()).size, 0);
});
