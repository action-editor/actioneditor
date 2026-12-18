/**
 * The source previewer's reading of a file's vision index: the overview a
 * timeline draws, the rows at a moment, ranges merged from hits, chapters,
 * suggested clips, snapping a range to spoken words, and the typed time box.
 */

import {
	coverageBucketSec,
	coverageFromHits,
	coverageLabel,
	mostlySources,
} from "../lib/media/search/coverage";
import { fuseHits } from "../lib/media/search/fuse";
import { anyWordTerms, coverageTagTerms, fileMatchArg, filterByFileMatch } from "../lib/media/search/search";
import type { MatchSource } from "../lib/media/search/types";
import { VISUAL_MIN_SCORE, visualFileHits } from "../packages/actioneditor-editor/services/file-moment-search";
import { CLIP_MIN_SCORE } from "../packages/actioneditor-editor/services/local-vision";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { boxesAtTime, boxOnPath, extendPath, groupStills, matchBoxes } from "../lib/source/vision/box-motion";
import { APPEARANCE_COLUMNS, FACE_COLUMNS, OBJECT_COLUMNS } from "../lib/source/vision/details";
import { cropAround, cropWindow, fitBars, parseCustomSize, reframeOptions, reframeScale, sameShape } from "../lib/source/vision/reframe-options";
import {
	buildChapters,
	buildVisionOverview,
	captionsFromMoments,
	clampView,
	formatClock,
	laneBuckets,
	markStandingHits,
	momentRanges,
	parseTimeInput,
	rangesForLabel,
	rowsAt,
	rowsInWindow,
	snapRangeToWords,
	suggestRanges,
	summarizeRange,
	trimOverview,
	type VisionSource,
	wordIndexesInRange,
} from "../lib/source/vision/details-shape";

import { schemaFunction, schemaPrivileges } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const BOX = { x: 1, y: 2, width: 3, height: 4 };

function source(over: Partial<VisionSource> = {}): VisionSource {
	return {
		faces: [],
		objects: [],
		text: [],
		moments: [],
		tags: [],
		durationSec: 100,
		status: { index: "done", moments: "done", segments: "done" },
		...over,
	};
}

function stillsEvery4(until: number, faces: (t: number) => number) {
	const out: VisionSource["faces"] = [];
	for (let t = 0; t < until; t += 4) {
		for (let i = 0; i < faces(t); i++) out.push({ tSec: t, box: BOX });
	}
	return out;
}

test("no embedding column is ever selected, on the route's readers or its neighbours", () => {
	assert.doesNotMatch(FACE_COLUMNS, /embedding/);
	assert.doesNotMatch(OBJECT_COLUMNS, /embedding/);
	assert.doesNotMatch(read("lib/source/vision/details.ts"), /select\("\*"\)/);
});

test("the details route checks the file before it reads anything", () => {
	const route = read("app/api/source-vision/details/route.ts");
	const check = route.indexOf("await assertFileReachable(supabase, userId");
	assert.ok(check > 0, "the route asks assertFileReachable");
	assert.ok(check < route.indexOf("loadVisionWindow(supabase"), "before the window read");
	assert.ok(check < route.indexOf("loadVisionOverview(supabase"), "before the overview read");
});

test("the overview counts stills, folds spellings and reads the grid", () => {
	const overview = buildVisionOverview(
		source({
			faces: [
				{ tSec: 0, box: BOX },
				{ tSec: 0, box: BOX },
				{ tSec: 4, box: BOX },
			],
			objects: [
				{ tSec: 0, label: "person", score: 0.9, box: BOX },
				{ tSec: 4, label: "bottle", score: 0.7, box: BOX },
				{ tSec: 8, label: "bottle", score: 0.7, box: BOX },
			],
			tags: [
				{ tSec: 0, kind: "logo", label: "Zoom", score: 0.6 },
				{ tSec: 4, kind: "logo", label: "zoom", score: 0.6 },
				{ tSec: 8, kind: "logo", label: "zoom", score: 0.6 },
			],
		}),
	);
	assert.equal(overview.stepSec, 4);
	assert.deepEqual(overview.stills, [
		[0, 2, 0],
		[4, 1, 1],
		[8, 0, 1],
	]);
	const zoom = overview.labels.find((l) => l.kind === "logo");
	assert.equal(zoom?.label, "zoom", "the spelling used most");
	assert.equal(zoom?.count, 3);
	assert.equal(overview.counts.faces, 3);
	assert.equal(overview.counts.tags, 3);
});

test("faces read from a larger picture than the text do not take the text's frame", () => {
	const small = { width: 1280, height: 720 };
	const inside = buildVisionOverview(source({ frame: small, faces: [{ tSec: 0, box: { x: 900, y: 100, width: 300, height: 300 } }] }));
	assert.deepEqual(inside.frame, small);
	assert.deepEqual(inside.textFrame, small);
	const past = buildVisionOverview(source({ frame: small, faces: [{ tSec: 0, box: { x: 1500, y: 100, width: 300, height: 300 } }] }));
	assert.equal(past.frame, null);
	assert.deepEqual(past.textFrame, small);
});

