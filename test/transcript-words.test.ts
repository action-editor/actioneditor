/**
 * Issue 12: transcripts (source_transcribe, source_get_transcript format
 * "words", the transcript panel, captions, cards) had a phrase twice with the
 * very same times at a chunk seam, words out of time order, and words
 * stretched over pauses ("currency" 62.86–66.72 s). lib/transcript/words.ts
 * joins overlapping pieces and repairs stored lists for reading.
 *
 * These run it on synthetic seams: the tab's real chunk loop
 * (lib/transcript/browser.ts, browser stubbed, Whisper replaced by a stand-in
 * that hears the synthetic speech), the server's chunk merges
 * (lib/fleet/transcribe-persist.ts), a list the old tab merge stored, random
 * seams, and source_get_transcript.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { activeWordIndex } from "../lib/bulk-generate/source-parts";
import { cardsStamp, localCardSet } from "../lib/cards/tab-run";
import { finalTranscriptFromChunks, mergeSavedWords, resumeFromChunks } from "../lib/fleet/transcribe-persist";
import { clipTools } from "../lib/mcp/tools/clips";
import { createTranscriptTools } from "../lib/mcp/tools/transcripts";
import { groupWordsIntoSubtitles } from "../lib/caption/subtitle-builder";
import {
	boundWordLengths,
	fillTranscriptWords,
	joinTranscriptPieces,
	normalizeTranscriptWords,
	repairTranscriptWords,
	type TimedWord,
	wordLengthCap,
} from "../lib/transcript/words";
import { readSource } from "./helpers/read-source";

type Word = TimedWord;
const r2 = (x: number) => Math.round(x * 100) / 100;
const W = (text: string, start: number, end: number): Word => ({ text, start, end });
const texts = (ws: readonly { text: string }[]) => ws.map((w) => w.text).join(" ");
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

function assertSorted(words: readonly Word[], label: string) {
	for (let i = 1; i < words.length; i++) {
		assert.ok(words[i].start >= words[i - 1].start, `${label}: ${words[i - 1].text}@${words[i - 1].start} then ${words[i].text}@${words[i].start}`);
	}
}

function assertNoTwice(words: readonly Word[], label: string) {
	const seen = new Set<string>();
	for (const w of words) {
		const key = `${w.text}|${w.start}`;
		assert.ok(!seen.has(key), `${label}: ${key} twice`);
		seen.add(key);
	}
}

// ─── The synthetic file (the issue's own words) ─────────────────────────────

/** Words said from `from`, about 0.42 s apart; `{at}` jumps to a time (a pause). */
function speech(parts: Array<string | { at: number }>, from = 0.5): Word[] {
	const out: Word[] = [];
	let t = from;
	for (const p of parts) {
		if (typeof p !== "string") {
			t = p.at;
			continue;
		}
		for (const text of p.split(" ").filter(Boolean)) {
			const len = Math.max(0.18, Math.min(0.9, 0.06 * text.replace(/[^a-z0-9]/gi, "").length + 0.08));
			out.push({ text, start: r2(t), end: r2(t + len) });
			t += Math.max(0.42, len + 0.04);
		}
	}
	return out;
}

const SAID = speech([
	"so the thing about this whole project is that it was never meant to be a toy for engineers. we wanted something that ordinary shops could take on a normal day without thinking about it. the first version was slow and expensive and nobody used it outside the lab. then we rebuilt it from scratch and opened it up, and that is when it started to matter, because now it is for",
	{ at: 51.0 },
	"people, real people, making real transactions and paying real fees, not test money.",
	"that is why it has to be a digital",
	{ at: 62.86 },
	"currency",
	{ at: 66.72 },
	"and it works when the network is busy, which is the only time anyone notices.",
	"so we spent a year on the boring parts: retries, receipts, refunds and the support tools nobody puts on a slide.",
	"none of it is glamorous but all of it is what people pay for, and that is the lesson.",
]);

/**
 * What the old tab merge stored for that file when chunk 2 (50–110 s) timed its
 * first words 0.6 s late: run on the code before this change through the same
 * stand-in as the tab test below. "and paying … be" twice with the same times,
 * "real people, making" after "be" at 59.64, "for" over the 18 s pause, and
 * "currency" 62.86–66.72.
 */
const OLD_TAB_STORED =
	"so@0.5-0.92 the@0.92-1.34 thing@1.34-1.76 about@1.76-2.18 this@2.18-2.6 whole@2.6-3.02 project@3.02-3.56 is@3.56-3.98 that@3.98-4.4 it@4.4-4.82 was@4.82-5.24 never@5.24-5.66 meant@5.66-6.08 to@6.08-6.5 be@6.5-6.92 a@6.92-7.34 toy@7.34-7.76 for@7.76-8.18 engineers.@8.18-8.84 we@8.84-9.26 wanted@9.26-9.74 something@9.74-10.4 that@10.4-10.82 ordinary@10.82-11.42 shops@11.42-11.84 could@11.84-12.26 take@12.26-12.68 on@12.68-13.1 a@13.1-13.52 normal@13.52-14 day@14-14.42 without@14.42-14.96 thinking@14.96-15.56 about@15.56-15.98 it.@15.98-16.4 the@16.4-16.82 first@16.82-17.24 version@17.24-17.78 was@17.78-18.2 slow@18.2-18.62 and@18.62-19.04 expensive@19.04-19.7 and@19.7-20.12 nobody@20.12-20.6 used@20.6-21.02 it@21.02-21.44 outside@21.44-21.98 the@21.98-22.4 lab.@22.4-22.82 then@22.82-23.24 we@23.24-23.66 rebuilt@23.66-24.2 it@24.2-24.62 from@24.62-25.04 scratch@25.04-25.58 and@25.58-26 opened@26-26.48 it@26.48-26.9 up,@26.9-27.32 and@27.32-27.74 that@27.74-28.16 is@28.16-28.58 when@28.58-29 it@29-29.42 started@29.42-29.96 to@29.96-30.38 matter,@30.38-30.86 because@30.86-31.4 now@31.4-31.82 it@31.82-32.24 is@32.24-32.66 for@32.66-51 people,@51-51.48 real@51.48-51.9 people,@51.9-52.38 making@52.38-52.86 real@52.86-53.28 transactions@53.28-54.12 transactions@53.28-54.12 and@54.12-54.54 paying@54.54-55.02 real@55.02-55.44 fees,@55.44-55.86 not@55.86-56.28 test@56.28-56.7 money.@56.7-57.12 that@57.12-57.54 is@57.54-57.96 why@57.96-58.38 it@58.38-58.8 has@58.8-59.22 to@59.22-59.64 be@59.64-60.06 and@54.12-54.54 paying@54.54-55.02 real@55.02-55.44 fees,@55.44-55.86 not@55.86-56.28 test@56.28-56.7 money.@56.7-57.12 that@57.12-57.54 is@57.54-57.96 why@57.96-58.38 it@58.38-58.8 has@58.8-59.22 to@59.22-59.64 be@59.64-59.84 real@52.08-52.5 people,@52.5-52.98 making@52.98-53.46 a@60.06-60.48 digital@60.48-62.86 currency@62.86-66.72 and@66.72-67.14 it@67.14-67.56 works@67.56-67.98 when@67.98-68.4 the@68.4-68.82 network@68.82-69.36 is@69.36-69.78 busy,@69.78-70.2 which@70.2-70.62 is@70.62-71.04 the@71.04-71.46 only@71.46-71.88 time@71.88-72.3 anyone@72.3-72.78 notices.@72.78-73.32 so@73.32-73.74 we@73.74-74.16 spent@74.16-74.58 a@74.58-75 year@75-75.42 on@75.42-75.84 the@75.84-76.26 boring@76.26-76.74 parts:@76.74-77.16 retries,@77.16-77.7 receipts,@77.7-78.3 refunds@78.3-78.84 and@78.84-79.26 the@79.26-79.68 support@79.68-80.22 tools@80.22-80.64 nobody@80.64-81.12 puts@81.12-81.54 on@81.54-81.96 a@81.96-82.38 slide.@82.38-82.8 none@82.8-83.22 of@83.22-83.64 it@83.64-84.06 is@84.06-84.48 glamorous@84.48-85.14 but@85.14-85.56 all@85.56-85.98 of@85.98-86.4 it@86.4-86.82 is@86.82-87.24 what@87.24-87.66 people@87.66-88.14 pay@88.14-88.56 for,@88.56-88.98 and@88.98-89.4 that@89.4-89.82 is@89.82-90.24 the@90.24-90.66 lesson.@90.66-91.1";

