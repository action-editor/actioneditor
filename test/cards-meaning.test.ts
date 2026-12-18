/**
 * Card meaning vectors for the files on This computer (lib/cards/meaning.ts):
 * the text a card's vector is made from, a file's block of vectors as cards
 * come, change and go, and how a search's vector picks its matches. Then
 * the two places that read them without the server: the local library
 * search (the Sources search box and a guest's Director both use it) and
 * the route an account's search box asks. No model and no network.
 *
 *   pnpm exec tsx --test test/cards-meaning.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	cardMeaningText,
	MEANING_FLOOR,
	MEANING_WITHIN,
	meaningMatchScore,
	type MeaningBlock,
	meaningTexts,
	meaningTextsWaiting,
	mergeMeaningBlock,
	pickMeaningHits,
	scoreMeaning,
} from "../lib/cards/meaning";
import type { Card } from "../lib/cards/types";
import { SOURCE_WEIGHT } from "../lib/media/search/fuse";
import { searchLocalLibrary } from "../packages/actioneditor-editor/services/local-vision";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const FILE = { provider: "Local", fileId: "f1" };
const MODEL = "Snowflake/snowflake-arctic-embed-m-v2.0#q8-cls-r1";
const DIM = 4;

const CARDS: Card[] = [
	{ kind: "speech", t0: 0, t1: 5, text: "We drove out to the coast   that morning.", summary: "The drive to the coast", signposts: [{ kind: "topic", key: "coast", label: "the coast" }, { kind: "person", key: "voice:1", label: "Voice 1" }] },
	{ kind: "scene", t0: 2, t1: 9, text: "A red car on a cliff road.", signposts: [] },
	{ kind: "appearance", t0: 3, t1: 4, label: "red car", signposts: [] },
	{ kind: "text", t0: 4, t1: 6, label: "ROUTE 1", signposts: [] },
	{ kind: "speech", t0: 20, t1: 25, text: "Lunch was fish and chips.", signposts: [] },
	{ kind: "speech", t0: 30, t1: 31, text: "   ", signposts: [] },
	{ kind: "appearance", t0: 40, t1: 41, label: "dog", signposts: [] },
];

/** A unit vector along one axis. */
const axis = (i: number) => Float32Array.from({ length: DIM }, (_, d) => (d === i ? 1 : 0));
const flat = (...v: Float32Array[]) => {
	const out = new Float32Array(v.length * DIM);
	v.forEach((x, i) => out.set(x, i * DIM));
	return out;
};

test("a card's text is what was said or seen in it, then what is seen, in frame and on screen while it runs, then what it is about", () => {
	assert.equal(
		cardMeaningText(CARDS[0], CARDS),
		["Said: We drove out to the coast that morning.", "Seen: A red car on a cliff road.", "In frame: red car", "On screen: ROUTE 1", "About: the coast"].join("\n"),
		"a red car is in the text of the speech it is on screen with; a voice is not what a card is about",
	);
	assert.equal(cardMeaningText(CARDS[1], CARDS), ["Seen: A red car on a cliff road.", "In frame: red car", "On screen: ROUTE 1"].join("\n"));
	assert.equal(cardMeaningText(CARDS[4], CARDS), "Said: Lunch was fish and chips.", "nothing else is on screen then");
	assert.equal(cardMeaningText(CARDS[5], CARDS), "", "nothing said");
	assert.equal(cardMeaningText(CARDS[2], CARDS), "", "a thing in frame rides in the cards it overlaps");
});

test("speech and scene cards get a row: an id from the file and the range, the hash of the text, a line to show", () => {
	const texts = meaningTexts(FILE, CARDS);
	assert.deepEqual(texts.map((t) => [t.id, t.kind, t.t0, t.t1]), [
		["Local:f1:0-5000", "speech", 0, 5],
		["Local:f1:2000-9000", "scene", 2, 9],
		["Local:f1:20000-25000", "speech", 20, 25],
	]);
	assert.equal(texts[0].snippet, "The drive to the coast", "the summary when a model wrote one");
	assert.equal(texts[2].snippet, "Lunch was fish and chips.");
	assert.match(texts[0].textHash, /^[0-9a-f]{16}$/);
	assert.notEqual(texts[0].textHash, texts[1].textHash);
	// Two cards over one range keep the first.
	assert.equal(meaningTexts(FILE, [CARDS[4], { ...CARDS[4], text: "Again." }]).length, 1);
});

