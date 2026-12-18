/**
 * Media search fusion: hits from several matchers that land close together in
 * one file become one moment, and agreement between matchers outranks any one
 * matcher's confidence.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AGREEMENT_BONUS,
	CLUSTER_WINDOW_SEC,
	cutJointly,
	DEFAULT_LIMIT,
	fuseHits,
	MAX_LIMIT,
	rankFiles,
	rescoreRanks,
	SOURCE_WEIGHT,
	tokenizeQuery,
} from "../lib/media/search/fuse";
import {
	type MatchSource,
	type RawHit,
	reachableKeyOf,
	sourceForProvider,
} from "../lib/media/search/types";

function hit(
	source: MatchSource,
	t0: number,
	t1: number,
	score: number,
	extra: Partial<RawHit> = {},
): RawHit {
	return {
		provider: "HighLevel",
		fileId: "f1",
		t0,
		t1,
		source,
		score,
		snippet: `${source} at ${t0}`,
		...extra,
	};
}

const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test("the weights and window are the ones the plan names", () => {
	assert.deepEqual(SOURCE_WEIGHT, {
		name: 1,
		transcript: 1,
		caption: 0.9,
		ocr: 0.8,
		entity: 0.8,
		visual: 0.7,
		// A card that means what was searched for (lib/cards/meaning.ts).
		meaning: 0.75,
		object: 0.5,
	});
	assert.equal(CLUSTER_WINDOW_SEC, 3);
	assert.equal(AGREEMENT_BONUS, 0.35);
	assert.equal(DEFAULT_LIMIT, 50);
	assert.equal(MAX_LIMIT, 200);
});

test("hits within the window of a cluster's end join it; beyond it they start a new one", () => {
	const moments = fuseHits([
		hit("transcript", 10, 12, 0.9),
		// Starts 3 s after the cluster ends: joins and extends it to 16.
		hit("caption", 15, 16, 0.5),
		// Starts 3.5 s after 16: a moment of its own.
		hit("ocr", 19.5, 20, 0.5),
	]);
	assert.equal(moments.length, 2);
	const first = moments.find((m) => m.t0 === 10);
	assert.ok(first);
	assert.equal(first.t1, 16);
	assert.deepEqual(first.matchedOn, ["transcript", "caption"]);
	const second = moments.find((m) => m.t0 === 19.5);
	assert.ok(second);
	assert.equal(second.t1, 20);
	assert.deepEqual(second.matchedOn, ["ocr"]);
});

test("a cluster's end grows as hits join, so a chain of close hits stays one moment", () => {
	const moments = fuseHits([
		hit("transcript", 0, 1, 1),
		hit("transcript", 3.5, 4, 1),
		hit("transcript", 6.5, 7, 1),
		hit("transcript", 9.9, 11, 1),
	]);
	assert.equal(moments.length, 1);
	assert.equal(moments[0].t0, 0);
	assert.equal(moments[0].t1, 11);
});

test("hits in different files never share a moment, even at the same time", () => {
	const moments = fuseHits([
		hit("transcript", 5, 6, 1),
		hit("caption", 5, 6, 1, { fileId: "f2" }),
		hit("caption", 5, 6, 1, { provider: "SharedStorage" }),
	]);
	assert.equal(moments.length, 3);
	for (const moment of moments) assert.equal(moment.matchedOn.length, 1);
});

test("the window is configurable", () => {
	const raw = [hit("transcript", 0, 1, 1), hit("caption", 2, 3, 1)];
	assert.equal(fuseHits(raw, { windowSec: 0.5 }).length, 2);
	assert.equal(fuseHits(raw, { windowSec: 1 }).length, 1);
	assert.equal(fuseHits(raw, { windowSec: Number.NaN }).length, 1, "a bad window falls back to the default");
});

test("two sources agreeing outrank one confident source", () => {
	const moments = fuseHits([
		hit("transcript", 0, 2, 1, { fileId: "lonely" }),
		hit("transcript", 30, 32, 0.6, { fileId: "agreed" }),
		hit("caption", 31, 31, 0.6, { fileId: "agreed" }),
	]);
	assert.equal(moments[0].fileId, "agreed");
	assert.ok(close(moments[0].score, 0.6 + 0.9 * 0.6 + AGREEMENT_BONUS));
	assert.equal(moments[1].fileId, "lonely");
	assert.ok(close(moments[1].score, 1));
});

test("each source counts once per moment, at its best score", () => {
	const [moment] = fuseHits([
		hit("transcript", 0, 1, 0.4),
		hit("transcript", 1, 2, 0.8),
		hit("transcript", 2, 3, 0.6),
	]);
	assert.ok(close(moment.score, 0.8), "no bonus for the same source agreeing with itself");
	assert.deepEqual(moment.matchedOn, ["transcript"]);
});

test("matchedOn runs by weight, ties in the plan's order", () => {
	const sources: MatchSource[] = [
		"object",
		"visual",
		"name",
		"entity",
		"ocr",
		"caption",
		"transcript",
	];
	const [moment] = fuseHits(sources.map((s, i) => hit(s, i * 0.1, i * 0.1, 0.5)));
	assert.deepEqual(moment.matchedOn, [
		"transcript",
		"name",
		"caption",
		"ocr",
		"entity",
		"visual",
		"object",
	]);
	assert.ok(
		close(moment.score, 0.5 * (1 + 1 + 0.9 + 0.8 + 0.8 + 0.7 + 0.5) + AGREEMENT_BONUS * 6),
	);
});

test("the snippet comes from the strongest source, ties in the plan's order", () => {
	// weight × score: caption 0.81 beats transcript 0.5.
	let [moment] = fuseHits([
		hit("transcript", 0, 1, 0.5, { snippet: "spoken" }),
		hit("caption", 0, 1, 0.9, { snippet: "seen" }),
	]);
	assert.equal(moment.snippet, "seen");

	// transcript 1 × 0.9 ties caption 0.9 × 1: transcript wins.
	[moment] = fuseHits([
		hit("caption", 0, 1, 1, { snippet: "seen" }),
		hit("transcript", 0, 1, 0.9, { snippet: "spoken" }),
	]);
	assert.equal(moment.snippet, "spoken");

	// ocr and entity weigh the same: ocr wins.
	[moment] = fuseHits([
		hit("entity", 0, 1, 0.5, { snippet: "a logo" }),
		hit("ocr", 0, 1, 0.5, { snippet: "on-screen words" }),
	]);
	assert.equal(moment.snippet, "on-screen words");

	// name is last among equals.
	[moment] = fuseHits([
		hit("name", 0, 0, 1, { snippet: "file.mp4" }),
		hit("transcript", 0, 1, 1, { snippet: "spoken" }),
	]);
	assert.equal(moment.snippet, "spoken");

	// A strongest source with nothing to show gives way to the next.
	[moment] = fuseHits([
		hit("transcript", 0, 1, 1, { snippet: "" }),
		hit("ocr", 0, 1, 0.2, { snippet: "words" }),
	]);
	assert.equal(moment.snippet, "words");
});

test("a moment carries the still of its caption or visual hit", () => {
	let [moment] = fuseHits([
		hit("transcript", 0, 1, 1),
		hit("caption", 0.5, 0.5, 0.7, { stillUrl: "https://example.test/cap.jpg" }),
	]);
	assert.equal(moment.stillUrl, "https://example.test/cap.jpg");

	[moment] = fuseHits([
		hit("visual", 0, 1, 0.9, { stillUrl: "https://example.test/vis.jpg" }),
		hit("caption", 0.5, 0.5, 0.2, { stillUrl: "https://example.test/cap.jpg" }),
	]);
	assert.equal(moment.stillUrl, "https://example.test/vis.jpg", "the stronger hit's still");

	[moment] = fuseHits([
		hit("ocr", 0, 1, 1, { stillUrl: "https://example.test/ocr.jpg" }),
		hit("caption", 0.5, 0.5, 0.1, { stillUrl: "https://example.test/cap.jpg" }),
	]);
	assert.equal(moment.stillUrl, "https://example.test/cap.jpg", "caption and visual stills come first");

	[moment] = fuseHits([hit("transcript", 0, 1, 1)]);
	assert.equal(moment.stillUrl, null);
});

test("names fill in the file's display data, else the file id stands in", () => {
	const names = new Map([
		[
			reachableKeyOf("HighLevel", "f1"),
			{ name: "Interview.mp4", sourceId: "conn-1", url: "https://example.test/i.mp4" },
		],
	]);
	const moments = fuseHits(
		[hit("transcript", 0, 1, 1), hit("transcript", 0, 1, 0.5, { fileId: "f2" })],
		{ names },
	);
	const named = moments.find((m) => m.fileId === "f1");
	assert.equal(named?.name, "Interview.mp4");
	assert.equal(named?.sourceId, "conn-1");
	assert.equal(named?.url, "https://example.test/i.mp4");
	const bare = moments.find((m) => m.fileId === "f2");
	assert.equal(bare?.name, "f2");
	assert.equal(bare?.sourceId, "");
	assert.equal(bare?.url, null);
});

test("moments sort by score, then start, then file id", () => {
	const moments = fuseHits([
		hit("transcript", 20, 21, 0.5, { fileId: "b" }),
		hit("transcript", 20, 21, 0.5, { fileId: "a" }),
		hit("transcript", 10, 11, 0.5, { fileId: "c" }),
		hit("transcript", 40, 41, 0.9, { fileId: "d" }),
	]);
	assert.deepEqual(
		moments.map((m) => m.fileId),
		["d", "c", "a", "b"],
	);
});

test("limit defaults to 50 and stops at 200", () => {
	const many = Array.from({ length: 300 }, (_, i) =>
		hit("transcript", i * 10, i * 10 + 1, 0.5),
	);
	assert.equal(fuseHits(many).length, DEFAULT_LIMIT);
	assert.equal(fuseHits(many, { limit: 10 }).length, 10);
	assert.equal(fuseHits(many, { limit: 1000 }).length, MAX_LIMIT);
	assert.equal(fuseHits(many, { limit: 0 }).length, 1);
	assert.equal(fuseHits(many, { limit: Number.NaN }).length, DEFAULT_LIMIT);
});

test("non-finite times are dropped and an end before the start is corrected", () => {
	const moments = fuseHits([
		hit("transcript", Number.NaN, 1, 1),
		hit("transcript", 0, Number.POSITIVE_INFINITY, 1),
		hit("transcript", Number.NEGATIVE_INFINITY, 2, 1),
		hit("caption", 50, 40, 0.5),
	]);
	assert.equal(moments.length, 1);
	assert.equal(moments[0].t0, 50);
	assert.equal(moments[0].t1, 50);
});

test("malformed hits are skipped and scores are kept in 0..1", () => {
	const moments = fuseHits([
		hit("transcript", 0, 1, 1, { fileId: "" }),
		hit("bogus" as MatchSource, 0, 1, 1),
		hit("caption", 100, 101, 7, { fileId: "loud" }),
		hit("caption", 200, 201, Number.NaN, { fileId: "silent" }),
	]);
	assert.deepEqual(
		moments.map((m) => m.fileId),
		["loud", "silent"],
	);
	assert.ok(close(moments[0].score, 0.9), "a score above 1 counts as 1");
	assert.equal(moments[1].score, 0, "a non-finite score counts as 0");
});

test("rankFiles counts moments per file and keeps the best", () => {
	const moments = fuseHits([
		hit("transcript", 0, 1, 0.4, { fileId: "a" }),
		hit("transcript", 50, 51, 0.9, { fileId: "a" }),
		hit("transcript", 100, 101, 0.6, { fileId: "a" }),
		hit("caption", 0, 1, 0.9, { fileId: "b" }),
		hit("transcript", 0, 1, 0.3, { provider: "Campaign", fileId: "c" }),
	]);
	const files = rankFiles(moments);
	assert.deepEqual(
		[...files.keys()],
		[reachableKeyOf("HighLevel", "a"), reachableKeyOf("HighLevel", "b"), reachableKeyOf("Campaign", "c")],
		"best file first",
	);
	const a = files.get(reachableKeyOf("HighLevel", "a"));
	assert.equal(a?.count, 3);
	assert.ok(close(a?.score ?? 0, 0.9));
	assert.equal(a?.best.t0, 50);
	assert.equal(files.get(reachableKeyOf("HighLevel", "b"))?.count, 1);
	assert.equal(files.get(reachableKeyOf("Campaign", "c"))?.count, 1);
	assert.equal(rankFiles([]).size, 0);
});

test("rankFiles breaks a score tie by how many moments a file has", () => {
	const files = rankFiles(
		fuseHits([
			hit("transcript", 0, 1, 0.5, { fileId: "one" }),
			hit("transcript", 0, 1, 0.5, { fileId: "two" }),
			hit("transcript", 60, 61, 0.2, { fileId: "two" }),
		]),
	);
	assert.deepEqual([...files.keys()], [reachableKeyOf("HighLevel", "two"), reachableKeyOf("HighLevel", "one")]);
});

test("rescoreRanks scores the parts of a rank / best matcher against their joint best, so the top hit is the one with the best rank", () => {
	// Two reads of captions (records for one file, rows for another): each scored its own best at 1.
	const records = hit("caption", 0, 1, 1, { fileId: "a", ranked: { rank: 0.1, scale: 1 } });
	const recordsLow = hit("caption", 9, 10, 0.5, { fileId: "a", ranked: { rank: 0.05, scale: 1 } });
	const rows = hit("caption", 0, 1, 1, { fileId: "b", ranked: { rank: 0.4, scale: 1 } });
	// On-screen lines scale their share by the line's confidence; one read with no rank above 0 scored 0.5 × scale.
	const ocrRows = hit("ocr", 0, 1, 0.8, { fileId: "b", ranked: { rank: 0.2, scale: 0.8 } });
	const ocrRecords = hit("ocr", 5, 6, 1, { fileId: "a", ranked: { rank: 0.1, scale: 1 } });
	const transcript = hit("transcript", 0, 1, 0.7, { fileId: "a" });
	const out = rescoreRanks([records, recordsLow, rows, ocrRows, ocrRecords, transcript]);
	assert.deepEqual(
		out.map((h) => h.score),
		[0.25, 0.125, 1, 0.8, 0.5, 0.7],
	);
	assert.equal(out[2], rows, "a hit whose score holds is the same object");
	assert.equal(out[5], transcript, "a hit with no rank is left as it is");
	assert.notEqual(out[0], records, "a hit scored again is a copy");
	assert.equal(records.score, 1, "the hit handed in is not changed");
	// The fused order follows the ranks across both parts: before, the two captions tied at the top.
	const before = fuseHits([records, rows], { windowSec: 0 });
	assert.equal(before[0].score, before[1].score);
	const after = fuseHits(rescoreRanks([records, rows]), { windowSec: 0 });
	assert.equal(after[0].fileId, "b");
	assert.ok(after[0].score > after[1].score);
	// No rank above 0 anywhere: 0.5 × scale, as each matcher scores it.
	assert.deepEqual(
		rescoreRanks([hit("ocr", 0, 1, 0.3, { ranked: { rank: 0, scale: 0.6 } })]).map((h) => h.score),
		[0.3],
	);
	assert.deepEqual(rescoreRanks([]), []);
});

test("cutJointly keeps what one read of every file keeps: per matcher its cap by its own order, then time, then file", () => {
	// One read of every file: 7 captions ranked 0.70, 0.65 … 0.40 across files a and b, cut at 4.
	const all = [0.7, 0.65, 0.6, 0.55, 0.5, 0.45, 0.4].map((rank, i) =>
		hit("caption", i, i + 1, 0, { fileId: i % 2 === 0 ? "a" : "b", ranked: { rank, scale: 1 } }),
	);
	const cuts = [
		{ sources: ["caption"] as MatchSource[], max: 4, by: "rank" as const },
		{ sources: ["object", "entity"] as MatchSource[], max: 3, by: "score" as const },
	];
	const one = [...all].sort((x, y) => (y.ranked?.rank ?? 0) - (x.ranked?.rank ?? 0)).slice(0, 4);
	// Read in parts, each part keeps its own best 4: file a's four and file b's three, seven together.
	const partA = all.filter((h) => h.fileId === "a");
	const partB = all.filter((h) => h.fileId === "b");
	const transcript = hit("transcript", 0, 1, 0.9, { fileId: "a" });
	const unranked = hit("caption", 30, 31, 0.2, { fileId: "b" });
	const given = [...partA, transcript, ...partB, unranked];
	const out = cutJointly(given, cuts);
	assert.deepEqual(
		out.hits.filter((h) => h.source === "caption" && h.ranked).map((h) => h.ranked?.rank),
		[0.7, 0.6, 0.65, 0.55],
		"the four best ranks, in the order handed in (file a's part, then file b's)",
	);
	assert.deepEqual(new Set(out.hits.filter((h) => h.ranked)), new Set(one), "the same objects one read keeps");
	assert.equal(out.left, 3);
	assert.ok(out.hits.includes(transcript), "a matcher with no cut is kept whole");
	assert.ok(out.hits.includes(unranked), "a hit a rank cut cannot place is kept");
	assert.deepEqual(out.hits.map((h) => given.indexOf(h)), [...out.hits.map((h) => given.indexOf(h))].sort((x, y) => x - y), "the order handed in");

	// Equal ranks: the earlier time first, then the file, as `order by rank desc, t_sec`.
	const tie = [
		hit("ocr", 5, 6, 0, { fileId: "b", ranked: { rank: 0.3, scale: 1 } }),
		hit("ocr", 5, 6, 0, { fileId: "a", ranked: { rank: 0.3, scale: 1 } }),
		hit("ocr", 2, 3, 0, { fileId: "c", ranked: { rank: 0.3, scale: 1 } }),
	];
	const tieCut = cutJointly(tie, [{ sources: ["ocr"], max: 2, by: "rank" }]);
	assert.deepEqual(
		tieCut.hits.map((h) => h.fileId),
		["a", "c"],
	);

	// Objects and names share one cut by score (search_tags), whatever part they came from.
	const tags = [
		hit("object", 1, 1, 0.9, { fileId: "a" }),
		hit("entity", 2, 2, 0.5, { fileId: "b" }),
		hit("object", 3, 3, 0.7, { fileId: "b" }),
		hit("entity", 4, 4, 0.8, { fileId: "a" }),
		hit("object", 0, 0, 0.5, { fileId: "a" }),
	];
	const tagCut = cutJointly(tags, cuts);
	assert.deepEqual(
		tagCut.hits.map((h) => h.score),
		[0.9, 0.7, 0.8],
	);
	assert.equal(tagCut.left, 2);

	// Under every cap: the hits as handed in, a new list.
	const few = [hit("caption", 0, 1, 1, { ranked: { rank: 0.2, scale: 1 } }), hit("object", 0, 0, 0.4)];
	const kept = cutJointly(few, cuts);
	assert.deepEqual(kept.hits, few);
	assert.notEqual(kept.hits, few);
	assert.equal(kept.left, 0);
});

test("tokenizeQuery keeps the words worth matching", () => {
	assert.deepEqual(
		tokenizeQuery("The CEO's pitch, on-stage: 3D logos & the Q4 numbers!"),
		["ceo's", "pitch", "stage", "3d", "logos", "q4", "numbers"],
	);
	assert.deepEqual(tokenizeQuery("where he says “don’t stop” about it"), ["says", "don't", "stop"]);
	assert.deepEqual(tokenizeQuery("'quoted' words, words"), ["quoted", "words"]);
	assert.deepEqual(tokenizeQuery("a I x"), []);
	assert.deepEqual(tokenizeQuery("Café crème"), ["café", "crème"]);
	assert.deepEqual(tokenizeQuery(""), []);
});

test("sourceForProvider maps the accordion providers", () => {
	assert.equal(sourceForProvider("HighLevel"), "ghl");
	assert.equal(sourceForProvider("Local"), "local");
	assert.equal(sourceForProvider("SharedStorage"), "shared");
	assert.equal(sourceForProvider("IncludedStorage"), "shared");
	assert.equal(reachableKeyOf("HighLevel", "f1"), "HighLevel::f1");
});
