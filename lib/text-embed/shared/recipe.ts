/**
 * Card meaning vectors with bge-small-en-v1.5 (BAAI, MIT): the same numbers
 * wherever they are made. workers/ai-image-video/src/text-embed-recipe.mjs is the
 * boxes' copy, its body identical to this one; test/text-embed.test.ts holds
 * the two together, as test/clip-input.test.ts does for CLIP's pictures.
 *
 * What a tab and a box share, so a card embedded in one and a query embedded
 * in the other meet in one space:
 *   - one weights file at one revision, checked by size and SHA-256;
 *   - the tokenizer: BERT's uncased WordPiece over the model's own
 *     vocab.txt, as Hugging Face tokenizers runs it (the five special tokens
 *     first, control characters out, CJK ideographs apart, accents off,
 *     lower case, split on space and punctuation, longest piece first);
 *   - [CLS] text [SEP], at most 512 ids: a longer text loses its end;
 *   - a query gets bge's instruction in front, a card (a passage) nothing;
 *   - one text a run: ids as [1, n], every mask 1, every type 0, no padding;
 *   - the vector is the first position of the last layer ([CLS]), made
 *     unit length, so a dot product is the cosine.
 *
 * With all of that, onnxruntime-web's wasm build (the tab's) and
 * onnxruntime-node on a CPU (the box's) gave 224 card texts vectors with
 * cosine 1.000000, no number apart by more than 4e-7
 * (scripts/text-embed-parity.ts, 2026-11-16). The 8-bit weights did not:
 * 0.992 at worst, and a card moved with the cards batched beside it.
 *
 * No imports: this runs in a browser worker and on a box.
 */

/** The model, as its makers name it. */
export const TEXT_EMBED_MODEL = "BAAI/bge-small-en-v1.5";
/**
 * The name kept with every vector: the model, its fp32 weights, [CLS]
 * pooling and this recipe (r1). Vectors of different names are never
 * compared; a change here that moves any vector takes the next r.
 */
export const TEXT_EMBED_NAME = "BAAI/bge-small-en-v1.5#fp32-cls-r1";
export const TEXT_EMBED_DIM = 384;
/** Ids a text may take, [CLS] and [SEP] included (the model's 512 positions). */
export const TEXT_EMBED_MAX_IDS = 512;
/** bge's instruction for a search query (BAAI's model card). Cards and other passages get none. */
export const TEXT_EMBED_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

/**
 * The two files every runner loads, at one revision. `onnx/model.onnx` is
 * BAAI's own export (Xenova/bge-small-en-v1.5 carries the same bytes); the
 * vocabulary is the model's vocab.txt. The box bakes these, the tab fetches
 * them from the hub and keeps them in Cache Storage.
 */
export const TEXT_EMBED_FILES = {
	model: {
		repo: "BAAI/bge-small-en-v1.5",
		revision: "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a",
		path: "onnx/model.onnx",
		bytes: 133_093_490,
		sha256: "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35",
	},
	vocab: {
		repo: "BAAI/bge-small-en-v1.5",
		revision: "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a",
		path: "vocab.txt",
		bytes: 231_508,
		sha256: "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3",
	},
};

/** Where a pinned file is downloaded from: the hub, or a mirror laid out the same way. */
export function textEmbedFileUrl(file: { repo: string; revision: string; path: string }, base = "https://huggingface.co"): string {
	return `${base.replace(/\/+$/, "")}/${file.repo}/resolve/${file.revision}/${file.path}`;
}

/** "passage" for what is searched (a card's ready text), "query" for what is searched with. */
export type TextEmbedKind = "passage" | "query";