test("captions: asks and object answers are left out, one row per time, a caption beats a scene", () => {
	const captions = captionsFromMoments([
		{ tSec: 0, kind: "scene", caption: "scene words" },
		{ tSec: 0, kind: "caption", caption: "caption words" },
		{ tSec: 4, kind: "ask", caption: "an answer" },
		{ tSec: 8, kind: "objects", caption: "objects" },
		{ tSec: 12, kind: "scene", caption: "later" },
	]);
	assert.deepEqual(
		captions.map((c) => c.caption),
		["caption words", "later"],
	);
	assert.equal(captions[0]?.end, 12, "runs to the next caption");
});

test("the distinct caption count ignores case", () => {
	const overview = buildVisionOverview(
		source({
			moments: [
				{ tSec: 0, kind: "caption", caption: "Two men talk." },
				{ tSec: 4, kind: "caption", caption: "two men talk." },
				{ tSec: 8, kind: "caption", caption: "A sign." },
			],
		}),
	);
	assert.equal(overview.counts.moments, 3);
	assert.equal(overview.counts.distinctCaptions, 2);
});

test("still URLs: only links, not inlined pictures", () => {
	const overview = buildVisionOverview(
		source({
			moments: [
				{ tSec: 0, kind: "caption", caption: "a", stillUrl: "https://x.test/a.jpg" },
				{ tSec: 4, kind: "caption", caption: "b", stillUrl: "data:image/png;base64,AAAA" },
				{ tSec: 8, kind: "caption", caption: "c", stillUrl: null },
			],
		}),
	);
	assert.deepEqual(overview.stillUrls, [[0, "https://x.test/a.jpg"]]);
});

test("trimOverview drops stills first, and leaves a small one alone", () => {
	const overview = buildVisionOverview(
		source({
			moments: Array.from({ length: 50 }, (_, i) => ({
				tSec: i * 4,
				kind: "caption" as const,
				caption: `caption ${i}`,
				stillUrl: `https://x.test/${"a".repeat(200)}/${i}.jpg`,
			})),
		}),
	);
	assert.equal(trimOverview(overview, 1_000_000), overview);
	const trimmed = trimOverview(overview, JSON.stringify(overview).length - 100);
	assert.equal(trimmed.stillUrls.length, 0);
	assert.equal(trimmed.captions.length, 50);
});

test("rowsAt takes the nearest still within half a step, and the caption and text covering the time", () => {
	const at = rowsAt(
		{
			faces: [
				{ tSec: 4, box: BOX },
				{ tSec: 8, box: BOX },
			],
			objects: [{ tSec: 8, label: "cup", score: 1, box: BOX }],
			text: [
				{ tSec: 5, tEndSec: 7, text: "on", score: 1, box: BOX },
				{ tSec: 9, tEndSec: 10, text: "later", score: 1, box: BOX },
			],
			moments: [
				{ tSec: 4, tEndSec: 8, kind: "caption", caption: "here" },
				{ tSec: 4, tEndSec: 8, kind: "ask", caption: "an answer" },
			],
			tags: [],
		},
		6.5,
		4,
	);
	assert.equal(at.moment?.caption, "here");
	assert.deepEqual(at.faces.map((f) => f.tSec), [8]);
	assert.equal(at.objects[0]?.label, "cup");
	assert.deepEqual(at.text.map((t) => t.text), ["on"]);
	const far = rowsAt({ faces: [{ tSec: 40 }], objects: [], text: [], moments: [], tags: [] }, 6.5, 4);
	assert.equal(far.faces.length, 0, "nothing near means nothing shown");
});

test("rowsInWindow keeps a span that reaches into the window", () => {
	const rows = rowsInWindow(
		source({
			text: [
				{ tSec: 0, tEndSec: 130, text: "long", score: 1 },
				{ tSec: 0, tEndSec: 5, text: "short", score: 1 },
			],
			faces: [{ tSec: 121 }, { tSec: 5 }],
		}),
		120,
		240,
	);
	assert.deepEqual(rows.text.map((t) => t.text), ["long"]);
	assert.deepEqual(rows.faces.map((t) => t.tSec), [121]);
});

test("momentRanges merges neighbours, keeps the best snippet and every matcher", () => {
	const ranges = momentRanges([
		{ t0: 10, t1: 14, snippet: "weak", matchedOn: ["caption"], score: 0.2 },
		{ t0: 20, t1: 24, snippet: "strong", matchedOn: ["ocr"], score: 0.9 },
		{ t0: 100, t1: 104, text: "alone", kind: "spoken", score: 0.5 },
	]);
	assert.equal(ranges.length, 2);
	assert.deepEqual(ranges[0], { t0: 10, t1: 24, snippet: "strong", matchedOn: ["caption", "ocr"], score: 0.9 });
	assert.deepEqual(ranges[1]?.matchedOn, ["transcript"]);
});

test("momentRanges: overlapping hits are one range, a far one is not, and the gap decides", () => {
	assert.equal(momentRanges([{ t0: 0, t1: 30 }, { t0: 5, t1: 8 }]).length, 1);
	assert.equal(momentRanges([{ t0: 0, t1: 4 }, { t0: 14, t1: 18 }]).length, 2);
	assert.equal(momentRanges([{ t0: 0, t1: 4 }, { t0: 13.9, t1: 18 }]).length, 1);
});

