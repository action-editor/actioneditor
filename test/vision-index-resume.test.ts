import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTextSpans, createTextSpanTracker } from "../workers/ai-image-video/src/text-ocr.mjs";
import { indexResumeFor, makeIndexSaver, makeProgressSender, stillsLeft } from "../workers/ai-image-video/src/vision-index.mjs";

const FILE = { provider: "Campaign", fileId: "f1" };
const still = (t: number) => ({ faces: [{ tSec: t }], appearance: [{ tSec: t }], objects: [] });
type Sent = { chunk: Record<string, unknown>; reach: { stills: number | null; text: number | null }; counts?: Record<string, number> };

function saver(from: { stills: number | null; text: number | null; active: boolean }) {
	const sent: Sent[] = [];
	const s = makeIndexSaver({
		file: FILE,
		from,
		duration: () => 100,
		// These cases are about the resume maths at the old 8-still cadence; the
		// 24-still / 20 s cadence is test/vision-index-chunking.test.ts.
		chunkStills: 8,
		now: () => 0,
		onChunk: async (chunk: Record<string, unknown>, { counts, ...reach }: Sent["reach"] & { counts?: Record<string, number> }) => {
			sent.push({ chunk, reach, counts });
			return true;
		},
	});
	return { s, sent };
}

test("the resume names this file's stills and text; another file's are not its own", () => {
	const resume = { stills: { "Campaign::f1": 120 }, text: { "Campaign::f1": 40, "Campaign::f2": 9 } };
	const none = { faces: 0, appearance: 0, objects: 0, text: 0 };
	assert.deepEqual(indexResumeFor(resume, FILE), { stills: 120, text: 40, active: true, counts: none });
	assert.deepEqual(indexResumeFor(resume, { provider: "Campaign", fileId: "f3" }), { stills: null, text: null, active: false, counts: none });
	assert.deepEqual(indexResumeFor(undefined, FILE), { stills: null, text: null, active: false, counts: none });
	assert.deepEqual(stillsLeft([0, 4, 8, 12], 4), [8, 12]);
	assert.deepEqual(stillsLeft([0, 4], null), [0, 4]);
});

test("a fresh run clears the file once and says how far each chunk reaches", async () => {
	const { s, sent } = saver({ stills: null, text: null, active: false });
	for (let i = 0; i < 9; i++) await s.take(still(i * 4), i * 4);
	assert.equal(sent.length, 1, "a chunk every 8 stills");
	assert.equal(sent[0].chunk.replace, true);
	assert.deepEqual(sent[0].reach, { stills: 28, text: null });
	assert.deepEqual(sent[0].counts, { faces: 8, appearance: 8, objects: 0, text: 0 });
	s.startText();
	await s.textBatch([{ tSec: 1 }], 298);
	assert.equal(sent[1].chunk.replace, false);
	assert.equal(sent[1].chunk.replaceTextFromSec, undefined);
	assert.deepEqual(sent[1].reach, { stills: 32, text: 298 });
	assert.equal((sent[1].chunk.faces as unknown[]).length, 1, "the ninth still went with it");
});

test("a resumed run clears only past its point, once, and never the whole file", async () => {
	const { s, sent } = saver({ stills: 28, text: null, active: true });
	s.remaining(32);
	for (let i = 8; i < 16; i++) await s.take(still(i * 4), i * 4);
	assert.equal(sent[0].chunk.replace, false);
	assert.equal(sent[0].chunk.replaceFromSec, 32);
	assert.deepEqual(sent[0].reach, { stills: 60, text: null });
	s.startText();
	await s.textBatch([], 300);
	assert.equal(sent[1].chunk.replaceFromSec, undefined);
	assert.equal(sent[1].chunk.replaceTextFromSec, 0, "text from an earlier holder past the last note goes");
	assert.deepEqual(sent[1].reach, { stills: 60, text: 300 });
});

test("a read resumed inside the text starts its clear there; a batch with no text still records progress", async () => {
	const { s, sent } = saver({ stills: 96, text: 300, active: true });
	s.startText();
	await s.textBatch([], 600);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].chunk.replaceTextFromSec, 300);
	assert.deepEqual(sent[0].reach, { stills: 96, text: 600 });
	await s.finish();
	assert.equal(sent.length, 1, "nothing new, nothing sent");
});

test("a big batch goes up in pieces and only the last says the read moved on", async () => {
	const { s, sent } = saver({ stills: 96, text: 300, active: true });
	await s.textBatch(Array.from({ length: 1100 }, (_, i) => ({ tSec: i })), 600);
	assert.deepEqual(sent.map((x) => (x.chunk.text as unknown[]).length), [500, 500, 100]);
	assert.deepEqual(sent.map((x) => x.reach.text), [300, 300, 600]);
});

const line = (text: string, x = 10) => ({ x, y: 10, width: 100, height: 20, text, textScore: 0.9, score: 0.9 });

test("the tracker gives what buildTextSpans gives, and holds a line still on screen", () => {
	const frames = [
		{ t: 0, lines: [line("LOGO"), line("first", 300)] },
		{ t: 1, lines: [line("LOGO"), line("first", 300)] },
		{ t: 2, lines: [line("LOGO")] },
		{ t: 3, lines: [line("LOGO")] },
		{ t: 4, lines: [line("LOGO"), line("second", 300)] },
		{ t: 5, lines: [line("second", 300)] },
	];
	const tracker = createTextSpanTracker(1, 1280, 720);
	for (const frame of frames) tracker.add(frame);
	assert.deepEqual(tracker.finish(), buildTextSpans(frames, 1, 1280, 720));

	const live = createTextSpanTracker(1, 1280, 720);
	for (const frame of frames.slice(0, 5)) live.add(frame);
	const drained = live.drain(4, 300);
	assert.deepEqual(drained.map((s: { text: string }) => s.text), ["first"], "the finished line only");
	assert.equal(live.safeSec(5), 0, "a re-read starts where LOGO began, so it comes back whole");
	assert.deepEqual(live.drain(4, 4).map((s: { text: string }) => s.text), ["LOGO"], "a line open a whole batch ends");
	assert.equal(live.safeSec(5), 4, "only the newer line holds it back now");
});

test("a resumed run's counts add to what the last holder saved", async () => {
	const from = { stills: 28, text: null, active: true, counts: { faces: 5, appearance: 8, objects: 2, text: 0 } };
	const { s } = saver(from);
	s.remaining(32);
	await s.take(still(32), 32);
	await s.finish();
	assert.deepEqual(s.counts(), { faces: 6, appearance: 9, objects: 2, text: 0 });
});

test("progress never waits, sends the newest, and settles before the job can finish", async () => {
	const seen: number[] = [];
	const gates: Array<() => void> = [];
	const p = makeProgressSender((blob: { value: number }) => {
		seen.push(blob.value);
		return new Promise<void>((r) => gates.push(r));
	});
	p.send({ value: 1 });
	p.send({ value: 2 });
	p.send({ value: 3 });
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(seen, [1], "one patch at a time");
	let settled = false;
	const done = p.settled().then(() => {
		settled = true;
	});
	gates.shift()?.();
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(seen, [1, 3], "the newest waiting message goes next");
	assert.equal(settled, false);
	gates.shift()?.();
	await done;
	assert.equal(settled, true);
	const failing = makeProgressSender(() => Promise.reject(new Error("offline")));
	failing.send({ value: 1 });
	await failing.settled();
});