function parseWords(s: string): Word[] {
	return s.split(" ").map((tok) => {
		const m = /^(.*)@([0-9.]+)-([0-9.]+)$/.exec(tok);
		assert.ok(m, tok);
		return { text: m[1], start: Number(m[2]), end: Number(m[3]) };
	});
}

/** The said words again, timed as transformers.js times them: each ends where the next starts. */
function asWhisperTimes(words: readonly Word[]): Word[] {
	return words.map((w, i) => ({ ...w, end: i + 1 < words.length ? words[i + 1].start : w.end }));
}

// ─── Joining two pieces ──────────────────────────────────────────────────────

test("a late copy of the overlap is one word, in time order, and words stretched over a pause end at their length", () => {
	const heard = asWhisperTimes(SAID);
	// Chunk 1 (0–60 s) and chunk 2 (50–110 s), chunk 2's first words 0.6 s late.
	const chunk1 = heard.filter((w) => w.start >= 0 && w.start < 60).map((w, i, all) => (i === all.length - 1 ? { ...w, end: 60 } : w));
	const chunk2 = heard
		.filter((w) => w.start >= 50 && w.start < 110)
		.map((w) => (w.start - 50 < 2.5 ? { ...w, start: r2(w.start + 0.6), end: r2(w.end + 0.6) } : w));
	const joined = joinTranscriptPieces(chunk1, chunk2, { start: 50, end: 60 });
	const words = normalizeTranscriptWords(joined);
	assert.equal(texts(words), texts(SAID));
	assertSorted(words, "joined");
	assertNoTwice(words, "joined");
	const cap = wordLengthCap(words);
	assert.ok(cap);
	for (const w of words) assert.ok(w.end - w.start <= cap(w) + 1e-9, `${w.text}@${w.start}-${w.end} over ${cap(w)}`);
	const currency = words.find((w) => w.text === "currency");
	assert.ok(currency && currency.start === 62.86 && currency.end < 65, `currency ${currency?.start}-${currency?.end}`);
	const forWord = words.find((w) => w.text === "for" && w.start > 30);
	assert.ok(forWord && forWord.end < 34, `for ${forWord?.start}-${forWord?.end}`);
});

test("a piece that opens in a pause puts its first word at its start: one word, where the piece before heard it", () => {
	const w = (text: string, start: number, end: number): Word => ({ text, start, end });
	// The King Charles recording, 2026-12-27: "And" stood twice, at 50.02 and 51.06.
	const before = [w("indomitable", 48.42, 49), w("spirit.", 49, 49.6), w("And", 51.06, 51.66), w("it", 51.66, 51.78), w("was", 51.78, 51.96), w("the", 51.96, 52.1), w("greatest", 52.1, 52.6)];
	const after = [w("And", 50.02, 50.74), w("it", 51.66, 51.78), w("was", 51.78, 51.96), w("the", 51.96, 52.1), w("greatest", 52.1, 52.6), w("comfort", 52.6, 53.1)];
	const joined = joinTranscriptPieces(before, after, { start: 50, end: 60 });
	assert.equal(joined.map((x) => x.text).join(" "), "indomitable spirit. And it was the greatest comfort");
	assert.equal(joined[2].start, 51.06);
	// A word said twice that the later piece heard twice stays two; so does one with another word between.
	const twice = joinTranscriptPieces([w("so", 49, 49.4), w("and", 50.3, 50.6), w("and", 51.7, 52), w("it", 52, 52.2)], [w("and", 50.3, 50.6), w("and", 51.7, 52), w("it", 52, 52.2)], { start: 50, end: 60 });
	assert.equal(twice.map((x) => x.text).join(" "), "so and and it");
});

test('"no, no" said twice in an overlap stays two words when both pieces heard it', () => {
	const said = [W("i", 54, 54.2), W("said", 54.25, 54.6), W("no,", 54.7, 54.9), W("no", 54.95, 55.2), W("thanks", 55.3, 55.8), W("again", 56, 56.4)];
	const a = [W("before", 40, 40.4), ...said];
	const b = [...said.map((w) => ({ ...w, start: r2(w.start + 0.18), end: r2(w.end + 0.18) })), W("after", 70, 70.4)];
	const joined = joinTranscriptPieces(a, b, { start: 50, end: 60 });
	assert.equal(texts(joined), "before i said no, no thanks again after");
	assertSorted(joined, "no no");
	// Read back, the list keeps both.
	assert.equal(texts(normalizeTranscriptWords(joined)), "before i said no, no thanks again after");
});

