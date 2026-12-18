/**
 * Captions keep their cues across save and reopen (lib/template/converter.ts, lib/caption/srt.ts).
 *
 * The save writes every caption block into one rich-caption clip, a cue with no word timings (an SRT or
 * VTT cue, a typed caption) as one entry holding its text, and the open split the entries into subtitles
 * of wordsPerLine × lines (4 × 2) entries. So up to eight imported cues came back as one caption with
 * their text joined and one span. The save now writes each subtitle's span and word count (`cues` in the
 * caption's merge metadata) and the open brings each back from them.
 *
 * Run: npx tsx test/caption-cues-reopen.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readCaptionMeta, savedCaptionCues, writeCaptionMeta } from "../lib/caption/srt";
import { syncCaptionsToNarration } from "../lib/narration/pairing";
import { openReelToShotstack, type ShotstackEdit, shotstackToOpenReel } from "../lib/template/converter";

type Project = ReturnType<typeof shotstackToOpenReel>;
type Subtitle = Project["timeline"]["subtitles"][number];

const quiet = { onClipNotice: () => {} };
const base: ShotstackEdit = {
	timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "https://media.example.invalid/still.png" }, start: 0, length: 20 }] }] },
	output: { format: "mp4", size: { width: 1080, height: 1920 }, fps: 30 },
} as ShotstackEdit;

function projectWith(subtitles: Subtitle[]): Project {
	const project = shotstackToOpenReel(structuredClone(base), quiet);
	project.timeline.subtitles = subtitles;
	return project;
}

const reopen = (project: Project) => shotstackToOpenReel(openReelToShotstack(project, quiet), quiet);

const cues = (project: Project) =>
	[...project.timeline.subtitles]
		.sort((a, b) => a.startTime - b.startTime)
		.map((s) => ({ text: s.text, start: Number(s.startTime.toFixed(3)), end: Number(s.endTime.toFixed(3)) }));

/** What the editor's SRT import makes: a cue with its text and times, no words, no block id. */
const srtCue = (i: number, start: number, end: number, text: string): Subtitle =>
	({ id: `subtitle-1-${i}`, text, startTime: start, endTime: end, style: {} }) as Subtitle;

const IMPORTED = [
	srtCue(0, 0.5, 2, "Hello from the drag test"),
	srtCue(1, 2.5, 4, "A second caption"),
	srtCue(2, 6, 7, "Third cue\non two lines"),
	srtCue(3, 7.5, 9, "Fourth cue"),
];

test("imported cues come back one by one after a save and a reopen, and after a second of each", () => {
	const once = reopen(projectWith(structuredClone(IMPORTED)));
	assert.deepEqual(cues(once), [
		{ text: "Hello from the drag test", start: 0.5, end: 2 },
		{ text: "A second caption", start: 2.5, end: 4 },
		{ text: "Third cue\non two lines", start: 6, end: 7 },
		{ text: "Fourth cue", start: 7.5, end: 9 },
	]);
	// The reopened cues are tied to the saved clip now, which the save writes through its other path.
	const twice = reopen(once);
	assert.deepEqual(cues(twice), cues(once));
});

test("more cues than one chunk holds stay apart too", () => {
	const many = Array.from({ length: 11 }, (_, i) => srtCue(i, i, i + 0.8, `Cue number ${i + 1}`));
	const back = reopen(projectWith(many));
	assert.equal(back.timeline.subtitles.length, 11);
	assert.deepEqual(
		cues(back).map((c) => c.text),
		many.map((c) => c.text),
	);
});

test("timed captions keep their own breaks and spans", () => {
	const word = (text: string, startTime: number, endTime: number) => ({ text, startTime, endTime });
	const timed = [
		{ id: "t1", text: "One two three", startTime: 1, endTime: 2.4, words: [word("One", 1, 1.3), word("two", 1.4, 1.7), word("three", 1.8, 2.1)] },
		{
			id: "t2",
			text: "four five six seven eight nine",
			startTime: 2.4,
			endTime: 5,
			words: [word("four", 2.5, 2.8), word("five", 2.9, 3.2), word("six", 3.3, 3.6), word("seven", 3.7, 4), word("eight", 4.1, 4.4), word("nine", 4.5, 4.8)],
		},
		{ id: "t3", text: "ten", startTime: 5, endTime: 6, words: [word("ten", 5.1, 5.5)] },
	].map((s) => ({ ...s, style: {}, captionGroupId: "block-1" })) as unknown as Subtitle[];
	const back = reopen(projectWith(timed));
	assert.deepEqual(cues(back), [
		{ text: "One two three", start: 1, end: 2.4 },
		{ text: "four five six seven eight nine", start: 2.4, end: 5 },
		{ text: "ten", start: 5, end: 6 },
	]);
	const sorted = [...back.timeline.subtitles].sort((a, b) => a.startTime - b.startTime);
	assert.deepEqual(
		sorted.map((s) => (s.words ?? []).length),
		[3, 6, 1],
	);
});

