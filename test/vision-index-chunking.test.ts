/**
 * The box's vision index saves 24 stills at a time, or after 20 s with fewer
 * (workers/ai-image-video/src/vision-index.mjs makeIndexSaver), and the job row's
 * saved-until note still moves only after the app said saved: true
 * (workers/ai-image-video/src/vision-dispatch.mjs), so a box killed mid-chunk is taken
 * over at the right still.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { visionResumeFromResult } from "../lib/fleet/vision-replica";
import { runVisionTool } from "../workers/ai-image-video/src/vision-dispatch.mjs";
import { indexResumeFor, makeIndexSaver, stillsLeft } from "../workers/ai-image-video/src/vision-index.mjs";

const FILE = { provider: "Campaign", fileId: "f1" };
const KEY = "Campaign::f1";
const still = (t: number) => ({ faces: [{ tSec: t }], appearance: [{ tSec: t }], objects: [] });
const fresh = () => indexResumeFor(undefined, FILE);
/** Still times 1..n, one a second, so the nth still is at n seconds. */
const times = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

type Reach = { stills: number | null; text: number | null; counts?: Record<string, number> };
type Chunk = { faces: Array<{ tSec: number }>; replace?: boolean; replaceFromSec?: number };

function saver(opts: { from?: ReturnType<typeof indexResumeFor>; clock?: { now: number }; onSave?: () => void } = {}) {
	const sent: Array<{ chunk: Chunk; reach: Reach }> = [];
	const clock = opts.clock ?? { now: 0 };
	const s = makeIndexSaver({
		file: FILE,
		from: opts.from ?? fresh(),
		duration: () => 60,
		now: () => clock.now,
		onChunk: async (chunk: Chunk, reach: Reach) => {
			sent.push({ chunk, reach });
			opts.onSave?.();
			return true;
		},
	});
	return { s, sent, clock };
}

test("thirty stills go up as 24 and then the last 6, and the first save reaches still 24", async () => {
	const { s, sent } = saver();
	const all = times(30);
	for (const t of all) await s.take(still(t), t);
	assert.equal(sent.length, 1, "no save before the 24th still");
	await s.finish();
	assert.deepEqual(sent.map((x) => x.chunk.faces.length), [24, 6], "the rest goes on finish");
	assert.equal(sent[0].reach.stills, 24);
	assert.equal(sent[0].chunk.replace, true, "a fresh run's first chunk still says replace");
	assert.equal(sent[1].reach.stills, 30);
	assert.deepEqual(sent[1].reach.counts, { faces: 30, appearance: 30, objects: 0, text: 0 });
	// A box killed after the first save is taken over at still 25.
	assert.deepEqual(stillsLeft(all, sent[0].reach.stills), times(30).slice(24));
});

test("three stills that waited 20 s go up; at 19.9 s they wait", async () => {
	const { s, sent, clock } = saver();
	clock.now = 500;
	await s.take(still(1), 1);
	clock.now = 1_000;
	await s.take(still(2), 2);
	clock.now = 19_900;
	await s.take(still(3), 3);
	assert.equal(sent.length, 0);
	clock.now = 20_000;
	await s.take(still(4), 4);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].chunk.faces.map((f) => f.tSec), [1, 2, 3, 4]);
	assert.equal(sent[0].reach.stills, 4);

	const gap = saver();
	await gap.s.take(still(1), 1);
	await gap.s.take(still(2), 2);
	gap.clock.now = 20_000;
	await gap.s.take(still(3), 3);
	assert.deepEqual(gap.sent.map((x) => x.chunk.faces.length), [3], "a 20 s gap with 3 stills saves them");
});

test("the 20 s count starts when a save returns, so a slow app gets no extra saves", async () => {
	const clock = { now: 0 };
	// Every save takes 30 s to come back.
	const { s, sent } = saver({
		clock,
		onSave: () => {
			clock.now += 30_000;
		},
	});
	for (const t of times(24)) await s.take(still(t), t);
	assert.equal(sent.length, 1);
	clock.now += 1_000;
	await s.take(still(25), 25);
	assert.equal(sent.length, 1, "the still after a slow save waits for its own 20 s");
	clock.now += 19_000;
	await s.take(still(26), 26);
	assert.equal(sent.length, 2);
	assert.deepEqual(sent[1].chunk.faces.map((f) => f.tSec), [25, 26]);
});

test("time alone sends nothing; text and finish still go at once", async () => {
	const { s, sent, clock } = saver();
	for (const t of times(24)) await s.take(still(t), t);
	assert.equal(sent.length, 1);
	clock.now = 60_000;
	s.startText();
	await s.textBatch([{ tSec: 1 }], 40);
	assert.equal(sent.length, 2, "one text save, and no empty still save before it");
	assert.deepEqual(sent[1].reach, { stills: 24, text: 40, counts: { faces: 24, appearance: 24, objects: 0, text: 1 } });
	await s.finish();
	assert.equal(sent.length, 2, "nothing new, nothing sent");
});

/**
 * runVisionTool with the real saver inside, the way vision-index.mjs drives
 * it: a resumed holder starts after the noted still and clears from there.
 */