test("a piece whose last word runs to the end of its audio loses nothing of the next piece", () => {
	// Chunk 1 (0–60 s) stopped at "money." and timed it to the end of its audio.
	const chunk1 = [W("paying", 54.54, 55.02), W("real", 55.02, 55.44), W("fees,", 55.44, 55.86), W("not", 55.86, 56.28), W("test", 56.28, 56.7), W("money.", 56.7, 59.98)];
	const chunk2 = [
		W("paying", 54.54, 55.02), W("real", 55.02, 55.44), W("fees,", 55.44, 55.86), W("not", 55.86, 56.28), W("test", 56.28, 56.7), W("money.", 56.7, 57.12),
		W("that", 57.12, 57.54), W("is", 57.54, 57.96), W("why", 57.96, 58.38), W("it", 58.38, 58.8), W("has", 58.8, 59.22), W("to", 59.22, 59.64), W("be", 59.64, 60.06),
		W("a", 60.06, 60.48), W("digital", 60.48, 61.0),
	];
	const want = "paying real fees, not test money. that is why it has to be a digital";
	// The join itself; the earlier rule kept chunk 1's words up to 59.98 and lost "that … be".
	assert.equal(texts(joinTranscriptPieces(chunk1, chunk2, { start: 50, end: 60 })), want);
	// The server's resume from chunk rows (rows keep each chunk's own clock).
	const local = (ws: Word[], at: number) => ws.map((w) => ({ ...w, start: r2(w.start - at), end: r2(w.end - at) }));
	const rows = [
		{ chunk_index: 0, start_sec: 0, words: chunk1 },
		{ chunk_index: 1, start_sec: 50, words: local(chunk2, 50) },
	];
	assert.equal(texts(resumeFromChunks(null, rows).words), want);
	// A worker that resumed after chunk 1 and sent the rest of the file itself.
	const sent = { model: "whisper", language: "en", text: texts(chunk2), words: chunk2, duration_sec: 61 };
	assert.equal(texts((finalTranscriptFromChunks(null, rows.slice(0, 1), sent).words ?? []) as Word[]), want);
	// A box's chunk saved onto the words already saved.
	assert.equal(texts(mergeSavedWords(chunk1, chunk2)), want);
});

test("the gap fill adds a word heard in a pause once, and keeps the words already there", () => {
	const words = [W("the", 10, 10.3), W("network", 10.3, 13.9), W("is", 14, 14.2), W("busy", 14.2, 14.7)];
	// Heard again from a little before the gap: copies of "the network" a little off, and "really".
	const extra = [W("the", 10.02, 10.32), W("network", 10.32, 10.9), W("really", 12.6, 13.1), W("is", 14.02, 14.2)];
	const filled = fillTranscriptWords(words, extra);
	assert.equal(texts(filled), "the network really is busy");
	assertSorted(filled, "filled");
	// The word let in ends the stretched word before it.
	const network = filled.find((w) => w.text === "network");
	assert.ok(network && network.end <= 12.6);
	// Heard again with the very same times, nothing is added.
	assert.equal(texts(fillTranscriptWords(filled, filled)), "the network really is busy");
});

test("word lengths: a word run over a pause ends at its cap, a long word keeps its length, a short list is left alone", () => {
	const words = asWhisperTimes(SAID).slice(0, 40);
	words.push(W("internationalization", 30, 31.3), W("pause", 31.4, 39));
	const { words: bounded, bounded: count } = boundWordLengths(words);
	assert.equal(count, 1, "only the word over the pause");
	const pause = bounded.find((w) => w.text === "pause");
	assert.ok(pause && pause.start === 31.4 && pause.end < 33);
	const long = bounded.find((w) => w.text === "internationalization");
	assert.deepEqual(long, W("internationalization", 30, 31.3));
	// Too few words to measure a median by: kept as they are.
	const few = [W("hi", 0, 0.3), W("there", 0.3, 9)];
	assert.deepEqual(boundWordLengths(few).words, few);
	// A clean list reads back with every word and start as it was.
	const clean = repairTranscriptWords(SAID);
	assert.equal(clean.dropped, 0);
	assert.equal(clean.reordered, false);
	assert.deepEqual(
		clean.words.map((w) => [w.text, w.start]),
		SAID.map((w) => [w.text, w.start]),
	);
});

// ─── Reading what was stored ─────────────────────────────────────────────────

test("a list the old tab merge stored reads as it was said, without changing what is stored", () => {
	const stored = parseWords(OLD_TAB_STORED);
	const before = structuredClone(stored);
	assert.equal(stored.length, 168);
	const repaired = repairTranscriptWords(stored);
	assert.equal(texts(repaired.words), texts(SAID));
	assert.deepEqual(
		repaired.words.map((w) => w.start),
		SAID.map((w) => w.start),
	);
	assert.equal(repaired.dropped, 18);
	assert.equal(repaired.reordered, true);
	assertNoTwice(repaired.words, "repaired");
	const end = (text: string, after: number) => repaired.words.find((w) => w.text === text && w.start > after)?.end ?? Number.NaN;
	assert.ok(end("currency", 60) < 65, "currency no longer runs to 66.72");
	assert.ok(end("for", 30) < 34, '"for" no longer runs over the 18 s pause');
	assert.ok(end("digital", 60) < 62.5);
	assert.deepEqual(stored, before, "the input is not changed");
	assert.deepEqual(normalizeTranscriptWords(stored), repaired.words);
});