test("a file's block keeps a vector per card: new ones in, unchanged ones kept, changed and gone ones dropped, another model's all remade", () => {
	const texts = meaningTexts(FILE, CARDS);
	assert.equal(meaningTextsWaiting(texts, null, MODEL).length, 3);
	const first = mergeMeaningBlock(texts, null, { model: MODEL, dim: DIM, ids: [texts[0].id, texts[1].id], vectors: flat(axis(0), axis(1)) });
	assert.ok(first);
	assert.deepEqual(first.rows.map((r) => r.id), [texts[0].id, texts[1].id]);
	assert.deepEqual(meaningTextsWaiting(texts, first, MODEL).map((t) => t.id), [texts[2].id], "the next press makes only the rest");
	const second = mergeMeaningBlock(texts, first, { model: MODEL, dim: DIM, ids: [texts[2].id], vectors: flat(axis(2)) });
	assert.ok(second);
	assert.deepEqual([...second.vectors], [...flat(axis(0), axis(1), axis(2))]);
	assert.equal(meaningTextsWaiting(texts, second, MODEL).length, 0);
	assert.equal(meaningTextsWaiting(texts, second, "another-model").length, 3);
	// The lunch card's words change, the scene is gone.
	const later = meaningTexts(FILE, [CARDS[0], CARDS[2], CARDS[3], { ...CARDS[4], text: "Lunch was a sandwich." }]);
	assert.deepEqual(meaningTextsWaiting(later, second, MODEL).map((t) => t.t0), [0, 20], "the coast card too: the scene left its text");
	const kept = mergeMeaningBlock(later, second, { model: MODEL, dim: DIM, ids: [], vectors: new Float32Array(0) });
	assert.equal(kept, null, "no old vector stands for other words");
	const same = mergeMeaningBlock(texts, second, { model: MODEL, dim: DIM, ids: [], vectors: new Float32Array(0) });
	assert.deepEqual(same?.rows, second.rows);
});

test("a search's vector scores every card; a match stands above the floor and close to the best", () => {
	const texts = meaningTexts(FILE, CARDS);
	const mix = (a: number, b: number) => Float32Array.from([a, b, 0, 0]);
	const block = mergeMeaningBlock(texts, null, { model: MODEL, dim: DIM, ids: texts.map((t) => t.id), vectors: flat(mix(0.5, 0), mix(0.42, 0), mix(0.25, 0)) }) as MeaningBlock;
	const scored = scoreMeaning(axis(0), block);
	assert.deepEqual(scored.map((h) => [h.t0, Number(h.score.toFixed(2))]), [[0, 0.5], [2, 0.42], [20, 0.25]]);
	assert.deepEqual(pickMeaningHits(scored).map((h) => h.t0), [0, 2], "0.25 is what an unrelated card scores");
	assert.deepEqual(pickMeaningHits(scored, { limit: 1 }).map((h) => h.t0), [0]);
	assert.deepEqual(pickMeaningHits([{ score: 0.29 }, { score: 0.27 }]), [], "nothing reaches the floor");
	assert.deepEqual(pickMeaningHits([{ score: 0.7 }, { score: 0.6 }, { score: 0.5 }]).map((h) => h.score), [0.7, 0.6], "far below the best is not a match");
	assert.deepEqual(scoreMeaning(new Float32Array(3), block), [], "a vector of another size");
	assert.deepEqual([MEANING_FLOOR, MEANING_WITHIN], [0.3, 0.12]);
});