test("momentRanges leaves out a match on the file's name, which is not a time", () => {
	assert.equal(momentRanges([{ t0: 0, t1: 0, matchedOn: ["name"] }]).length, 0);
});

test("rangesForLabel lists where a label or line is, in time order", () => {
	const overview = buildVisionOverview(
		source({
			tags: [
				{ tSec: 0, kind: "logo", label: "Foldhome", score: 1 },
				{ tSec: 4, kind: "logo", label: "FOLDHOME", score: 1 },
				{ tSec: 60, kind: "logo", label: "foldhome", score: 1 },
			],
			faces: [{ tSec: 0 }, { tSec: 4 }],
			text: [{ tSec: 30, tEndSec: 35, text: "Sale", score: 1 }],
		}),
	);
	const ranges = rangesForLabel(overview, { kind: "logo", label: "foldhome" });
	assert.deepEqual(
		ranges.map((r) => [r.t0, r.t1]),
		[
			[0, 8],
			[60, 64],
		],
	);
	assert.deepEqual(rangesForLabel(overview, { text: "SALE" }).map((r) => [r.t0, r.t1]), [[30, 35]]);
});

test("chapters: reworded captions of one layout collapse, a different scene splits", () => {
	const zoom = (t: number, c: string) => ({
		t,
		end: t + 4,
		caption: c,
		setting: "Indoor home office with framed pictures",
	});
	const chapters = buildChapters([
		zoom(0, "Two men are on a Zoom call, Owen on the left and Marco on the right."),
		zoom(4, "Two men on a Zoom video call, Owen left, Marco right."),
		zoom(8, "Owen and Marco talk on a Zoom call."),
		zoom(12, "Two men on a Zoom call, Marco speaking."),
		zoom(16, "Owen listens to Marco on a Zoom call."),
		zoom(20, "Two men are on a Zoom call."),
		{ t: 24, end: 60, caption: "A factory floor with workers assembling a house panel.", setting: "Large industrial building" },
	]);
	assert.equal(chapters.length, 2);
	assert.equal(chapters[0]?.t1, 24);
	assert.equal(chapters[1]?.t0, 24);
	assert.equal(chapters[0]?.captions, 6);
});

test("chapters: one that is too short joins its neighbour", () => {
	const chapters = buildChapters(
		[
			{ t: 0, end: 40, caption: "A red barn in a wide field." },
			{ t: 40, end: 44, caption: "Close view of a blue guitar." },
			{ t: 44, end: 90, caption: "Waves crash against dark coastal rocks." },
		],
		{ minSec: 20 },
	);
	assert.equal(chapters.length, 2);
	assert.equal(chapters[0]?.t1, 44);
	assert.equal(buildChapters([]).length, 0);
});

test("suggestions: a stretch with no faces is listed, once captions and the index are in", () => {
	const faces = stillsEvery4(40, (t) => (t < 20 ? 1 : 0));
	const objects = Array.from({ length: 10 }, (_, i) => ({ tSec: i * 4, label: "person", score: 1, box: BOX }));
	const moments = [{ tSec: 0, tEndSec: 40, kind: "caption" as const, caption: "A wide shot" }];
	const groups = suggestRanges(buildVisionOverview(source({ faces, objects, moments, durationSec: 40 })));
	const broll = groups.find((g) => g.id === "broll");
	assert.deepEqual(broll?.ranges.map((r) => [r.t0, r.t1]), [[20, 40]]);
	assert.equal(broll?.ranges[0]?.snippet, "A wide shot");
});

test("suggestions: a pass that has not finished offers nothing, since no row there means not looked at", () => {
	const objects = [
		{ tSec: 0, label: "person", score: 1, box: BOX },
		{ tSec: 4, label: "person", score: 1, box: BOX },
	];
	const moments = [{ tSec: 0, tEndSec: 8, kind: "caption" as const, caption: "A shot" }];
	const groups = suggestRanges(
		buildVisionOverview(
			source({ objects, moments, durationSec: 8, status: { index: "running", moments: "done", segments: "none" } }),
		),
	);
	assert.equal(groups.find((g) => g.id === "broll"), undefined);
	assert.equal(groups.find((g) => g.id === "solo"), undefined);
	assert.equal(groups.find((g) => g.id === "text"), undefined);
});

test("suggestions: text must hold at least 2 s, and a line up all the time is not a moment", () => {
	const overview = buildVisionOverview(
		source({
			faces: [{ tSec: 0 }, { tSec: 4 }],
			durationSec: 100,
			text: [
				{ tSec: 10, tEndSec: 15, text: "Title card", score: 1 },
				{ tSec: 40, tEndSec: 41, text: "Blink", score: 1 },
				{ tSec: 0, tEndSec: 90, text: "Owen Pratt", score: 1 },
			],
		}),
	);
	const text = suggestRanges(overview).find((g) => g.id === "text");
	assert.deepEqual(text?.ranges.map((r) => r.snippet), ["Title card"]);
});