function indexJob(resume?: unknown) {
	return {
		jobId: "j1",
		tool: "source_index_vision",
		args: { files: [{ ...FILE, url: "u" }], ...(resume ? { resume } : {}) },
	};
}

const runIndex =
	(n: number) =>
	async (args: { files: Array<typeof FILE>; resume?: unknown }, _report: unknown, onChunk: (chunk: unknown, reach: unknown) => Promise<unknown>) => {
		const file = args.files[0];
		const from = indexResumeFor(args.resume, file);
		const s = makeIndexSaver({ file, onChunk, from, duration: () => n, now: () => 0 });
		const left = stillsLeft(times(n), from.stills);
		s.remaining(left[0]);
		for (const t of left) await s.take(still(t), t);
		await s.finish();
		return { ok: true, chunked: true, files: [] };
	};

async function run(job: ReturnType<typeof indexJob>, reply: (chunkIndex: number) => unknown) {
	const patches: Array<Record<string, unknown>> = [];
	let chunks = 0;
	let error: unknown = null;
	try {
		await runVisionTool(job, {
			instanceId: "salad-vision-1",
			patchJob: async (body: Record<string, unknown>) => {
				patches.push(body);
				if (!body.visionChunk) return { ok: true };
				const out = reply(chunks);
				chunks += 1;
				if (out instanceof Error) throw out;
				return out;
			},
			runVisionIndex: runIndex(50),
		});
	} catch (e) {
		error = e;
	}
	const sentChunks = patches.filter((p) => p.visionChunk).map((p) => p.visionChunk as Chunk);
	const notes = patches.filter((p) => !p.visionChunk && p.status === "running" && p.result).map((p) => p.result as Record<string, unknown>);
	return { patches, sentChunks, notes, error };
}

test("each saved chunk is noted after the app confirms it, at 24, 48 and 50", async () => {
	const { notes, sentChunks, patches } = await run(indexJob(), () => ({ ok: true, saved: true }));
	assert.deepEqual(sentChunks.map((c) => c.faces.length), [24, 24, 2]);
	assert.deepEqual(notes.map((n) => (n.doneStills as Record<string, number>)[KEY]), [24, 48, 50]);
	for (const [i, p] of patches.entries()) {
		if (!p.visionChunk) continue;
		const next = patches[i + 1];
		assert.ok(next && !next.visionChunk && next.result, "the note comes right after its confirmed chunk");
	}
});

test("a box killed mid-chunk is taken over after the last confirmed save, and every still is saved once", async () => {
	// The second chunk's save never comes back: the box died while sending it.
	const dead = await run(indexJob(), (i) => (i === 1 ? new Error("socket hang up") : { ok: true, saved: true }));
	assert.ok(dead.error, "the run stops");
	assert.deepEqual(dead.notes.map((n) => (n.doneStills as Record<string, number>)[KEY]), [24], "the row says 24, not 48");
	const resume = visionResumeFromResult(dead.notes.at(-1));
	assert.deepEqual(resume?.stills, { [KEY]: 24 });

	const adopter = await run(indexJob(resume), () => ({ ok: true, saved: true }));
	assert.equal(adopter.error, null);
	const [first] = adopter.sentChunks;
	assert.equal(first.replace, false, "a resumed run never clears the whole file");
	assert.equal(first.replaceFromSec, 25, "it clears from the first still it redoes");
	assert.equal(first.faces[0].tSec, 25);
	assert.deepEqual(adopter.notes.map((n) => (n.doneStills as Record<string, number>)[KEY]), [48, 50]);
	const saved = [...dead.sentChunks.slice(0, 1), ...adopter.sentChunks].flatMap((c) => c.faces.map((f) => f.tSec));
	assert.deepEqual(saved, times(50), "confirmed saves cover 1..50 with no hole and no repeat");
});

test("a refused chunk is never noted, nor any after it", async () => {
	const { notes, sentChunks } = await run(indexJob(), (i) => ({ ok: true, saved: i !== 1 }));
	assert.equal(sentChunks.length, 3, "the run goes on");
	assert.deepEqual(notes.map((n) => (n.doneStills as Record<string, number>)[KEY]), [24], "the hole at 25..48 is never noted past");
});

test("the cadence lives in the saver, and the dispatcher still notes only after saved: true", () => {
	const src = readFileSync(join(process.cwd(), "workers/ai-image-video/src/vision-index.mjs"), "utf8");
	assert.match(src, /const CHUNK_STILLS = 24;/);
	assert.match(src, /const CHUNK_MS = 20_000;/);
	assert.match(src, /await onChunk\(chunk, \{ stills: stillsUntil, text: textSec, counts: \{ \.\.\.counts \} \}\);\s*savedAt = now\(\);/);
	const dispatch = readFileSync(join(process.cwd(), "workers/ai-image-video/src/vision-dispatch.mjs"), "utf8");
	assert.match(dispatch, /if \(saved\?\.saved !== true\) \{\s*refused = true;\s*return false;\s*\}\s*if \(!refused && reach\)/);
});