test("the local library search adds the cards that mean the query as moments of their own, fused with the rest", async () => {
	const deps = {
		listLocalSourceVision: async () => [{ id: "f1", name: "coast.mp4", vision: null }, { id: "f2", name: "lunch.mp4", vision: null }],
		readLocalSource: async (id: string) => ({ id, name: id === "f1" ? "coast.mp4" : "lunch.mp4", transcript: null, vision: null }) as never,
		embedQuery: async () => null,
		fileVectors: async () => null,
	};
	const asked: Array<{ q: string; fileIds?: readonly string[] }> = [];
	const searchMeaning = async (q: string, fileIds?: readonly string[]) => {
		asked.push({ q, fileIds });
		return [
			{ fileId: "f1", t0: 2, t1: 9, score: 0.5, snippet: "A red car on a cliff road." },
			{ fileId: "gone", t0: 0, t1: 1, score: 0.6, snippet: "a file no longer here" },
		];
	};
	const found = await searchLocalLibrary("red car", {}, { ...deps, searchMeaning });
	assert.deepEqual(asked, [{ q: "red car", fileIds: undefined }]);
	assert.equal(found.moments.length, 1);
	assert.deepEqual([found.moments[0].fileId, found.moments[0].t0, found.moments[0].t1, found.moments[0].matchedOn, found.moments[0].snippet], ["f1", 2, 9, ["meaning"], "A red car on a cliff road."]);
	assert.deepEqual(found.results.map((r) => [r.fileId, r.matchedOn]), [["f1", "meaning"]], "the file is listed though no word of it matched");
	// Asked for other matchers only: meaning is not run.
	asked.length = 0;
	assert.equal((await searchLocalLibrary("red car", { sources: ["transcript"] }, { ...deps, searchMeaning })).moments.length, 0);
	assert.equal(asked.length, 0);
	// Without a stand-in for it (other tests), nothing of the browser is read and nothing is found.
	assert.equal((await searchLocalLibrary("red car", {}, deps)).moments.length, 0);
	assert.deepEqual([meaningMatchScore(0.2), meaningMatchScore(0.4), meaningMatchScore(0.7)].map((n) => Number(n.toFixed(2))), [0.3, 0.5, 1]);
	assert.equal(SOURCE_WEIGHT.meaning, 0.75);
});

test("a search box never asks to download the model, and an account's search sends only its own vector", () => {
	const quiet = read("packages/actioneditor-editor/services/browser-text-embed/cards.ts");
	assert.match(quiet, /export async function embedMeaningQueryQuietly[\s\S]*?if \(!\(await downloadAllowed\(textEmbedDownloadTarget\(\)\)\)\) \{\s*return \{ ok: false/);
	const local = read("packages/actioneditor-editor/services/local-card-meaning.ts");
	assert.match(local, /embedMeaningQueryQuietly\(words/);
	assert.doesNotMatch(local, /embedMeaningQueryInTab|embedQuery\(/, "the quiet one only");
	const box = read("packages/actioneditor-editor/editor/SourceSearch.tsx");
	assert.match(box, /embedMeaningQueryQuietly\(query, \{ signal \}\)/);
	assert.match(box, /fetch\("\/api\/cards\/search", \{\s*method: "POST"/);
	assert.match(box, /if \(!wantMeaning \|\| !getEditorHost\(\)\.libraries\.account\) \{/, "a guest asks the server nothing");
	const route = read("app/api/cards/search/route.ts");
	assert.match(route, /const userId = await linkRequestUser\(\);\s*if \(!userId\) return Response\.json\(\{ error: "Unauthorized" \}, \{ status: 401 \}\);/);
	assert.match(route, /const vector = body\.model === EMBED_CARDS_MODEL \? readOwnVector\(body\.vector\) : null;/);
	assert.match(route, /const at = reach\.keys\.get\(key\);\s*if \(!at\) continue;/, "only files the person's Sources tab reaches");
	assert.doesNotMatch(route, /embedTexts|embedMeaningQuery\w*\(/, "the server makes no vector");
	// The Director's browser models may call the card search; a guest's media_search names the new matcher.
	assert.match(read("lib/ai-director/agent-loop.ts"), /"media_find_similar",\s*\/\/[^\n]*\n\s*"source_cards",/);
	assert.match(read("lib/ai-director/guest-tools.ts"), /"visual", "meaning"\] as const/);
});