test("suggestions: a logo on screen throughout is left out, a brief one is listed", () => {
	const always = Array.from({ length: 25 }, (_, i) => ({ tSec: i * 4, kind: "logo" as const, label: "Watermark", score: 1 }));
	const overview = buildVisionOverview(
		source({
			faces: stillsEvery4(100, () => 1),
			durationSec: 100,
			tags: [...always, { tSec: 40, kind: "product", label: "Cup", score: 1 }],
		}),
	);
	const tagged = suggestRanges(overview).find((g) => g.id === "tagged");
	assert.deepEqual(tagged?.ranges.map((r) => r.snippet), ["Cup"]);
});

test("suggestions: one person speaking needs words, and a long run is cut to a minute", () => {
	const faces = stillsEvery4(140, () => 1);
	const overview = buildVisionOverview(source({ faces, durationSec: 140 }));
	assert.equal(suggestRanges(overview).find((g) => g.id === "solo"), undefined, "no words, no suggestion");
	const words = [
		{ text: "hello", start: 5, end: 6 },
		{ text: "again", start: 70, end: 71 },
	];
	const solo = suggestRanges(overview, words).find((g) => g.id === "solo");
	const spans = solo?.ranges.map((r) => [r.t0, r.t1]).sort((a, b) => (a[0] as number) - (b[0] as number));
	assert.deepEqual(spans, [
		[0, 60],
		[60, 120],
	]);
});

test("summarizeRange says what a selection holds", () => {
	const overview = buildVisionOverview(
		source({
			faces: [{ tSec: 8 }, { tSec: 8 }, { tSec: 100 }],
			moments: [
				{ tSec: 8, tEndSec: 12, kind: "caption", caption: "Inside" },
				{ tSec: 90, tEndSec: 94, kind: "caption", caption: "Outside" },
			],
			tags: [{ tSec: 8, kind: "person", label: "Ann", score: 1 }],
			text: [{ tSec: 9, tEndSec: 10, text: "Sign", score: 1 }],
		}),
	);
	const summary = summarizeRange(overview, 5, 20);
	assert.deepEqual(summary.captions.map((c) => c.caption), ["Inside"]);
	assert.deepEqual(summary.labels.map((l) => l.label), ["Ann"]);
	assert.deepEqual(summary.text.map((t) => t.text), ["Sign"]);
	assert.equal(summary.faces.max, 2);
});

const WORDS = [
	{ text: "First", start: 10, end: 10.4 },
	{ text: "sentence", start: 10.4, end: 11 },
	{ text: "ends.", start: 11, end: 11.6 },
	{ text: "Second", start: 11.8, end: 12.2 },
	{ text: "one", start: 12.2, end: 12.5 },
	{ text: "goes", start: 12.5, end: 12.9 },
	{ text: "on.", start: 12.9, end: 13.4 },
	{ text: "Far", start: 40, end: 40.5 },
	{ text: "away", start: 40.5, end: 41 },
];

test("snap: an edge mid-sentence moves out to the sentence boundary", () => {
	const snapped = snapRangeToWords(WORDS, 12.3, 12.6);
	assert.equal(snapped.startSec, 11.8);
	assert.equal(snapped.endSec, 13.4);
	assert.equal(snapped.snapped, true);
});

test("snap: no sentence end close by stops at the word edge", () => {
	const long = Array.from({ length: 40 }, (_, i) => ({ text: `w${i}`, start: i, end: i + 0.9 }));
	const snapped = snapRangeToWords(long, 20.5, 25.5, 3);
	assert.equal(snapped.startSec, 20);
	assert.equal(snapped.endSec, 25.9);
});

test("snap: an edge in silence stays, and nothing moves with no words", () => {
	const snapped = snapRangeToWords(WORDS, 20, 30);
	assert.deepEqual(snapped, { startSec: 20, endSec: 30, snapped: false });
	assert.equal(snapRangeToWords([], 1, 2).snapped, false);
	const startOnly = snapRangeToWords(WORDS, 12.3, 30);
	assert.equal(startOnly.startSec, 11.8);
	assert.equal(startOnly.endSec, 30, "the end is in silence");
});

test("snap only ever widens a range", () => {
	for (const [a, b] of [
		[10.2, 12],
		[11.7, 12.3],
		[0, 100],
	] as const) {
		const snapped = snapRangeToWords(WORDS, a, b);
		assert.ok(snapped.startSec <= a && snapped.endSec >= b, `${a}-${b}`);
	}
});

test("wordIndexesInRange reads the words a range touches, on the source clock", () => {
	assert.deepEqual(wordIndexesInRange(WORDS, 10.5, 12), { from: 1, to: 3 });
	assert.equal(wordIndexesInRange(WORDS, 20, 30), null);
	// A part starting at 3600 s: its words stay on the global clock, the range is global too.
	const part = [{ text: "later", start: 3610, end: 3611 }];
	assert.deepEqual(wordIndexesInRange(part, 10 + 3600, 11 + 3600), { from: 0, to: 0 });
});

