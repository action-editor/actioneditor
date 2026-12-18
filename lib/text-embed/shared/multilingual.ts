/**
 * Card meaning vectors with snowflake-arctic-embed-m-v2.0 (Snowflake,
 * Apache-2.0), in its 8-bit form: the one model every account uses, made
 * only on a person's own machines (owner decisions 2026-12-18).
 * ./recipe.ts is the English model the boxes were built for; nothing makes
 * vectors with it.
 *
 * It replaced multilingual-e5-small the day that went live: e5's scores sit
 * in a narrow band, so a search nothing answers ("a red car") scored as high
 * as a right card. On 61 searches with a right card and 24 with none, this
 * model let 1 of the 24 through at the level that keeps nine right cards in
 * ten; e5-small let 11 through.
 *
 * A card's vector and a search's vector meet in one space because both come
 * from this file:
 *   - one weights file and one tokenizer file at one revision, checked by
 *     size and SHA-256;
 *   - the tokenizer: XLM-RoBERTa's SentencePiece Unigram over the model's own
 *     tokenizer.json, as transformers.js runs it (control characters out,
 *     every kind of space a plain one, NFKC, the text split at its spaces, a
 *     "▁" in front of each word, then the best-scoring split of each word
 *     into pieces; a character the vocabulary lacks is <unk>, neighbours
 *     joined);
 *   - <s> text </s>, at most 512 ids: a longer text loses its end;
 *   - "query: " in front of a search, nothing in front of a card (the
 *     model's own rule);
 *   - one text a run: ids as [1, n], every mask 1, no padding;
 *   - the vector is the last layer at the first position (<s>), made unit
 *     length, so a dot product is the cosine.
 *
 * Checked 2026-12-18 against transformers.js on 295 texts in nine languages:
 * the tokenizer here gives its ids and the vectors its q8 pipeline's
 * (test/text-embed-multilingual.test.ts tries the tokenizer on a small
 * made-up vocabulary).
 *
 * No imports: this runs in a browser worker.
 */

/** The model, as its makers name it. */
export const MEANING_MODEL = "Snowflake/snowflake-arctic-embed-m-v2.0";
/**
 * The name kept with every vector: the model, its 8-bit weights, the first
 * position as the vector and this recipe (r1). Vectors of different names are never
 * compared; a change here that moves any vector takes the next r.
 */
export const MEANING_NAME = "Snowflake/snowflake-arctic-embed-m-v2.0#q8-cls-r1";
export const MEANING_DIM = 768;
/** Ids a text may take, <s> and </s> included (the model reads more; its makers' tokenizer cuts here, and a card is far shorter). */
export const MEANING_MAX_IDS = 512;
export const MEANING_QUERY_PREFIX = "query: ";
export const MEANING_PASSAGE_PREFIX = "";

/**
 * The two files a runner loads, at one revision of the model's own
 * repository. The tab fetches them from the hub and keeps them in Cache
 * Storage.
 */
export const MEANING_FILES = {
	model: {
		repo: "Snowflake/snowflake-arctic-embed-m-v2.0",
		revision: "95c2741480856aa9666782eb4afe11959938017f",
		path: "onnx/model_quantized.onnx",
		bytes: 310_916_060,
		sha256: "03d923bb1850ebdccb068e2f3abd8aa43fe81c50d07d037ef103fe3d0fb78e3b",
	},
	tokenizer: {
		repo: "Snowflake/snowflake-arctic-embed-m-v2.0",
		revision: "95c2741480856aa9666782eb4afe11959938017f",
		path: "tokenizer.json",
		bytes: 17_083_009,
		sha256: "f1cc44ad7faaeec47241864835473fd5403f2da94673f3f764a77ebcb0a803ec",
	},
};

/** Where a pinned file is downloaded from: the hub, or a mirror laid out the same way. */
export function meaningFileUrl(file: { repo: string; revision: string; path: string }, base = "https://huggingface.co"): string {
	return `${base.replace(/\/+$/, "")}/${file.repo}/resolve/${file.revision}/${file.path}`;
}

