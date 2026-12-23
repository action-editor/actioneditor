/**
 * The meaning model a person's own machine runs
 * (lib/text-embed/shared/multilingual.ts: snowflake-arctic-embed-m-v2.0, 8-bit) and
 * the one query an agent's search asks a person's open tab for
 * (lib/text-embed/own-query.ts). The tokenizer is tried here on a small
 * made-up vocabulary; against the model's own 250,002 pieces it gave the
 * ids transformers.js gives for 590 of 590 texts in nine languages, and
 * the vectors a cosine of 1.000000 (checked 2026-12-18; the plan has the
 * numbers). No model and no network here.
 *
 *   pnpm exec tsx --test test/text-embed-multilingual.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { EMBED_CARDS_MODEL, EMBED_CARDS_TOOL, embedCardsResult, MEANING_SEARCH_UNAVAILABLE } from "../lib/text-embed/cards-job";
import { embedMeaningQueryOnOwnMachine, OWN_QUERY_WAIT_MS } from "../lib/text-embed/own-query";
import { MeaningQueryCache } from "../lib/text-embed/own-query";
import {
	createMeaningTokenizer,
	MEANING_DIM,
	MEANING_FILES,
	MEANING_MAX_IDS,
	MEANING_NAME,
	meaningFeeds,
	meaningFileUrl,
	clsMeaningVector,
	unitMeaningVector,
} from "../lib/text-embed/shared/multilingual";

const BAR = "\u2581";
const VOCAB: Array<[string, number]> = [
	["<s>", 0],
	["<pad>", 0],
	["</s>", 0],
	["<unk>", 0],
	[BAR, -3],
	[`${BAR}query`, -2],
	[":", -2],
	[`${BAR}red`, -2],
	[`${BAR}car`, -2],
	[`${BAR}ca`, -3],
	["r", -3],
	["s", -3],
];
const FILE = { model: { type: "Unigram", unk_id: 3, vocab: VOCAB }, added_tokens: [{ id: 0, content: "<s>" }, { id: 2, content: "</s>" }] };

test("a text is its prefix and its words in the best-scoring pieces, <s> first and </s> last", () => {
	const encode = createMeaningTokenizer(FILE);
	assert.deepEqual(encode("red cars", "query"), [0, 5, 6, 7, 8, 11, 2]);
	assert.deepEqual(encode("red cars", "passage"), [0, 7, 8, 11, 2], "a card's text takes nothing in front");
	assert.deepEqual(encode("red cars"), encode("red cars", "passage"), "a card's text unless told otherwise");
	// Spaces of any kind and width split the text and leave no piece of their own, as the model's own
	// tokenizer has it. The JSON as text reads the same.
	assert.deepEqual(createMeaningTokenizer(JSON.stringify(FILE))("  red\u00a0\u3000cars\n", "query"), [0, 5, 6, 7, 8, 11, 2]);
	// Characters the vocabulary lacks are one unknown, however many in a row.
	const unknown = encode("red zzz", "query");
	assert.deepEqual(unknown.slice(0, 4), [0, 5, 6, 7]);
	assert.equal(unknown.at(-1), 2);
	assert.ok(unknown.includes(3));
	assert.equal(unknown.filter((id) => id === 3).length, 1);
});

test("a long text is cut at the end and keeps its </s>: never more than 512 ids", () => {
	const encode = createMeaningTokenizer(FILE);
	const ids = encode("red car ".repeat(600), "passage");
	assert.equal(ids.length, MEANING_MAX_IDS);
	assert.equal(ids[0], 0);
	assert.equal(ids.at(-1), 2);
	assert.equal(MEANING_MAX_IDS, 512);
});

test("a file that is not a Unigram tokenizer.json is refused", () => {
	assert.throws(() => createMeaningTokenizer({ model: { type: "WordPiece", vocab: VOCAB } }), /not a Unigram/);
	assert.throws(() => createMeaningTokenizer({ model: { type: "Unigram", vocab: [] } }), /not a Unigram/);
	assert.throws(() => createMeaningTokenizer({ model: { type: "Unigram", vocab: [["a", -1]] } }), /no <s>, <\/s> or <unk>/);
});

test("one text a run: [1, n] int64, every mask 1, every type 0; the vector is the first position, unit length", () => {
	const feeds = meaningFeeds([0, 5, 2]);
	assert.deepEqual(feeds.dims, [1, 3]);
	assert.deepEqual([...feeds.input_ids], [0n, 5n, 2n]);
	assert.deepEqual([...feeds.attention_mask], [1n, 1n, 1n]);
	assert.deepEqual([...feeds.token_type_ids], [0n, 0n, 0n]);
	const hidden = new Float32Array(2 * MEANING_DIM);
	hidden[0] = 3; // position 0, dim 0
	hidden[1] = 4; // position 0, dim 1
	hidden[MEANING_DIM + 2] = 9; // position 1: not read
	const v = clsMeaningVector(hidden, [1, 2, MEANING_DIM]);
	assert.equal(v.length, 768);
	assert.ok(Math.abs(v[0] - 0.6) < 1e-6 && Math.abs(v[1] - 0.8) < 1e-6 && v[2] === 0);
	assert.throws(() => clsMeaningVector(new Float32Array(10), [1, 1, 10]), /expected 768/);
	const u = unitMeaningVector([3, 4]);
	assert.ok(Math.abs(Math.hypot(u[0], u[1]) - 1) < 1e-6);
});

test("one pinned revision, its two files by size and SHA-256, and the name every vector carries", () => {
	assert.equal(MEANING_NAME, "Snowflake/snowflake-arctic-embed-m-v2.0#q8-cls-r1");
	assert.equal(EMBED_CARDS_MODEL, MEANING_NAME);
	assert.deepEqual(
		[MEANING_FILES.model.bytes, MEANING_FILES.tokenizer.bytes],
		[310_916_060, 17_083_009],
	);
	assert.equal(MEANING_FILES.model.sha256, "03d923bb1850ebdccb068e2f3abd8aa43fe81c50d07d037ef103fe3d0fb78e3b");
	assert.equal(MEANING_FILES.tokenizer.sha256, "f1cc44ad7faaeec47241864835473fd5403f2da94673f3f764a77ebcb0a803ec");
	for (const f of [MEANING_FILES.model, MEANING_FILES.tokenizer]) assert.match(meaningFileUrl(f), /^https:\/\/huggingface\.co\/Snowflake\/snowflake-arctic-embed-m-v2\.0\/resolve\/95c2741480856aa9666782eb4afe11959938017f\//);
});

// ─── An agent's query, from the person's own open tab ───────────────────────

const USER = "user_2f9";
function tabAnswer() {
	const vector = new Float32Array(MEANING_DIM);
	vector[7] = 1;
	const calls: Array<{ userId: string; args: Record<string, unknown> }> = [];
	return {
		calls,
		vector: Array.from(vector),
		dispatch: async (userId: string, args: Record<string, unknown>) => {
			calls.push({ userId, args });
			return embedCardsResult(args.texts as Array<{ id: string; text: string }>, vector, "browser");
		},
	};
}

test("a query is asked of the person's open tab only: one text of kind query, tab only, and kept by model and words", async () => {
	const tab = tabAnswer();
	const deps = { tabLive: async () => true, dispatch: tab.dispatch, cache: new MeaningQueryCache(4) };
	const first = await embedMeaningQueryOnOwnMachine(USER, "buying a bouquet", deps);
	assert.deepEqual(first, { ok: true, model: EMBED_CARDS_MODEL, vector: tab.vector, cached: false });
	assert.deepEqual(tab.calls, [
		{ userId: USER, args: { texts: [{ id: "query", text: "buying a bouquet" }], kind: "query", model: EMBED_CARDS_MODEL, __tabOnly: true, __background: true } },
	]);
	const again = await embedMeaningQueryOnOwnMachine("another_user", "buying a bouquet", { ...deps, tabLive: async () => false });
	assert.deepEqual(again, { ok: true, model: EMBED_CARDS_MODEL, vector: tab.vector, cached: true }, "the same words are the same vector, whoever asks");
	assert.equal(tab.calls.length, 1);
	assert.equal(EMBED_CARDS_TOOL, "source_embed_cards");
	assert.ok(OWN_QUERY_WAIT_MS <= 10_000, "a search never waits long");
});

test("with no tab open nothing is queued, and every failure is an answer by words: never thrown", async () => {
	const tab = tabAnswer();
	const cache = () => new MeaningQueryCache(4);
	const closed = await embedMeaningQueryOnOwnMachine(USER, "bouquet", { tabLive: async () => false, dispatch: tab.dispatch, cache: cache() });
	assert.deepEqual(closed, { ok: false, unavailable: true, message: MEANING_SEARCH_UNAVAILABLE, reason: "none of your browsers is open" });
	assert.equal(tab.calls.length, 0, "no job waits for a browser to open");
	const live = { tabLive: async () => true };
	for (const [dispatch, why] of [
		[async () => { throw new Error("timed out"); }, /timed out/],
		[async () => ({ status: "running", jobId: "j1" }), /did not answer in time/],
		[async () => ({ ok: true, model: "BAAI/bge-small-en-v1.5#fp32-cls-r1", dim: 384, encoding: "f32le-base64", vectors: [] }), /did not answer in time/],
		[async () => null, /did not answer in time/],
	] as const) {
		const out = await embedMeaningQueryOnOwnMachine(USER, "bouquet", { ...live, dispatch, cache: cache() });
		assert.equal(out.ok, false);
		assert.match(out.ok ? "" : out.reason, why);
	}
	const down = await embedMeaningQueryOnOwnMachine(USER, "bouquet", { tabLive: async () => { throw new Error("db down"); }, dispatch: tab.dispatch, cache: cache() });
	assert.equal(down.ok, false);
	for (const empty of ["", "   "]) assert.equal((await embedMeaningQueryOnOwnMachine(USER, empty, { ...live, dispatch: tab.dispatch, cache: cache() })).ok, false);
	assert.equal((await embedMeaningQueryOnOwnMachine("", "bouquet", { ...live, dispatch: tab.dispatch, cache: cache() })).ok, false);
	assert.equal(tab.calls.length, 0);
});
