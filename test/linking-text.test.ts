/**
 * The shared text module (lib/linking/text.ts): its rules, and that the old
 * entry points are the same functions and not copies.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { contentWords as linkContentWords, cosine as linkCosine } from "../lib/clip/links/score";
import { cosine, jaccard } from "../lib/linking/similarity";
import { clusterByGap, notNear, shareOfLonger, shareOfShorter, sharedLength } from "../lib/linking/spans";
import { cosineSimilarity } from "../lib/source/vision/math";
import { withoutNearby } from "../packages/actioneditor-editor/editor/MomentList";
import {
	asciiKey,
	bareWord,
	CAPTION_STOPWORDS,
	captionWords,
	typedWords,
	CONTENT_STOPWORDS,
	contentWords,
	foldApostrophes,
	QUERY_STOPWORDS,
	queryWords,
	singularForms,
	stem,
	wordKey,
} from "../lib/linking/text";
import { tokenizeQuery } from "../lib/media/search/fuse";

test("query words: light, in order, once each", () => {
	assert.deepEqual(queryWords("The Factory’s tour, the factory tour!"), ["factory's", "tour", "factory"]);
	assert.deepEqual(queryWords("a I é 9"), []);
	assert.deepEqual(queryWords("café 4K"), ["café", "4k"]);
	assert.deepEqual(queryWords(undefined as never), []);
	assert.ok(QUERY_STOPWORDS.has("the") && !QUERY_STOPWORDS.has("people"));
});

test("content words: filler dropped, stemmed, repeats kept", () => {
	assert.deepEqual(contentWords("Payments and the payment, building companies"), ["payment", "payment", "build", "company"]);
	assert.deepEqual(contentWords("people talking about things"), []);
	// A four-letter plural keeps its "s" (the stem needs five letters), so
	// "cars" does not meet "car" today. Kept as it was; the merge of the two
	// profiles (step 6 of the plan) is where that changes.
	assert.deepEqual(contentWords("$60 for 2 cars"), ["$60", "cars"]);
	assert.deepEqual(contentWords(null), []);
	assert.ok(CONTENT_STOPWORDS.has("people"));
});

test("stem and singular forms", () => {
	assert.equal(stem("building"), "build");
	assert.equal(stem("bring"), "bring");
	assert.equal(stem("companies"), "company");
	assert.equal(stem("boxes"), "box");
	assert.equal(stem("glass"), "glass");
	assert.equal(stem("priced"), "pric");
	assert.deepEqual(singularForms("puppies"), ["puppies", "puppy", "puppi", "puppie", "puppy"]);
	assert.deepEqual(singularForms("car"), ["car"]);
});

test("word keys", () => {
	assert.equal(foldApostrophes("don’t"), "don't");
	assert.equal(wordKey("“Don’t!”"), "don't");
	assert.equal(bareWord("(co-op),"), "co-op");
	assert.equal(wordKey("co-op"), "coop");
});

test("spans: shared time, and its share of the shorter and of the longer", () => {
	const a = { t0: 0, t1: 30 };
	assert.equal(sharedLength(a, { t0: 20, t1: 60 }), 10);
	assert.equal(sharedLength(a, { t0: 30, t1: 60 }), 0);
	assert.equal(shareOfShorter(a, { t0: 10, t1: 20 }), 1);
	assert.equal(shareOfLonger(a, { t0: 10, t1: 20 }), 10 / 30);
	assert.equal(shareOfShorter(a, { t0: 40, t1: 50 }), 0);
	assert.equal(shareOfShorter(a, { t0: 5, t1: 5 }), 0);
	assert.equal(shareOfLonger({ t0: 5, t1: 5 }, { t0: 5, t1: 5 }), 0);
});

test("groups by gap: the latest end counts, and touching decides the edge", () => {
	const spans = [
		{ t0: 0, t1: 30 },
		{ t0: 5, t1: 8 },
		{ t0: 39, t1: 40 },
		{ t0: 50, t1: 51 },
		{ t0: 70, t1: 71 },
	];
	// The second span ends early; the third is still measured from 30, the first one's end.
	assert.deepEqual(clusterByGap(spans, 10).map((g) => g.length), [3, 1, 1]);
	assert.deepEqual(clusterByGap(spans, 10, { touching: true }).map((g) => g.length), [4, 1]);
	assert.deepEqual(clusterByGap([], 10), []);
	assert.equal(clusterByGap(spans, 10)[0][0], spans[0], "the items themselves, not copies");
});

test("not near: drops what starts within a second of something taken", () => {
	const items = [{ t0: 1 }, { t0: 5 }, { t0: 9.5 }];
	assert.deepEqual(notNear(items, [{ t0: 4.2 }, { t0: 20 }]), [{ t0: 1 }, { t0: 9.5 }]);
	assert.deepEqual(notNear(items, [{ t0: 4.2 }], 5), [{ t0: 9.5 }]);
	assert.equal(withoutNearby, notNear);
});

test("caption words, plain keys and typed words", () => {
	assert.deepEqual([...captionWords("Two men are at a desk; the desk has a laptop.")], ["men", "desk", "laptop"]);
	assert.ok(CAPTION_STOPWORDS.has("likely") && !CAPTION_STOPWORDS.has("people"));
	assert.equal(asciiKey("Café’s,"), "cafs");
	assert.equal(asciiKey("Don't!"), "don't");
	assert.deepEqual(typedWords("  Free   MONEY "), ["free", "money"]);
	assert.deepEqual(typedWords(undefined), []);
	const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
	assert.ok(!/const STOP_WORDS = new Set/.test(read("lib/source/vision/details-shape.ts")));
	assert.ok(/clusterByGap\(/.test(read("lib/media/search/fuse.ts")) && /clusterByGap\(/.test(read("lib/source/vision/details-shape.ts")));
});

test("similarity: one cosine, and Jaccard", () => {
	assert.equal(cosine([1, 0], [1, 0]), 1);
	assert.equal(cosine([1, 0], [0, 1]), 0);
	assert.equal(cosine(new Float32Array([1, 2]), [2, 4]).toFixed(6), "1.000000");
	assert.equal(cosine([1], [1, 2]), 0);
	assert.equal(cosine([0, 0], [1, 1]), 0);
	assert.equal(cosine(null, undefined), 0);
	assert.equal(jaccard(new Set(["a", "b"]), new Set(["b", "c"])), 1 / 3);
	assert.equal(jaccard(new Set(), new Set()), 0);
	assert.equal(linkCosine, cosine);
	assert.equal(cosineSimilarity, cosine);
});

test("the old entry points are these functions, and the copies are gone", () => {
	assert.equal(tokenizeQuery, queryWords);
	assert.equal(linkContentWords, contentWords);
	const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
	assert.ok(!/const STOPWORDS = new Set/.test(read("lib/media/search/fuse.ts")));
	assert.ok(!/const STOP = new Set/.test(read("lib/clip/links/score.ts")));
	const search = read("lib/media/search/search.ts");
	for (const name of ["bareWord", "wordKey", "singular"]) {
		assert.ok(!new RegExp(`function ${name}\\(`).test(search), `${name} is not defined in search.ts`);
	}
	assert.ok(!/from "@\/lib\/(supabase|fleet|mcp)|node:/.test(read("lib/linking/text.ts")), "no server imports");
});