test("cards are cut from the words as they read; the stamp stays on the stored words", () => {
	const stored = parseWords(OLD_TAB_STORED);
	const set = localCardSet({ file: { provider: "Local", fileId: "f1" } as never, words: stored, overview: null, saved: null });
	const speech = set.cards.filter((c) => c.kind === "speech").map((c) => c.text ?? "");
	assert.equal(speech.join(" "), texts(SAID));
	assert.ok(speech.some((t) => t.includes("paying real fees, not test money. that is why it has to be a digital currency")));
	assert.equal(cardsStamp(stored, null), `168:${Math.round(91.1 * 1000)}:0`);
	const store = read("lib/cards/store.ts");
	assert.match(store, /buildCards\(file, normalizeTranscriptWords\(words\), overview/);
	assert.match(store, /speechGroups\(normalizeTranscriptWords\(words\), turnsOf\(overview\)\)/);
	assert.match(store, /buildStamps\(words, overview\)/);
});

test("through the pause after a word that now ends at its sound, the panel and the captions keep a current word", () => {
	// Whisper's ends: each word runs on to the next one's start, over the pauses after "on", "parts." and "glamorous.".
	const said: Array<[string, number]> = [
		["so", 10],
		["we", 10.3],
		["spent", 10.55],
		["a", 10.95],
		["year", 11.1],
		["on", 11.45],
		["the", 12.4],
		["boring", 12.6],
		["parts.", 13],
		["none", 14.4],
		["of", 14.7],
		["it", 14.85],
		["is", 15],
		["glamorous.", 15.2],
		["but", 18.3],
		["it", 18.55],
		["works.", 18.7],
	];
	const stored = said.map(([text, start], i) => W(text, start, said[i + 1]?.[1] ?? 19.1));
	const words = normalizeTranscriptWords(stored);
	const end = (text: string) => words.find((w) => w.text === text)?.end ?? Number.NaN;
	// The cap opens a gap after each: 0.35 s inside a sentence, 0.4 s between two, 1.3 s before "but".
	assert.deepEqual([end("on"), end("parts."), end("glamorous.")].map(r2), [12.05, 14, 17]);

	const cues = groupWordsIntoSubtitles(words, 0, "karaoke");
	const silent = (t: number) => t >= 17 && t < 18.3;
	for (let t = 10; t < 19.1; t = r2(t + 0.01)) {
		const shown = cues.filter((c) => t >= c.startTime && t < c.endTime);
		if (silent(t)) {
			assert.equal(shown.length, 0, `nothing on screen in the long pause at ${t}`);
			continue;
		}
		assert.equal(shown.length, 1, `one cue on screen at ${t}`);
		// What the renderers highlight (or, word by word, show): a word whose span holds the time.
		const lit = (shown[0].words ?? []).filter((w) => t >= w.startTime && t < w.endTime);
		assert.equal(lit.length, 1, `one current word at ${t}`);
		// The transcript panel's current word is the same one.
		assert.equal(lit[0].text, words[activeWordIndex(words, t)].text, `the panel and the captions agree at ${t}`);
	}
	assert.deepEqual(cues.map((c) => c.text).join(" "), texts(words));
	assert.equal(cues[0].startTime, 10);
	assert.equal(r2(cues[cues.length - 1].endTime), 19.1);
});

function mockSupabase(rows: Record<string, Array<Record<string, unknown>>>) {
	const from = (table: string) => {
		const filters: Array<[string, unknown]> = [];
		const finish = () => ({
			data: (rows[table] ?? []).filter((row) => filters.every(([k, v]) => k === "contains" || row[k] === v)),
			error: null,
		});
		const builder: Record<string, unknown> = {};
		const self = () => builder;
		builder.select = self;
		builder.eq = (k: string, v: unknown) => {
			filters.push([k, v]);
			return builder;
		};
		builder.contains = () => {
			// No file here is a part of another.
			filters.push(["provider_file_id", "\u0000"]);
			return builder;
		};
		builder.limit = self;
		builder.maybeSingle = () => Promise.resolve({ data: finish().data[0] ?? null, error: null });
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable
		builder.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(finish()).then(ok, bad);
		return builder;
	};
	return { from };
}

test("source_get_transcript gives the repaired words and text; the stored row is not changed", async () => {
	const stored = parseWords(OLD_TAB_STORED);
	const row = {
		provider: "HighLevel",
		provider_file_id: "file-1",
		transcript_status: "done",
		transcript_json: { model: "whisper", language: "en", words: stored, duration_sec: 116 },
		transcript_text: texts(stored),
	};
	const before = structuredClone(row);
	const overlay = { user_id: "user-1", source_type: "external", source_id: "file-1", edited_words: stored };
	const tool = createTranscriptTools({ listReadable: async () => new Set(["file-1"]) }).find((t) => t.name === "source_get_transcript");
	assert.ok(tool?.handler);
	const ctx = (overlays: unknown[]) => ({ userId: "user-1", supabase: mockSupabase({ external_media_transcripts: [row], transcript_user_edits: overlays as never }) as never });

	const shared = (await tool.handler({ provider: "HighLevel", fileId: "file-1", format: "words", layer: "shared" }, ctx([]) as never)) as {
		words: Word[];
		text: string;
		wordCount: number;
		durationSec: number;
	};
	assert.equal(texts(shared.words), texts(SAID));
	assert.equal(shared.wordCount, SAID.length);
	assert.equal(shared.text, texts(SAID), "text written from the stored words reads from the repaired ones");
	assert.equal(shared.durationSec, 116);
	assertSorted(shared.words, "shared");

	// A personal copy saved from the stored words reads repaired too.
	const effective = (await tool.handler({ provider: "HighLevel", fileId: "file-1", format: "words" }, ctx([overlay]) as never)) as {
		words: Word[];
		text: string;
		hasEdits: boolean;
	};
	assert.equal(effective.hasEdits, true);
	assert.equal(texts(effective.words), texts(SAID));
	assert.equal(effective.text, texts(SAID));
	assert.deepEqual(row, before, "the row is read, never rewritten");

	// Text a transcriber wrote itself (not the words joined) is kept as written.
	const own = { ...row, transcript_text: "A transcript in its own words." };
	const ownCtx = { userId: "user-1", supabase: mockSupabase({ external_media_transcripts: [own], transcript_user_edits: [] }) as never };
	const ownText = (await tool.handler({ provider: "HighLevel", fileId: "file-1", layer: "shared" }, ownCtx as never)) as { text: string };
	assert.equal(ownText.text, "A transcript in its own words.");
});

// ─── Clip ideas: one word list for every index ───────────────────────────────

/** PostgREST over rows in memory: eq filters, contains matches nothing (no file is a part), other filters pass, update writes the rows it matches. */
function clipDb(rows: Record<string, Array<Record<string, unknown>>>) {
	const writes: Array<Record<string, unknown>> = [];
	const from = (table: string) => {
		const eqs: Array<[string, unknown]> = [];
		let none = false;
		let patch: Record<string, unknown> | null = null;
		const matching = () => (none ? [] : (rows[table] ?? []).filter((row) => eqs.every(([k, v]) => row[k] === v)));
		const finish = () => {
			if (!patch) return { data: matching(), error: null };
			for (const row of matching()) Object.assign(row, structuredClone(patch));
			writes.push(structuredClone(patch));
			return { data: null, error: null };
		};
		const builder: Record<string, unknown> = new Proxy(
			{},
			{
				get(_, prop) {
					if (prop === "then") return (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(finish()).then(ok, bad);
					if (prop === "maybeSingle" || prop === "single") return () => Promise.resolve({ data: matching()[0] ?? null, error: null });
					if (prop === "eq")
						return (k: string, v: unknown) => {
							eqs.push([k, v]);
							return builder;
						};
					if (prop === "contains")
						return () => {
							none = true;
							return builder;
						};
					if (prop === "update")
						return (p: Record<string, unknown>) => {
							patch = p;
							return builder;
						};
					return () => builder;
				},
			},
		);
		return builder;
	};
	return { db: { from, rpc: async () => ({ data: null, error: null }) }, writes };
}

type Entry = { wordIdx: number; text: string; start: number; end: number };
type Idea = Record<string, unknown> & { start_sec: number; end_sec: number; text: string };

/** The 168-word list the old tab stored, with ideas saved on it before this change (their indexes count in that list). */
function clipFile(saved: Idea[]) {
	delete process.env.SOURCE_STORE_WRITE;
	const stored = parseWords(OLD_TAB_STORED);
	const row: Record<string, unknown> = {
		provider: "HighLevel",
		provider_file_id: "file-1",
		created_by: "user-1",
		transcript_status: "done",
		transcript_json: { model: "whisper", language: "en", words: stored, duration_sec: 116 },
		transcript_text: texts(stored),
		clip_analysis_json: saved,
		clip_analysis_status: "done",
	};
	const { db, writes } = clipDb({ external_media_transcripts: [row], transcript_user_edits: [] });
	const ctx = { userId: "user-1", supabase: db } as never;
	const transcript = createTranscriptTools({ listReadable: async () => new Set(["file-1"]) }).find((t) => t.name === "source_get_transcript");
	const run = async (name: string, args: Record<string, unknown>) => {
		const tool = name === "source_get_transcript" ? transcript : clipTools.find((t) => t.name === name);
		assert.ok(tool?.handler, name);
		return (await tool.handler({ provider: "HighLevel", fileId: "file-1", ...args }, ctx)) as Record<string, unknown>;
	};
	const ideas = () => row.clip_analysis_json as Idea[];
	return { stored, row, writes, run, ideas };
}

/** What the old clip_add_idea saved for stored[s, e): times from the first word's start to the last word's end. */
function oldIdea(stored: readonly Word[], s: number, e: number, pad = 0): Idea {
	const slice = stored.slice(s, e);
	return {
		start_sec: r2(slice[0].start - pad),
		end_sec: r2(slice[slice.length - 1].end + pad),
		startWordIdx: s,
		endWordIdx: e,
		word_count: slice.length,
		text: texts(slice),
		title: texts(slice.slice(0, 8)),
	};
}

test("a word index from source_get_transcript lands on the same word and time in clip_add_idea, clip_edit_bounds and clip_get_context", async () => {
	const file = clipFile([]);
	const got = await file.run("source_get_transcript", { format: "words", layer: "shared" });
	const words = got.words as Word[];
	assert.equal(texts(words), texts(SAID));
	const at = (text: string, after: number) => words.findIndex((w) => w.text === text && w.start >= after);

	// Across the seam: the stored list holds this stretch twice, out of order, and "currency" over a pause.
	const i0 = at("and", 54);
	const i1 = at("currency", 62) + 1;
	assert.deepEqual([i0, i1], [78, 95]);
	const added = await file.run("clip_add_idea", { startWordIdx: i0, endWordIdx: i1 });
	const idea = added.idea as Idea;
	assert.equal(idea.text, "and paying real fees, not test money. that is why it has to be a digital currency");
	assert.equal(idea.text, texts(words.slice(i0, i1)));
	assert.deepEqual([idea.start_sec, idea.end_sec, idea.startWordIdx, idea.endWordIdx], [words[i0].start, words[i1 - 1].end, i0, i1]);
	const savedIdea = file.ideas()[added.index as number];
	assert.deepEqual([savedIdea.start_sec, savedIdea.end_sec, savedIdea.text], [54.12, 64.54, idea.text]);
	assert.deepEqual(savedIdea.editedWords, words.slice(i0, i1));
	// The stored list cannot hold this stretch as one run, so the row keeps its times alone (as a swapped idea does).
	assert.equal(savedIdea.startWordIdx, undefined);
	assert.equal(savedIdea.endWordIdx, undefined);

	const context = async (index: number) => {
		const c = await file.run("clip_get_context", { index, before: 3, after: 2 });
		const clip = c.clip as { startWordIdx: number; endWordIdx: number; text: string; start_sec: number; end_sec: number };
		for (const e of [...(c.before as Entry[]), ...(c.after as Entry[])]) assert.deepEqual([e.text, e.start, e.end], [words[e.wordIdx].text, words[e.wordIdx].start, words[e.wordIdx].end]);
		assert.equal(c.totalWords, words.length);
		return { clip, before: c.before as Entry[], after: c.after as Entry[] };
	};
	const c1 = await context(added.index as number);
	assert.deepEqual([c1.clip.startWordIdx, c1.clip.endWordIdx, c1.clip.text], [i0, i1, idea.text]);
	assert.deepEqual(c1.before.map((e) => e.wordIdx), [75, 76, 77]);
	assert.deepEqual(c1.after.map((e) => [e.wordIdx, e.text, e.start]), [[95, "and", 66.72], [96, "it", 67.14]]);

	// Word by word from there, and absolute indexes, all in source_get_transcript's words.
	const grown = await file.run("clip_edit_bounds", { index: added.index, headWords: 2, tailWords: 1 });
	assert.deepEqual([grown.startWordIdx, grown.endWordIdx, grown.start_sec, grown.end_sec], [76, 96, words[76].start, words[95].end]);
	assert.equal(grown.text, texts(words.slice(76, 96)));
	assert.deepEqual([(await context(added.index as number)).clip.startWordIdx, (await context(added.index as number)).clip.endWordIdx], [76, 96]);
	const moved = await file.run("clip_edit_bounds", { index: added.index, startWordIdx: 72, endWordIdx: 78 });
	assert.deepEqual([moved.text, moved.start_sec, moved.end_sec], ["people, real people, making real transactions", 51, 54.12]);
	// One run of the stored list in order: the row keeps indexes there too, and they read back as these words.
	const kept = file.ideas()[added.index as number];
	assert.deepEqual([kept.startWordIdx, kept.endWordIdx], [72, 78]);
	assert.equal(texts(file.stored.slice(72, 78)), moved.text);
	assert.deepEqual([(await context(added.index as number)).clip.startWordIdx, (await context(added.index as number)).clip.text], [72, moved.text]);

	// After the seam the stored list runs 18 words ahead: its index 124 is "only", 8 s earlier, where the old tools landed.
	const j0 = at("support", 79);
	const later = await file.run("clip_add_idea", { startWordIdx: j0, endWordIdx: j0 + 7 });
	assert.deepEqual([(later.idea as Idea).text, (later.idea as Idea).start_sec, (later.idea as Idea).startWordIdx], ["support tools nobody puts on a slide.", 79.68, 124]);
	assert.deepEqual([file.stored[124].text, file.stored[124].start], ["only", 71.46]);
	const laterRow = file.ideas()[later.index as number];
	assert.deepEqual([laterRow.startWordIdx, laterRow.endWordIdx], [142, 149]);
	assert.equal(texts(file.stored.slice(142, 149)), "support tools nobody puts on a slide.");
	assert.deepEqual([(await context(later.index as number)).clip.startWordIdx, (await context(later.index as number)).clip.endWordIdx], [124, 131]);

	// A time range lands on the same words.
	const byTime = await file.run("clip_add_idea", { start_sec: 62.86, end_sec: 64.54 });
	assert.deepEqual([(byTime.idea as Idea).text, (byTime.idea as Idea).startWordIdx, (byTime.idea as Idea).endWordIdx], ["currency", 94, 95]);

	// An apply of these words (source_edit_transcript op:'apply') leaves the row's indexes counting in the old list:
	// their words no longer meet the saved times, so the times stand and every idea reads as the same words.
	(file.row.transcript_json as { words: Word[] }).words = structuredClone(words);
	assert.deepEqual((await file.run("source_get_transcript", { format: "words", layer: "shared" })).words, words, "repaired words read as they are");
	assert.equal(file.ideas()[later.index as number].startWordIdx, 142);
	assert.notEqual(texts(words.slice(142, 149)), "support tools nobody puts on a slide.");
	for (const [index, range] of [[later.index, [124, 131]], [added.index, [72, 78]], [byTime.index, [94, 95]]] as Array<[number, number[]]>) {
		const c = await context(index);
		assert.deepEqual([c.clip.startWordIdx, c.clip.endWordIdx], range, `idea ${index} after the apply`);
	}
});

test("a clip idea saved before this change still covers the same time span and words; reads never rewrite the row", async () => {
	const stored = parseWords(OLD_TAB_STORED);
	const ideas: Idea[] = [
		// The clipping model's: one run before the seam, its times padded 0.1 s.
		oldIdea(stored, 35, 42, 0.1),
		// clip_add_idea on the stored list across the seam: both copies of "paying … be".
		oldIdea(stored, 80, 107),
		// After the seam, where the stored list runs 18 words ahead.
		oldIdea(stored, 128, 137),
		// Times alone (a swapped idea).
		{ start_sec: 75.84, end_sec: 77.16, text: "the boring parts:" },
		// Indexes saved against a transcript saved again since: its times stand.
		{ ...oldIdea(stored, 0, 5), start_sec: 82.8, end_sec: 85.14, text: "none of it is glamorous" },
	];
	assert.equal(ideas[1].text, "paying real fees, not test money. that is why it has to be and paying real fees, not test money. that is why it has to be");
	assert.deepEqual([ideas[1].start_sec, ideas[1].end_sec], [54.54, 59.84]);
	const file = clipFile(structuredClone(ideas));
	const before = structuredClone(file.row);
	const words = (await file.run("source_get_transcript", { format: "words", layer: "shared" })).words as Word[];

	const want = [
		{ text: "the first version was slow and expensive", range: [35, 42] },
		{ text: "paying real fees, not test money. that is why it has to be", range: [79, 92] },
		{ text: "so we spent a year on the boring parts:", range: [110, 119] },
		{ text: "the boring parts:", range: [116, 119] },
		{ text: "none of it is glamorous", range: [131, 136] },
	];
	for (let index = 0; index < ideas.length; index++) {
		const c = await file.run("clip_get_context", { index, before: 0, after: 0 });
		const clip = c.clip as { startWordIdx: number; endWordIdx: number; text: string; start_sec: number; end_sec: number };
		assert.deepEqual([clip.text, [clip.startWordIdx, clip.endWordIdx]], [want[index].text, want[index].range], `idea ${index}`);
		assert.equal(texts(words.slice(clip.startWordIdx, clip.endWordIdx)), clip.text);
		assert.deepEqual([clip.start_sec, clip.end_sec], [ideas[index].start_sec, ideas[index].end_sec], `idea ${index} keeps its saved times`);
		// The words read cover the saved span: none ends before it starts or starts after it ends, and the next ones are outside.
		const span = { start: ideas[index].start_sec, end: ideas[index].end_sec };
		for (const w of words.slice(clip.startWordIdx, clip.endWordIdx)) assert.ok(w.end > span.start && w.start < span.end, `idea ${index}: ${w.text}@${w.start}`);
		const prev = words[clip.startWordIdx - 1];
		const next = words[clip.endWordIdx];
		assert.ok(!prev || prev.end <= span.start + 0.11, `idea ${index}: ${prev?.text} before`);
		assert.ok(!next || next.start >= span.end - 0.11, `idea ${index}: ${next?.text} after`);
	}
	// The stored-list span of the indexes is the old code's own (first word's start, last word's end).
	assert.deepEqual([stored[80].start, stored[106].end], [54.54, 59.84]);

	// clip_list_ideas hands out no stored-list indexes; clip_get_context gives the idea's.
	const listed = (await file.run("clip_list_ideas", {})).ideas as Idea[];
	assert.equal(listed.length, ideas.length);
	for (const l of listed) {
		assert.equal(l.startWordIdx, undefined);
		assert.equal(l.endWordIdx, undefined);
	}
	assert.deepEqual(listed.map((l) => [l.start_sec, l.end_sec, l.text]), ideas.map((i) => [i.start_sec, i.end_sec, i.text]));
	assert.deepEqual(file.row, before, "reading never rewrites the row");
	assert.equal(file.writes.length, 0);

	// An edit counts from the idea's words as read, and a stretch the stored list cannot hold as one run drops the old indexes.
	const edited = await file.run("clip_edit_bounds", { index: 0, tailWords: 1 });
	assert.deepEqual([edited.text, edited.startWordIdx, edited.endWordIdx], ["the first version was slow and expensive and", 35, 43]);
	assert.deepEqual([file.ideas()[0].startWordIdx, file.ideas()[0].endWordIdx], [35, 43]);
	const across = await file.run("clip_edit_bounds", { index: 0, startWordIdx: 85, endWordIdx: 94 });
	assert.equal(across.text, "that is why it has to be a digital");
	assert.equal(file.ideas()[0].startWordIdx, undefined);
	assert.equal(file.ideas()[0].endWordIdx, undefined);
	assert.deepEqual(file.ideas().slice(1), ideas.slice(1), "an edit rewrites only its own idea");

	// After an apply of the repaired words the old ideas' indexes count in a list that is gone: each reads as the same words by its times.
	const applied = clipFile(structuredClone(ideas));
	(applied.row.transcript_json as { words: Word[] }).words = structuredClone(words);
	for (let index = 0; index < ideas.length; index++) {
		const c = await applied.run("clip_get_context", { index, before: 0, after: 0 });
		const clip = c.clip as { startWordIdx: number; endWordIdx: number; text: string };
		assert.deepEqual([clip.text, [clip.startWordIdx, clip.endWordIdx]], [want[index].text, want[index].range], `idea ${index} after the apply`);
	}
});

// ─── Random seams ────────────────────────────────────────────────────────────

const VOCAB = ["no", "the", "real", "people", "a", "and", "is", "it", "transactions", "currency", "digital", "money", "so", "we", "network", "internationalization", "i", "to", "be", "not", "that", "fees", "paying", "test"];

function rng(seed: number) {
	let s = seed >>> 0 || 1;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return ((s >>> 0) % 1_000_000) / 1_000_000;
	};
}

function randomSpeech(rand: () => number, seconds: number): Word[] {
	const out: Word[] = [];
	let t = 0.5;
	while (t < seconds - 1) {
		if (rand() < 0.06) t += 0.5 + rand() * 2.5; // a pause or a cough
		const text = rand() < 0.04 ? "no" : VOCAB[Math.floor(rand() * VOCAB.length)];
		const len = Math.max(0.12, Math.min(0.9, 0.06 * text.length + 0.08));
		out.push({ text, start: r2(t), end: r2(t + len) });
		if (text === "no" && rand() < 0.5) {
			// "no, no"
			t += len + 0.05;
			out.push({ text: "no", start: r2(t), end: r2(t + len) });
		}
		t += len + 0.02 + rand() * 0.13;
	}
	return out;
}

/** Longest common subsequence length of two word lists by text. */
function common(a: readonly string[], b: readonly string[]): number {
	let prev = new Int32Array(b.length + 1);
	let cur = new Int32Array(b.length + 1);
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
		[prev, cur] = [cur, prev];
	}
	return prev[b.length];
}