/** The special tokens, matched in the text as written, before anything else touches it (split keeps them as the odd parts). */
const SPECIAL = /(\[(?:PAD|UNK|CLS|SEP|MASK)\])/;
/** Only this much of a text is read: 510 ids run out long before it, and a runaway text costs no time. */
const MAX_TEXT_CHARS = 50_000;
const OTHER = /\p{C}/u;
const SPACE = /\p{White_Space}/u;
const MARK = /\p{Mn}/gu;
/** ASCII punctuation counts whatever its Unicode class ($, +, <, =, >, ^, `, |, ~ are symbols there). */
const PUNCT = /[\p{P}!-/:-@[-`{-~]/u;
/** Words longer than this (in characters) are one [UNK]. */
const MAX_WORD_CHARS = 100;

/** CJK ideographs, which BERT takes one at a time (transformers.js's list). */
function isIdeograph(cp: number): boolean {
	return (
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x20000 && cp <= 0x2a6df) ||
		(cp >= 0x2a700 && cp <= 0x2b73f) ||
		(cp >= 0x2b740 && cp <= 0x2b81f) ||
		(cp >= 0x2b820 && cp <= 0x2ceaf) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0x2f800 && cp <= 0x2fa1f)
	);
}

/**
 * BertNormalizer as tokenizer.json sets it: drop NUL, U+FFFD and control
 * characters (tab and line breaks become spaces), any other space becomes a
 * plain one, ideographs get a space either side, then accents come off
 * (NFD, nonspacing marks dropped) and each character goes to lower case on
 * its own (no final sigma).
 */
function normalize(text: string): string {
	let out = "";
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp === 0 || cp === 0xfffd) continue;
		const isBreak = ch === "\t" || ch === "\n" || ch === "\r";
		if (!isBreak && OTHER.test(ch)) continue;
		if (isBreak || SPACE.test(ch)) out += " ";
		else if (isIdeograph(cp)) out += ` ${ch} `;
		else out += ch;
	}
	let lower = "";
	for (const ch of out.normalize("NFD").replace(MARK, "")) lower += ch.toLowerCase();
	return lower;
}

/** BertPreTokenizer: split on spaces (dropped) and on each punctuation character (kept, alone). */
function words(text: string): string[] {
	const out: string[] = [];
	let word = "";
	for (const ch of text) {
		if (SPACE.test(ch)) {
			if (word) out.push(word);
			word = "";
		} else if (PUNCT.test(ch)) {
			if (word) out.push(word);
			out.push(ch);
			word = "";
		} else {
			word += ch;
		}
	}
	if (word) out.push(word);
	return out;
}

/**
 * The model's tokenizer from its vocab.txt (one piece a line, the line
 * number its id). Returns `encode(text, kind)`: the ids of one text,
 * [CLS] first and [SEP] last, at most TEXT_EMBED_MAX_IDS; a longer text
 * is cut at the end, its [SEP] kept.
 */
export function createTextTokenizer(vocabText: string): (text: string, kind?: TextEmbedKind) => number[] {
	const vocab = new Map<string, number>();
	const lines = String(vocabText ?? "").split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	for (const [i, line] of lines.entries()) {
		const piece = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (!vocab.has(piece)) vocab.set(piece, i);
	}
	const special: Record<string, number> = {};
	for (const name of ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"]) {
		const id = vocab.get(name);
		if (id === undefined) throw new Error("not a BERT vocab.txt");
		special[name] = id;
	}
	const unk = special["[UNK]"];
	const cache = new Map<string, number[]>();

	/** WordPiece: the longest piece in the vocabulary first, "##" on every piece after the first; no fit makes the word one [UNK]. */
	function pieces(word: string): number[] {
		const hit = cache.get(word);
		if (hit) return hit;
		const chars = Array.from(word);
		let ids: number[] = [];
		if (chars.length > MAX_WORD_CHARS) ids = [unk];
		else {
			let start = 0;
			while (start < chars.length) {
				let end = chars.length;
				let id: number | undefined;
				while (start < end) {
					const piece = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
					id = vocab.get(piece);
					if (id !== undefined) break;
					end -= 1;
				}
				if (id === undefined) {
					ids = [unk];
					break;
				}
				ids.push(id);
				start = end;
			}
		}
		if (cache.size < 50_000) cache.set(word, ids);
		return ids;
	}

	return function encode(text: string, kind: TextEmbedKind = "passage"): number[] {
		const input = ((kind === "query" ? TEXT_EMBED_QUERY_PREFIX : "") + String(text ?? "")).slice(0, MAX_TEXT_CHARS);
		const room = TEXT_EMBED_MAX_IDS - 2;
		const ids: number[] = [];
		// Odd parts are special tokens; each stretch between them is normalized and split on its own.
		const parts = input.split(SPECIAL);
		for (let i = 0; i < parts.length && ids.length < room; i++) {
			if (i % 2 === 1) {
				ids.push(special[parts[i]]);
				continue;
			}
			for (const word of words(normalize(parts[i]))) {
				ids.push(...pieces(word));
				if (ids.length >= room) break;
			}
		}
		ids.length = Math.min(ids.length, room);
		return [special["[CLS]"], ...ids, special["[SEP]"]];
	};
}

/**
 * The model's three inputs for one text: [1, n] int64 each. One text a run,
 * never padded, so a vector depends on its own text alone and a card
 * embedded again gives the same bytes. Batching bought nothing on a CPU:
 * eight cards in their own order ran slower than one at a time (the padding),
 * sorted by length 6% faster (2026-11-16).
 */
export function textEmbedFeeds(ids: readonly number[]): {
	input_ids: BigInt64Array;
	attention_mask: BigInt64Array;
	token_type_ids: BigInt64Array;
	dims: [number, number];
} {
	const n = ids.length;
	const inputIds = new BigInt64Array(n);
	for (let i = 0; i < n; i++) inputIds[i] = BigInt(ids[i]);
	return {
		input_ids: inputIds,
		attention_mask: new BigInt64Array(n).fill(BigInt(1)),
		token_type_ids: new BigInt64Array(n),
		dims: [1, n],
	};
}

/** A vector made unit length (sentence-transformers' Normalize: the norm is at least 1e-12). */
export function unitVector(values: ArrayLike<number>): Float32Array {
	let sum = 0;
	for (let i = 0; i < values.length; i++) sum += values[i] * values[i];
	const norm = Math.max(Math.sqrt(sum), 1e-12);
	const out = new Float32Array(values.length);
	for (let i = 0; i < values.length; i++) out[i] = values[i] / norm;
	return out;
}

/**
 * The text's vector from the model's `last_hidden_state` ([1, n, 384] for
 * one text): the [CLS] position, unit length. `row` picks a text of a batch.
 */
export function clsVector(hidden: ArrayLike<number>, dims: readonly number[], row = 0): Float32Array {
	const seq = dims.length === 3 ? dims[1] : 1;
	const dim = dims[dims.length - 1];
	if (dim !== TEXT_EMBED_DIM) throw new Error(`expected ${TEXT_EMBED_DIM} numbers a position, got ${dim}`);
	const at = row * seq * dim;
	const first = new Float32Array(dim);
	for (let d = 0; d < dim; d++) first[d] = hidden[at + d];
	return unitVector(first);
}