test("the time box takes minutes, hours and bare seconds, and refuses the rest", () => {
	assert.equal(parseTimeInput("33:20"), 2000);
	assert.equal(parseTimeInput("1:02:05"), 3725);
	assert.equal(parseTimeInput("2000"), 2000);
	assert.equal(parseTimeInput(" 0:05 "), 5);
	assert.equal(parseTimeInput("0:05.5"), 5.5);
	for (const bad of ["", "abc", "1:99", "1:2:3:4", "-5", "1:"]) {
		assert.equal(parseTimeInput(bad), null, bad);
	}
	assert.equal(formatClock(3725), "1:02:05");
	assert.equal(formatClock(65), "1:05");
});

test("a lane takes the strongest value in each pixel column of the view", () => {
	assert.deepEqual(
		laneBuckets(
			[
				[0, 1],
				[1, 2],
				[5, 1],
				[20, 9],
			],
			0,
			10,
			2,
		),
		[2, 1],
	);
	assert.deepEqual(laneBuckets([[1, 1]], 5, 5, 2), [0, 0]);
});

test("a lane sample holds until the next one, and a span paints its own length", () => {
	// A still every 4 s on a 20 s view of 20 columns, with one gap.
	const held = laneBuckets(
		[
			[0, 1],
			[4, 1],
			[12, 2],
		],
		0,
		20,
		20,
		4,
	);
	assert.deepEqual(held.slice(0, 8), [1, 1, 1, 1, 1, 1, 1, 1]);
	assert.deepEqual(held.slice(8, 12), [0, 0, 0, 0]);
	assert.deepEqual(held.slice(12, 17), [2, 2, 2, 2, 0]);
	// A span states its end; hold is ignored. A point with no length is one column.
	assert.deepEqual(laneBuckets([[2, 1, 5]], 0, 10, 10, 4), [0, 0, 1, 1, 1, 0, 0, 0, 0, 0]);
	assert.deepEqual(laneBuckets([[2, 1, 2]], 0, 10, 10), [0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
	// A sample that began before the view still paints into it.
	assert.deepEqual(laneBuckets([[8, 1]], 10, 20, 10, 4), [1, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test("coverage is the share of a file's real length, and spoken words do not count", () => {
	const everyStill = Array.from({ length: 150 }, (_, i) => ({ source: "entity" as const, t0: i * 4, t1: i * 4 }));
	const saidOften = Array.from({ length: 150 }, (_, i) => ({ source: "transcript" as const, t0: i * 4, t1: i * 4 + 1 }));
	const whole = coverageFromHits([...everyStill, ...saidOften], 600);
	assert.equal(whole?.share, 1);
	assert.deepEqual([...mostlySources(whole)], ["entity"]);
	assert.equal(coverageFromHits(saidOften, 600)?.share, 0);
	// The Foldhome document search: seventeen minutes of a 72-minute file is a section, not most of it.
	const section = coverageFromHits(
		Array.from({ length: 60 }, (_, i) => ({ source: "caption" as const, t0: 1451 + i * 16, t1: 1451 + (i + 1) * 16 })),
		4321,
	);
	assert.ok(section && section.share > 0.2 && section.share < 0.3, String(section?.share));
	assert.equal(mostlySources(section).size, 0);
	// No length, no reading: the last hit would make any file look covered.
	assert.equal(coverageFromHits(everyStill, null), null);
});

test("a short video can be all of it, and the buckets hold wider than the stills", () => {
	const fiveSeconds = coverageFromHits([{ source: "caption", t0: 0, t1: 4 }], 5);
	assert.equal(fiveSeconds?.share, 1);
	assert.equal(coverageLabel(fiveSeconds?.share ?? 0), "Whole video");
	assert.equal(coverageBucketSec(5), 16);
	assert.equal(coverageBucketSec(4321), 30);
	// A tag on every 11 s still of ten minutes, the widest grid common in real files.
	const sparse = Array.from({ length: 55 }, (_, i) => ({ source: "entity" as const, t0: i * 11, t1: i * 11 }));
	assert.equal(coverageFromHits(sparse, 600)?.share, 1);
	assert.equal(coverageLabel(0.72), "72% of the video");
	assert.equal(coverageLabel(0.9), "Whole video");
});

test("the SQL measure cuts time the same way as the browser's", () => {
	const sql = schemaFunction("search_file_coverage");
	assert.match(sql, /least\(30\.0, greatest\(16\.0, l\.seconds \/ 20\.0\)\)/);
	assert.match(sql, /grouping sets/);
	const grants = schemaPrivileges("search_file_coverage");
	assert.match(grants, /^GRANT ALL ON FUNCTION [^\n]* TO "service_role";$/m);
	assert.doesNotMatch(grants, /\b(anon|authenticated)\b/);
});

test("fusion keeps a covering matcher from chaining the file, and ranks it like the rest", () => {
	const hit = (source: MatchSource, t0: number, snippet: string) => ({
		provider: "Campaign",
		fileId: "f",
		t0,
		t1: t0 + 4,
		source,
		score: 0.6,
		snippet,
	});
	const raw = [
		...Array.from({ length: 150 }, (_, i) => hit("entity", i * 4, "logo: zoom")),
		hit("transcript", 100, "said zoom"),
		hit("transcript", 400, "said zoom again"),
	];
	assert.equal(fuseHits(raw).length, 1, "with no reading a file is clustered as before");
	const coverage = new Map([
		[
			"Campaign::f",
			{ durationSec: 3600, share: 0.97, bySource: { entity: { share: 0.97, t0: 0, t1: 3500 } } },
		],
	]);
	const split = fuseHits(raw, { coverage });
	assert.deepEqual(
		split.map((m) => [m.t0, m.t1, m.matchedOn.join(), m.standing === true, m.coverage]),
		[
			// The span comes from the reading, not the capped hits; 0.6 spoken outweighs 0.48 tagged.
			[100, 104, "transcript", false, undefined],
			[400, 404, "transcript", false, undefined],
			[0, 3500, "entity", true, 0.97],
		],
	);
});

test("a covering row ranks by score, so a strong one comes first", () => {
	const ranges = momentRanges([
		{ t0: 0, t1: 3600, source: "entity", score: 4, snippet: "logo: zoom", standing: true, coverage: 0.97 },
		{ t0: 100, t1: 101, source: "transcript", score: 1, snippet: "said zoom" },
		{ t0: 500, t1: 501, source: "transcript", score: 1, snippet: "again" },
		{ t0: 3650, t1: 3650, source: "entity", score: 0.5, standing: true, coverage: 0.97 },
	]);
	assert.deepEqual(
		ranges.map((r) => [r.t0, r.t1, r.standing === true, r.coverage]),
		[
			[0, 3650, true, 0.97],
			[100, 101, false, undefined],
			[500, 501, false, undefined],
		],
	);
	const marked = markStandingHits(
		Array.from({ length: 150 }, (_, i) => ({ t0: i * 4, t1: i * 4 + 4, source: "caption" as const })),
		600,
	);
	assert.equal(marked.every((h) => (h as { standing?: boolean }).standing === true), true);
	assert.equal((markStandingHits([{ t0: 0, t1: 4, source: "caption" as const }], null)[0] as { standing?: boolean }).standing, undefined);
});

test("files filter to mostly the query or merely containing it", () => {
	const rows = [{ coverage: 0.6 }, { coverage: 0.2 }, {}, { coverage: 0.98 }, { coverage: 0.5 }];
	assert.deepEqual(filterByFileMatch(rows, "mostly"), [{ coverage: 0.98 }, { coverage: 0.6 }, { coverage: 0.5 }]);
	assert.deepEqual(filterByFileMatch(rows, "contains"), [{ coverage: 0.2 }, {}]);
	assert.equal(fileMatchArg("mostly"), "mostly");
	assert.equal(fileMatchArg("everything"), undefined);
});

test("tags count toward coverage only when they hold the whole phrase", () => {
	assert.deepEqual(coverageTagTerms(["computer", "screen"], false), ["computer screen"]);
	assert.ok(coverageTagTerms(["zoom"], false).includes("zoom"));
	assert.ok(coverageTagTerms(["dogs"], false).includes("dog"), "a single word keeps its singular and COCO label");
	assert.ok(coverageTagTerms(["factory", "tour"], true).includes("tour"), "or means either word");
	assert.deepEqual(coverageTagTerms([], false), []);
});

test("a phrase with no full match falls back to its words, unless it was written as syntax", () => {
	assert.deepEqual(anyWordTerms("factory tour footage"), ["factory", "tour"]);
	assert.deepEqual(anyWordTerms("factory footage"), [], "footage is an intent word, so this already searched factory");
	assert.deepEqual(anyWordTerms("a computer screen showing a document"), ["computer", "screen", "document"]);
	assert.deepEqual(anyWordTerms("factory"), []);
	assert.deepEqual(anyWordTerms('"factory tour"'), []);
	assert.deepEqual(anyWordTerms("factory or tour"), []);
	assert.deepEqual(anyWordTerms("factory -tour"), []);
	assert.deepEqual(anyWordTerms("find the factory"), [], "the intent words leave one word, already searched");
});

test("look-alike windows under the floor are dropped, and the floor sits between what was measured", () => {
	const hits = visualFileHits([
		{ t0: 252, t1: 256, score: 0.272 },
		{ t0: 5, t1: 6, score: 0.23 },
		// CLIP gives footage that does not show the thing about this much.
		{ t0: 1624, t1: 1628, score: 0.229 },
		{ t0: 1, t1: 2, score: -0.019 },
		{ t0: 9, t1: 10 },
	]);
	assert.deepEqual(
		hits.map((h) => [h.t0, h.score]),
		[
			[252, 0.272],
			[5, 0.23],
			[9, undefined],
		],
	);
	assert.deepEqual(visualFileHits(null), []);
	assert.equal(VISUAL_MIN_SCORE, CLIP_MIN_SCORE, "one floor for CLIP scores, local files and cloud files alike");
});

test("a vision job the box finished inside the wait hands its hits back", () => {
	const route = readFileSync("app/api/source-vision/search/route.ts", "utf8");
	assert.match(route, /const hits = !jobId && Array\.isArray\(answer\.hits\) \? answer\.hits : null;/);
	assert.match(route, /status: jobId \? "running" : hits \? "done" : "error"/);
	assert.match(route, /hits: hits \?\? \[\]/);
	const client = readFileSync("packages/actioneditor-editor/services/file-moment-search.ts", "utf8");
	assert.match(client, /const found = absorbFlatLookAlikes\(\[\.\.\.listed, \.\.\.visualFileHits\(body\.hits\)\]\);/);
});

test("a view stays inside the file", () => {
	assert.deepEqual(clampView(0, 10, 100), { from: 0, to: 10 });
	assert.deepEqual(clampView(100, 10, 100), { from: 90, to: 100 });
	assert.deepEqual(clampView(50, 500, 100), { from: 0, to: 100 });
});

test("the transcript's own selection and Clip all still work without the new props", () => {
	const pane = read("packages/actioneditor-editor/editor/SyncedTranscriptPane.tsx");
	assert.match(pane, /fullVideo: true/);
	assert.match(pane, /selectionAfterDoubleClick/);
	assert.match(pane, /if \(!report\) return;/, "no listener, no report");
	assert.match(pane, /if \(hadRange\.current\)/, "and a pane alone is not cleared from outside");
});

test("every clip from the preview goes through one function, with an array of ideas", () => {
	const dialog = read("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.equal(dialog.split("/api/pipeline-apply-clip-ideas").length, 2, "one call site");
	assert.match(dialog, /ideas: ranges\.map\(/);
	assert.match(dialog, /isFullVideo: range\.fullVideo === true/);
});

test("the previewer does not call the route for a Local file or a guest", () => {
	const hook = read("packages/actioneditor-editor/editor/use-vision-details.ts");
	const local = hook.indexOf("localVisionSource(fileId)");
	const route = hook.indexOf("fetch(`/api/source-vision/details");
	assert.ok(local > 0 && local < route, "a Local file reads this browser first");
	assert.match(hook, /!isLocal && !getEditorHost\(\)\.libraries\.account/);
});

const at = (x: number, y = 10, size = 40) => ({ x, y, width: size, height: size });

test("a box slides between neighbouring stills and matches the nearest subject", () => {
	const stills = groupStills([
		{ tSec: 4, box: at(10) },
		{ tSec: 4, box: at(500) },
		{ tSec: 8, box: at(30) },
		{ tSec: 8, box: at(520) },
	]);
	assert.deepEqual(boxesAtTime(stills, 6, 4).map((b) => b.box.x), [20, 510]);
	assert.deepEqual(boxesAtTime(stills, 4, 4).map((b) => b.box.x), [10, 500]);
});

test("a cut does not slide: an unmatched box holds to halfway, then the new one shows", () => {
	const stills = groupStills([
		{ tSec: 4, box: at(10) },
		{ tSec: 8, box: at(900) },
	]);
	assert.deepEqual(boxesAtTime(stills, 5, 4).map((b) => b.box.x), [10]);
	assert.deepEqual(boxesAtTime(stills, 7, 4).map((b) => b.box.x), [900]);
});

test("stills with a gap do not slide, and a time far from any shows nothing", () => {
	const stills = groupStills([
		{ tSec: 4, box: at(10) },
		{ tSec: 20, box: at(20) },
	]);
	assert.deepEqual(boxesAtTime(stills, 5, 4).map((b) => b.box.x), [10]);
	assert.equal(boxesAtTime(stills, 12, 4).length, 0);
	assert.equal(boxesAtTime(stills, 40, 4).length, 0);
});

test("different labels never match", () => {
	const a = [{ tSec: 0, label: "cup", box: at(10) }];
	const b = [{ tSec: 4, label: "person", box: at(10) }];
	assert.equal(matchBoxes(a, b).length, 0);
});

test("a followed subject's path grows both ways, and after a long loss only its own place takes it back", () => {
	const stills = groupStills([
		{ tSec: 0, box: at(0) },
		{ tSec: 0, box: at(800) },
		{ tSec: 4, box: at(20) },
		{ tSec: 4, box: at(800) },
		{ tSec: 8, box: at(40) },
		{ tSec: 8, box: at(800) },
		{ tSec: 60, box: at(700) },
		{ tSec: 100, box: at(45) },
		{ tSec: 100, box: at(800) },
	]);
	const path = extendPath([{ t: 4, box: at(20) }], stills);
	assert.deepEqual(path.map((p) => [p.t, p.box.x]), [[0, 0], [4, 20], [8, 40], [100, 45]]);
	assert.equal(boxOnPath(path, 2)?.x, 10);
	assert.equal(boxOnPath(path, 200)?.x, 45);
});

test("a corner thumbnail after a layout change does not take a followed person", () => {
	const left = { x: 260, y: 280, width: 115, height: 115 };
	const thumb = { x: 1150, y: 22, width: 37, height: 37 };
	const stills = groupStills([
		{ tSec: 1448, box: left },
		{ tSec: 1452, box: thumb },
		{ tSec: 1480, box: thumb },
		{ tSec: 2460, box: { ...left, x: 270 } },
		{ tSec: 2460, box: { ...left, x: 910 } },
	]);
	const path = extendPath([{ t: 1448, box: left }], stills);
	assert.deepEqual(path.map((p) => [p.t, p.box.x]), [[1448, 260], [2460, 270]]);
	assert.ok(boxOnPath(path, 1800)!.x < 270, "the window stays put while the person is gone");
});

test("the window is the largest of the target's shape, for any source to any target", () => {
	const wide = { width: 1920, height: 1080 };
	const tall = { width: 1080, height: 1920 };
	assert.deepEqual(cropWindow(wide, tall), { width: 607.5, height: 1080 });
	assert.deepEqual(cropWindow(tall, wide), { width: 1080, height: 607.5 });
	assert.deepEqual(cropWindow(tall, { width: 1, height: 1 }), { width: 1080, height: 1080 });
	assert.deepEqual(cropWindow(wide, { width: 1, height: 1 }), { width: 1080, height: 1080 });
	assert.equal(sameShape(wide, { width: 1280, height: 720 }), true);
	assert.equal(sameShape(wide, tall), false);
});

test("the window stays in the frame and puts a face above the middle", () => {
	const frame = { width: 1080, height: 1920 };
	const target = { width: 1920, height: 1080 };
	const high = cropAround(at(500, 5), frame, target, true);
	assert.equal(high.y, 0);
	const low = cropAround(at(500, 1900), frame, target, true);
	assert.equal(low.y + low.height, 1920);
	const mid = cropAround(at(500, 900), frame, target, true);
	assert.ok(920 - mid.y < mid.height / 2, "the face is above the window's middle");
});

test("choices name each person left to right, offer all of them when they fit, and count what is cut", () => {
	const frame = { width: 1920, height: 1080 };
	const base = { frame, t: 8, objects: [], nearFaces: [], nearObjects: [] };
	const faces = [{ tSec: 8, box: at(1500) }, { tSec: 8, box: at(100) }];
	const vertical = reframeOptions({ ...base, target: { width: 1080, height: 1920 }, faces, text: [] });
	assert.deepEqual(vertical.options.map((o) => o.choice.label).slice(0, 2), ["Follow the person on the left", "Follow the person on the right"]);
	assert.equal(vertical.facesTooWide, true);
	assert.equal(vertical.options.some((o) => o.choice.id === "all-faces"), false);

	const close = [{ tSec: 8, box: at(900) }, { tSec: 8, box: at(1000) }];
	const text = [{ tSec: 8, tEndSec: 10, text: "far", score: 1, box: at(10) }];
	const together = reframeOptions({ ...base, target: { width: 1080, height: 1080 }, faces: close, text });
	const all = together.options.find((o) => o.choice.id === "all-faces");
	assert.ok(all);
	assert.equal(all.textCut, 1);
	assert.equal(together.options.at(-1)?.choice.mode, "fit");
});

test("the same shape offers only the whole picture", () => {
	const frame = { width: 1920, height: 1080 };
	const out = reframeOptions({ frame, target: { width: 1280, height: 720 }, t: 0, faces: [{ tSec: 0, box: at(10) }], objects: [], text: [], nearFaces: [], nearObjects: [] });
	assert.deepEqual(out.options.map((o) => o.choice.id), ["same"]);
});

test("no face still offers objects and a person box, then the centre and a fit", () => {
	const frame = { width: 1920, height: 1080 };
	const out = reframeOptions({
		frame,
		target: { width: 1080, height: 1920 },
		t: 0,
		faces: [],
		objects: [{ tSec: 0, label: "person", score: 0.9, box: at(100) }, { tSec: 0, label: "cup", score: 0.8, box: at(900) }],
		text: [],
		nearFaces: [],
		nearObjects: [],
	});
	assert.deepEqual(out.options.map((o) => o.choice.id), ["object-person", "object-cup", "center", "fit"]);
});

test("custom sizes, scale and bars", () => {
	assert.deepEqual(parseCustomSize("800", "1000"), { width: 800, height: 1000 });
	assert.equal(parseCustomSize("0", "1000"), null);
	assert.equal(parseCustomSize("800.5", "1000"), null);
	assert.equal(parseCustomSize("800", "99999"), null);
	const frame = { width: 1280, height: 720 };
	const scale = reframeScale(frame, frame, { width: 1080, height: 1920 });
	assert.deepEqual(scale.crop, { width: 405, height: 720 });
	assert.ok(Math.abs(scale.upscale - 2.667) < 0.01);
	const bars = fitBars(frame, { width: 1080, height: 1920 });
	assert.equal(bars.side, "top and bottom");
	assert.ok(Math.abs(bars.share - 0.684) < 0.01);
});

test("the appearance reader asks for no embedding", () => {
	assert.equal(APPEARANCE_COLUMNS.includes("embedding"), false);
});

test("following from a time on a still counts that still as found", () => {
	const frame = { width: 1920, height: 1080 };
	const nearFaces = [0, 4, 8].map((tSec) => ({ tSec, box: at(100) }));
	const out = reframeOptions({ frame, target: { width: 1080, height: 1920 }, t: 4, faces: [nearFaces[1]], objects: [], text: [], nearFaces, nearObjects: [] });
	assert.equal(out.options[0].held, 1);
});