type Heard = Word & { said: number };

/**
 * 60 s chunks every 50 s, each heard by a Whisper stand-in: words timed to the
 * next word's start, a chunk's first words late (the opening phrase together,
 * or each on its own), and per `mode`: 0 both pieces hear the overlap, 1 the
 * later piece misses some of it, 2 the earlier piece stops early and runs its
 * last word to the end of its audio, 3 the earlier piece misses some of it.
 */
function seamRun(seed: number) {
	const rand = rng(seed * 7919);
	const seconds = 120 + Math.floor(rand() * 200);
	const said = randomSpeech(rand, seconds);
	const mode = seed % 4;
	const together = Math.floor(seed / 4) % 2 === 0;
	const heardBy = new Map<number, number>();
	let words: Heard[] = [];
	for (let i = 0; ; i++) {
		const from = i * 50;
		if (from >= seconds) break;
		const to = Math.min(seconds, from + 60);
		const missed = (k: number) => {
			const w = said[k];
			if (mode === 1) return i > 0 && w.start < from + 10 && Math.floor(w.start * 100) % 7 === 0;
			if (mode === 3) return to < seconds && w.start >= to - 10 && Math.floor(w.start * 100) % 5 === 0;
			return false;
		};
		const inside = said.map((w, k) => ({ w, k })).filter(({ w, k }) => w.start >= from && w.end <= to && !missed(k));
		for (const { k } of inside) heardBy.set(k, (heardBy.get(k) ?? 0) + 1);
		const phrase = rand() * 0.9;
		const starts = inside.map(({ w }) => {
			let s = w.start + (rand() - 0.5) * 0.08;
			const ramp = 1 - (w.start - from) / 2.5;
			if (from > 0 && ramp > 0) s += (together ? phrase : rand() * 0.9) * ramp;
			return Math.max(from, Math.round(s / 0.02) * 0.02);
		});
		for (let k = 1; k < starts.length; k++) if (starts[k] < starts[k - 1]) starts[k] = starts[k - 1];
		const stopEarly = mode === 2 && to < seconds;
		const piece: Heard[] = inside.map(({ w, k }, n) => ({
			text: w.text,
			start: r2(starts[n]),
			end: r2(n + 1 < inside.length ? starts[n + 1] : stopEarly ? to : w.end + (starts[n] - w.start)),
			said: k,
		}));
		words = joinTranscriptPieces(words, piece, { start: from, end: from + 10 });
		if (to >= seconds) break;
	}
	return { said, words, heardBy, mode };
}