/** "passage" for what is searched (a card's ready text), "query" for what is searched with. */
export type MeaningKind = "passage" | "query";

/** Only this much of a text is read: 510 ids run out long before it, and a runaway text costs no time. */
const MAX_TEXT_CHARS = 50_000;
/** A character class from code points and [from, to] ranges, so no control character sits in this file. */
function charClass(points: Array<number | [number, number]>): RegExp {
	const hex = (cp: number) => `\\u${cp.toString(16).padStart(4, "0")}`;
	return new RegExp(`[${points.map((p) => (typeof p === "number" ? hex(p) : `${hex(p[0])}-${hex(p[1])}`)).join("")}]`, "g");
}

/** The word marker SentencePiece writes in place of a space (U+2581). */
const BAR = String.fromCharCode(0x2581);
/** Characters the tokenizer drops (transformers.js's reading of the model's precompiled map). */
const DROPPED = charClass([[0x01, 0x08], 0x0b, [0x0e, 0x1f], 0x7f, 0x8f, 0x9f]);
/** Characters it reads as a plain space. */
const SPACES = charClass([0x09, 0x0a, 0x0c, 0x0d, 0xa0, 0x1680, [0x2000, 0x200f], 0x2028, 0x2029, 0x202f, 0x205f, 0x2581, 0x3000, 0xfeff, 0xfffd]);
/** The fullwidth tilde (U+FF5E) is kept as it is; NFKC would turn it into "~". */
const WAVE = String.fromCharCode(0xff5e);

function normalize(text: string): string {
	const spaced = text.replace(DROPPED, "").replace(SPACES, " ");
	const folded = spaced.includes(WAVE)
		? spaced
				.split(WAVE)
				.map((part) => part.normalize("NFKC"))
				.join(WAVE)
		: spaced.normalize("NFKC");
	return folded.replace(/ {2,}/g, " ");
}

/** What tokenizer.json holds that this recipe reads. */
interface TokenizerFile {
	model?: { type?: string; unk_id?: number; vocab?: Array<[string, number]> };
	added_tokens?: Array<{ id: number; content: string }>;
}

/**
 * The model's tokenizer from its tokenizer.json. Returns
 * `encode(text, kind)`: the ids of one text with its prefix, <s> first and
 * </s> last, at most MEANING_MAX_IDS; a longer text is cut at the end, its
 * </s> kept.
 */