/** Save `subtitles`, then take `cues` out of the caption's metadata, as a save before this change wrote it. */
function savedBeforeCues(subtitles: Subtitle[]): ShotstackEdit {
	const saved = openReelToShotstack(projectWith(subtitles), quiet);
	const ti = saved.timeline.tracks.findIndex((t) => t.clips.some((c) => String(c.asset?.type).includes("caption")));
	const meta = readCaptionMeta(saved, ti, 0);
	assert.equal(meta?.cues?.length, subtitles.length, "the save writes one cue per subtitle");
	writeCaptionMeta(saved as { merge?: Array<{ find: string; replace: unknown }> }, ti, 0, { ...meta, cues: undefined });
	return saved;
}

test("a caption saved before cues were written comes back cue by cue when each entry is a whole cue", () => {
	const back = shotstackToOpenReel(savedBeforeCues(structuredClone(IMPORTED)), quiet);
	assert.deepEqual(cues(back), cues(reopen(projectWith(structuredClone(IMPORTED)))));
	assert.equal(back.timeline.subtitles.length, 4);
	// One single-word cue among them, and the entries could be a transcript's words: the old grouping stays.
	const withShortCue = [...structuredClone(IMPORTED), srtCue(4, 9.5, 10, "Yes.")];
	const merged = shotstackToOpenReel(savedBeforeCues(withShortCue), quiet);
	assert.deepEqual(
		merged.timeline.subtitles.map((s) => s.text),
		["Hello from the drag test A second caption Third cue\non two lines Fourth cue Yes."],
	);
});

test("word timings saved before cues were written are still grouped eight to a subtitle", () => {
	const words = Array.from({ length: 10 }, (_, i) => ({ text: `w${i}`, startTime: i * 0.5, endTime: i * 0.5 + 0.4 }));
	const sub = { id: "tw", text: words.map((w) => w.text).join(" "), startTime: 0, endTime: 5, words, style: {} } as unknown as Subtitle;
	const back = shotstackToOpenReel(savedBeforeCues([sub]), quiet);
	assert.deepEqual(
		back.timeline.subtitles.map((s) => (s.words ?? []).length),
		[8, 2],
	);
});

test("cues that do not account for the words are not used", () => {
	const words = [
		{ text: "a", start: 0, end: 1 },
		{ text: "b", start: 1, end: 2 },
	];
	assert.equal(savedCaptionCues({ words, cues: [{ start: 0, end: 1, words: 1 }] }, 2), null);
	assert.equal(savedCaptionCues({ words, cues: [{ start: 0, end: 2, words: 0 }, { start: 0, end: 2, words: 2 }] }, 2), null);
	assert.equal(savedCaptionCues({ words }, 2), null);
	assert.deepEqual(savedCaptionCues({ words, cues: [{ start: 0, end: 2, words: 2 }] }, 2), [{ start: 0, end: 2, words: 2 }]);
});

test("narration pairing, which replaces a caption's words, drops its cues", () => {
	const edit: Record<string, unknown> = { timeline: { tracks: [] }, merge: [] };
	writeCaptionMeta(edit as { merge?: Array<{ find: string; replace: unknown }> }, 0, 0, {
		words: [{ text: "old", start: 0, end: 1 }],
		cues: [{ start: 0, end: 1, words: 1 }],
	});
	syncCaptionsToNarration(edit, 0, 2, "new words", [
		{ text: "new", start: 0, end: 0.5 },
		{ text: "words", start: 0.6, end: 1 },
	], [{ trackIndex: 0, clipIndex: 0, start: 0, length: 2, text: "old" }]);
	const meta = readCaptionMeta(edit, 0, 0);
	assert.deepEqual(
		meta?.words?.map((w) => w.text),
		["new", "words"],
	);
	assert.equal(meta?.cues, undefined);
});