test("random seams: in time order, no word twice, nothing both pieces heard is lost, and what one piece missed comes from the other", () => {
	let oneHeard = 0;
	let oneHeardKept = 0;
	for (let seed = 1; seed <= 400; seed++) {
		const { said, words, heardBy, mode } = seamRun(seed);
		const label = `seed ${seed} mode ${mode}`;
		assertSorted(words, label);
		assertNoTwice(words, label);
		const heard = said.filter((_, k) => heardBy.has(k)).map((w) => w.text);
		const got = words.map((w) => w.text);
		if (mode === 0 || mode === 2) {
			// Both pieces heard the overlap: exactly what was said, each start within a second.
			assert.equal(got.join(" "), heard.join(" "), label);
			const kept = said.filter((_, k) => heardBy.has(k));
			for (let i = 0; i < words.length; i++) assert.ok(Math.abs(words[i].start - kept[i].start) <= 1, `${label}: ${words[i].text}@${words[i].start}`);
		} else {
			// One piece missed words: every word both heard is there, in order; nothing added.
			const both = said.filter((_, k) => (heardBy.get(k) ?? 0) >= 2).map((w) => w.text);
			assert.equal(common(got, both), both.length, `${label}: lost a word both pieces heard`);
			assert.equal(common(got, heard), got.length, `${label}: a word that was not said`);
		}
		const kept = new Set(words.map((w) => w.said));
		for (const [k, n] of heardBy) {
			const inOverlap = said[k].start >= 50 && said[k].start % 50 < 10;
			if (n === 1 && inOverlap) {
				oneHeard++;
				if (kept.has(k)) oneHeardKept++;
			}
		}
		// "no, no": every pair both pieces heard is still a pair.
		for (let k = 1; k < said.length; k++) {
			if (said[k].text !== "no" || said[k - 1].text !== "no" || said[k].start - said[k - 1].end > 0.1) continue;
			if ((heardBy.get(k) ?? 0) < 2 || (heardBy.get(k - 1) ?? 0) < 2) continue;
			assert.ok(kept.has(k) && kept.has(k - 1), `${label}: "no, no" at ${said[k - 1].start}`);
		}
		// The joined list read back changes no word and no start.
		const back = repairTranscriptWords(words, { boundLengths: false }).words;
		assert.deepEqual(
			back.map((w) => [w.text, w.start]),
			words.map((w) => [w.text, w.start]),
			label,
		);
	}
	assert.ok(oneHeard > 200, `only ${oneHeard} words one piece missed`);
	assert.ok(oneHeardKept / oneHeard >= 0.9, `kept ${oneHeardKept} of ${oneHeard} words only one piece heard`);
});

