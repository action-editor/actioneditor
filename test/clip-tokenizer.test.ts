/**
 * The boxes' CLIP tokenizer (workers/ai-image-video/src/clip-tokenizer.mjs). A tab
 * gets its ids from transformers.js; a query embedded on a box must come out
 * as the same ids, or it would not match the windows a tab searches.
 *
 * The model's tokenizer.json is 2 MB and not in the repo, so the rules are
 * held here on a small vocabulary. With CLIP_TOKENIZER_JSON pointing at the
 * real file, the last test also checks ids the library gives.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { CLIP_TEXT_MAX, createClipTokenizer } from "../workers/ai-image-video/src/clip-tokenizer.mjs";

const START = 0;
const END = 1;

/** Enough of a vocabulary to show each rule. */
const SMALL = {
	model: {
		vocab: {
			"<|startoftext|>": START,
			"<|endoftext|>": END,
			"a</w>": 2,
			c: 3,
			a: 4,
			"t</w>": 5,
			ca: 6,
			"cat</w>": 7,
			"s</w>": 8,
			"!</w>": 9,
			d: 10,
			o: 11,
			"g</w>": 12,
			"'s</w>": 13,
			"1</w>": 14,
			"2</w>": 15,
			// "é" is two UTF-8 bytes: Ã (195) and © (169) in CLIP's byte alphabet.
			"Ã": 16,
			"©</w>": 17,
		},
		merges: ["c a", "ca t</w>", "' s</w>"],
	},
};

test("words are lower-cased, split, merged by rank and wrapped in the start and end tokens", () => {
	const encode = createClipTokenizer(SMALL);
	assert.deepEqual(encode("a cat"), [START, 2, 7, END]);
	assert.deepEqual(encode("  A   CAT!  "), [START, 2, 7, 9, END], "case, runs of space and punctuation");
	assert.deepEqual(encode("dog"), [START, 10, 11, 12, END], "no merge applies: one piece a letter, the last with </w>");
	assert.deepEqual(encode("cat's"), [START, 7, 13, END], "a contraction is its own word");
	assert.deepEqual(encode("12"), [START, 14, 15, END], "digits are split one by one");
	assert.deepEqual(encode(""), [START, END]);
	assert.deepEqual(encode(null as unknown as string), [START, END]);
});

test("a letter outside ASCII is taken as its UTF-8 bytes, composed first", () => {
	const encode = createClipTokenizer(SMALL);
	assert.deepEqual(encode("é"), [START, 16, 17, END]);
	assert.deepEqual(encode("é"), [START, 16, 17, END], "the decomposed form gives the same ids");
});

test("a piece the vocabulary lacks becomes the end token, and a long query stops at 77 ids", () => {
	const encode = createClipTokenizer(SMALL);
	assert.deepEqual(encode("x"), [START, END, END]);
	const long = encode(new Array(200).fill("a").join(" "));
	assert.equal(long.length, CLIP_TEXT_MAX);
	assert.equal(long[0], START);
	assert.equal(long[CLIP_TEXT_MAX - 1], END);
	assert.ok(long.slice(1, -1).every((id) => id === 2));
});

test("a file that is not a CLIP tokenizer is refused at load", () => {
	assert.throws(() => createClipTokenizer({}), /not a CLIP tokenizer\.json/);
	assert.throws(() => createClipTokenizer({ model: { vocab: { a: 1 }, merges: ["a b"] } }), /not a CLIP tokenizer\.json/);
});

test("with the model's own tokenizer.json: the ids the library gives", { skip: !existsSync(process.env.CLIP_TOKENIZER_JSON ?? "") }, () => {
	const encode = createClipTokenizer(JSON.parse(readFileSync(process.env.CLIP_TOKENIZER_JSON as string, "utf8")));
	assert.deepEqual(encode("a photo of a cat"), [49406, 320, 1125, 539, 320, 2368, 49407]);
	assert.deepEqual(encode("A photo of a CAT"), [49406, 320, 1125, 539, 320, 2368, 49407]);
});

test("the unit chain runs this file", () => {
	assert.match(readFileSync("package.json", "utf8"), /tsx --test test\/clip-tokenizer\.test\.ts/);
});