export function createMeaningTokenizer(tokenizerJson: string | TokenizerFile): (text: string, kind?: MeaningKind) => number[] {
	const file: TokenizerFile = typeof tokenizerJson === "string" ? JSON.parse(tokenizerJson) : tokenizerJson;
	const entries = file.model?.vocab;
	if (file.model?.type !== "Unigram" || !Array.isArray(entries) || !entries.length) throw new Error("not a Unigram tokenizer.json");
	const ids = new Map<string, number>();
	const scores: number[] = [];
	let longest = 1;
	let lowest = Number.POSITIVE_INFINITY;
	for (const [i, [piece, score]] of entries.entries()) {
		if (!ids.has(piece)) ids.set(piece, i);
		scores.push(score);
		if (score < lowest) lowest = score;
		const n = Array.from(piece).length;
		if (n > longest) longest = n;
	}
	const unk = file.model?.unk_id ?? ids.get("<unk>");
	const bos = ids.get("<s>");
	const eos = ids.get("</s>");
	if (unk === undefined || bos === undefined || eos === undefined) throw new Error("the tokenizer has no <s>, </s> or <unk>");
	/** An unknown character costs more than any piece, so a known split always wins. */
	const unkScore = lowest - 10;
	/** The special tokens, matched in the text as written, before anything else touches it. */
	const added = new Map((file.added_tokens ?? []).map((t) => [t.content, t.id] as const));
	const addedPattern = added.size
		? new RegExp(`(${[...added.keys()].map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`)
		: null;
	const cache = new Map<string, number[]>();

	/** The best-scoring split of one word (its "▁" in front) into pieces: Viterbi over its characters. */
	function pieces(word: string): number[] {
		const hit = cache.get(word);
		if (hit) return hit;
		const chars = Array.from(word);
		const n = chars.length;
		const best = new Float64Array(n + 1).fill(Number.NEGATIVE_INFINITY);
		const from = new Int32Array(n + 1).fill(-1);
		const idAt = new Int32Array(n + 1).fill(-1);
		best[0] = 0;
		for (let start = 0; start < n; start++) {
			if (best[start] === Number.NEGATIVE_INFINITY) continue;
			let piece = "";
			let single = false;
			const end = Math.min(n, start + longest);
			for (let stop = start + 1; stop <= end; stop++) {
				piece += chars[stop - 1];
				const id = ids.get(piece);
				if (id === undefined) continue;
				if (stop === start + 1) single = true;
				const score = best[start] + scores[id];
				if (score > best[stop]) {
					best[stop] = score;
					from[stop] = start;
					idAt[stop] = id;
				}
			}
			if (!single) {
				const score = best[start] + unkScore;
				if (score > best[start + 1]) {
					best[start + 1] = score;
					from[start + 1] = start;
					idAt[start + 1] = unk as number;
				}
			}
		}
		const out: number[] = [];
		for (let at = n; at > 0; at = from[at]) {
			// Unknown characters side by side are one <unk>.
			if (idAt[at] === unk && out[out.length - 1] === unk) continue;
			out.push(idAt[at]);
		}
		out.reverse();
		if (cache.size < 50_000) cache.set(word, out);
		return out;
	}

	return function encode(text: string, kind: MeaningKind = "passage"): number[] {
		const input = ((kind === "query" ? MEANING_QUERY_PREFIX : MEANING_PASSAGE_PREFIX) + String(text ?? "")).slice(0, MAX_TEXT_CHARS);
		const room = MEANING_MAX_IDS - 2;
		const out: number[] = [];
		const parts = addedPattern ? input.split(addedPattern) : [input];
		for (let i = 0; i < parts.length && out.length < room; i++) {
			const special = i % 2 === 1 ? added.get(parts[i]) : undefined;
			if (special !== undefined) {
				out.push(special);
				continue;
			}
			const clean = normalize(parts[i]);
			if (!clean) continue;
			// The text is split at its spaces, and each word takes the marker in front (WhitespaceSplit, then Metaspace).
			for (const word of clean.split(" ")) {
				if (!word) continue;
				for (const id of pieces(BAR + word)) out.push(id);
				if (out.length >= room) break;
			}
		}
		out.length = Math.min(out.length, room);
		return [bos, ...out, eos];
	};
}

/**
 * The model's inputs for one text: [1, n] int64 each. One text a run, never
 * padded, so a vector depends on its own text alone and a card embedded
 * again gives the same bytes. `token_type_ids` is sent only to a model that
 * asks for it.
 */
export function meaningFeeds(ids: readonly number[]): {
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

/** A vector made unit length (the norm is at least 1e-12). */
export function unitMeaningVector(values: ArrayLike<number>): Float32Array {
	let sum = 0;
	for (let i = 0; i < values.length; i++) sum += values[i] * values[i];
	const norm = Math.max(Math.sqrt(sum), 1e-12);
	const out = new Float32Array(values.length);
	for (let i = 0; i < values.length; i++) out[i] = values[i] / norm;
	return out;
}

/**
 * The text's vector from the model's `token_embeddings` ([1, n, 768] for one
 * text): the first position (<s>), unit length.
 */
export function clsMeaningVector(hidden: ArrayLike<number>, dims: readonly number[]): Float32Array {
	const dim = dims[dims.length - 1];
	if (dim !== MEANING_DIM) throw new Error(`expected ${MEANING_DIM} numbers a position, got ${dim}`);
	const first = new Float64Array(dim);
	for (let d = 0; d < dim; d++) first[d] = hidden[d];
	return unitMeaningVector(first);
}