// ─── The tab's chunk loop, as it runs in a tab or a box's Chrome ────────────

const SR = 16000;

/**
 * The browser pieces transcribeMediaUrl calls (fetch, AudioContext,
 * OfflineAudioContext, window.__CFS_sttGenerate) stubbed. Each 10 ms block of
 * the "audio" holds its own block number, so the Whisper stand-in knows which
 * slice of the file it was given, a chunk or a gap-fill stretch.
 */
function installTab(durationSec: number, hear: (slice: { startSec: number; endSec: number; call: number }) => Word[]) {
	const total = Math.round(durationSec * SR);
	const samples = new Float32Array(total);
	for (let i = 0; i < total; i++) samples[i] = ((Math.floor(i / 160) % 30000) + 0.5) / 32767;
	const calls: Array<{ startSec: number; endSec: number }> = [];
	const g = globalThis as unknown as Record<string, unknown>;
	g.window = globalThis;
	g.fetch = async () => new Response(new Uint8Array(1000), { headers: { "content-length": "1000", "content-type": "audio/wav" } });
	g.AudioContext = class {
		async decodeAudioData() {
			return { duration: total / SR };
		}
		async close() {}
	};
	g.OfflineAudioContext = class {
		destination = {};
		createBufferSource() {
			return { buffer: null, connect() {}, start() {} };
		}
		async startRendering() {
			return { getChannelData: () => samples };
		}
	};
	// Whisper is loaded in this tab already, so no download question comes up
	// (lib/browser-ai/speech-download.ts).
	g.__CFS_aiLoaded = () => ({ stt: true });
	g.__CFS_sttGenerate = async (blob: Blob) => {
		const view = new DataView(await blob.arrayBuffer());
		const n = (view.byteLength - 44) / 2;
		const v0 = view.getInt16(44, true);
		let startSample = v0 * 160;
		for (let j = 1; j < Math.min(n, 400); j++) {
			const v = view.getInt16(44 + 2 * j, true);
			if (v !== v0) {
				startSample = v * 160 - j;
				break;
			}
		}
		const slice = { startSec: startSample / SR, endSec: (startSample + n) / SR, call: calls.length };
		calls.push({ startSec: slice.startSec, endSec: slice.endSec });
		const words = hear(slice);
		return { text: texts(words), words };
	};
	return { calls };
}

/** Whisper's stand-in: the words said wholly inside the slice, on its clock, each ending where the next starts. */
function standIn(said: readonly Word[], late: (slice: { call: number; startSec: number }, w: Word) => number) {
	return (slice: { startSec: number; endSec: number; call: number }) => {
		const inside = said.filter((w) => w.start >= slice.startSec && w.end <= slice.endSec);
		return inside.map((w, k) => {
			const shift = late(slice, w);
			const end = k + 1 < inside.length ? inside[k + 1].start : w.end;
			return { text: w.text, start: r2(w.start - slice.startSec + shift), end: r2(end - slice.startSec + shift) };
		});
	};
}

for (const mode of ["late", "exact"] as const) {
	test(`the tab's chunk loop stores each word once, in time order (${mode} chunk start)`, async () => {
		// Chunk 2 (the call for 50–110 s) times its first words 0.6 s late, or exactly.
		const tab = installTab(
			116,
			standIn(SAID, (slice, w) => (mode === "late" && slice.call === 1 && w.start - slice.startSec < 2.5 ? 0.6 : 0)),
		);
		const { transcribeMediaUrl } = await import("../lib/transcript/browser");
		const progress: Array<{ words: Word[]; settledUntil: number }> = [];
		const result = await transcribeMediaUrl({
			url: "blob:synthetic",
			mediaType: "audio",
			onChunkComplete: (cp) => {
				progress.push({ words: [...cp.partialWords], settledUntil: cp.settledUntil ?? Number.NaN });
			},
		});
		assert.equal(texts(result.words), texts(SAID));
		assertSorted(result.words, mode);
		assertNoTwice(result.words, mode);
		assert.equal(result.text.replace(/\s+/g, " ").trim(), texts(SAID));
		const currency = result.words.find((w) => w.text === "currency");
		assert.ok(currency && currency.end < 65, `currency ${currency?.start}-${currency?.end}`);
		// Three chunks and no stretch heard again: the seam no longer leaves a hole for the gap fill.
		assert.deepEqual(
			tab.calls.map((c) => [r2(c.startSec), r2(c.endSec)]),
			[
				[0, 60],
				[50, 110],
				[100, 116],
			],
		);
		// Each chunk's words before `settledUntil` are in the final list as they were then
		// (the editor's captions place them once, by text and start).
		assert.equal(progress.length, 3);
		const final = new Set(result.words.map((w) => `${w.text}|${w.start}`));
		for (const p of progress) {
			assert.ok(Number.isFinite(p.settledUntil) || p.settledUntil === Number.POSITIVE_INFINITY);
			assertSorted(p.words, "partial");
			assertNoTwice(p.words, "partial");
			for (const w of p.words) if (w.start < p.settledUntil) assert.ok(final.has(`${w.text}|${w.start}`), `${w.text}@${w.start} moved after it was settled`);
		}
	});
}

test("Stop while Whisper is on a chunk ends the run there: that chunk is not kept and no later one starts", async () => {
	const { transcribeMediaUrl } = await import("../lib/transcript/browser");
	const isAbort = (err: unknown) => err instanceof Error && err.name === "AbortError";

	// Three chunks; Stop is pressed while the second is being heard.
	const stop = new AbortController();
	const hear = standIn(SAID, () => 0);
	const tab = installTab(116, (slice) => {
		if (slice.call === 1) stop.abort();
		return hear(slice);
	});
	const saved: number[] = [];
	await assert.rejects(
		transcribeMediaUrl({
			url: "blob:synthetic",
			mediaType: "audio",
			signal: stop.signal,
			onChunkComplete: (cp) => {
				saved.push(cp.chunksDone);
			},
		}),
		isAbort,
	);
	assert.deepEqual(saved, [1], "the chunk finished before Stop is kept, the one Stop interrupted is not");
	assert.equal(tab.calls.length, 2, "no chunk starts after Stop");

	// A short file is one chunk: Stop during it leaves no transcript at all.
	const stopShort = new AbortController();
	const short = installTab(20, (slice) => {
		stopShort.abort();
		return hear(slice);
	});
	const savedShort: number[] = [];
	await assert.rejects(
		transcribeMediaUrl({
			url: "blob:synthetic",
			mediaType: "audio",
			signal: stopShort.signal,
			onChunkComplete: (cp) => {
				savedShort.push(cp.chunksDone);
			},
		}),
		isAbort,
	);
	assert.deepEqual(savedShort, []);
	assert.equal(short.calls.length, 1);
});

test("split parts merge by the same join (mergeTranscriptParts)", async () => {
	const { mergeTranscriptParts } = await import("../lib/transcript/browser");
	const doc = (words: Word[], duration: number) => ({ model: "m", language: "en", text: texts(words), words, duration_sec: duration });
	const heard = asWhisperTimes(SAID);
	// Two parts of a split upload overlapping by 20 s: part 1 is 0–70 s, part 2 starts at 50 s.
	const part1 = heard.filter((w) => w.start < 70).map((w, i, all) => (i === all.length - 1 ? { ...w, end: 70 } : w));
	const part2 = heard.filter((w) => w.start >= 50).map((w) => ({ ...w, start: r2(w.start - 50), end: r2(w.end - 50) }));
	const merged = mergeTranscriptParts([
		{ startSec: 0, result: doc(part1, 70) },
		{ startSec: 50, result: doc(part2, 66), overlapSec: 20 },
	]);
	assert.equal(texts(merged.words), texts(SAID));
	assertSorted(merged.words, "parts");
});

test("every path that joins or reads words uses these rules", () => {
	const tab = read("lib/transcript/browser.ts");
	assert.match(tab, /allWords = joinTranscriptPieces\(allWords, piece,/);
	assert.match(tab, /allWords = fillTranscriptWords\(allWords, gapWords\)/);
	assert.match(tab, /words = joinTranscriptPieces\(words, piece,/);
	assert.match(tab, /settledUntil:/);
	assert.doesNotMatch(tab, /function deduplicateOverlapWords/);
	const server = read("lib/fleet/transcribe-persist.ts");
	assert.match(server, /return joinTranscriptPieces\(saved, sent,/);
	assert.match(server, /words = joinTranscriptPieces\(words, piece,/);
	assert.match(read("lib/mcp/tools/transcripts.ts"), /const sharedWords: TimedWord\[\] = numberedTranscriptWords\(row\.transcript_json\)/);
	// The clip tools number words in that same list.
	assert.match(read("lib/mcp/tools/clips.ts"), /return \{ words: numberedTranscriptWords\(tj\), stored, ideas \}/);
	assert.match(read("lib/cards/tab-run.ts"), /return normalizeTranscriptWords\(input\.words\)/);
	const preview = read("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.match(preview, /const shared = normalizeTranscriptWords\(json\?\.words \?\? \[\]\)/);
	assert.match(preview, /overlay = normalizeTranscriptWords\(overlay\)/);
	const captions = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(captions, /await placeNew\(cp\.partialWords, cp\.settledUntil/);
	assert.doesNotMatch(captions, /cp\.partialWords\.slice\(placed\)/);
	assert.match(captions, /const words = normalizeTranscriptWords\(localTranscriptWords\(row\)\)/);
	assert.match(read("packages/actioneditor-editor/services/caption-generation.ts"), /const words = normalizeTranscriptWords\(localTranscriptWords\(row\)\)/);
	assert.match(read("components/transcribe-button.tsx"), /normalizeTranscriptWords\(userEdits \?\? result\.words \?\? \[\]\)/);
});
