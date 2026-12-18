/**
 * CLIP's text tokenizer, from the model's own tokenizer.json, for a box:
 * the tab gets the same ids from transformers.js, and the two must agree or
 * a query embedded on a box would not match windows a tab searches
 * (test/clip-tokenizer.test.ts holds a set of ids).
 *
 * Lower case, runs of space made one, split into words / digits /
 * punctuation runs, each taken as its UTF-8 bytes and joined by byte-pair merges with "</w>" on its last
 * piece; start and end tokens around at most 77 ids. No padding: one query
 * at a time.
 *
 * No imports: `createClipTokenizer` takes the parsed tokenizer.json.
 */

export const CLIP_TEXT_MAX = 77;

const WORD = /<\|startoftext\|>|<\|endoftext\|>|'s|'t|'re|'ve|'m|'ll|'d|[\p{L}]+|[\p{N}]|[^\s\p{L}\p{N}]+/gu;

/** CLIP's byte alphabet: printable Latin-1 bytes stand for themselves, the rest take the next free code from 256. */
function byteAlphabet() {
	const out = new Array(256);
	let next = 256;
	for (let b = 0; b < 256; b++) {
		const own = (b >= 33 && b <= 126) || (b >= 161 && b <= 172) || (b >= 174 && b <= 255);
		out[b] = String.fromCharCode(own ? b : next++);
	}
	return out;
}

export function createClipTokenizer(json) {
	const alphabet = byteAlphabet();
	const utf8 = new TextEncoder();
	const vocab = new Map(Object.entries(json?.model?.vocab ?? {}));
	const ranks = new Map();
	for (const [i, merge] of (json?.model?.merges ?? []).entries()) {
		ranks.set(Array.isArray(merge) ? merge.join(" ") : merge, i);
	}
	const start = vocab.get("<|startoftext|>");
	const end = vocab.get("<|endoftext|>");
	if (start === undefined || end === undefined || ranks.size === 0) {
		throw new Error("not a CLIP tokenizer.json");
	}
	const cache = new Map();

	function bpe(word) {
		const hit = cache.get(word);
		if (hit) return hit;
		// The word as its UTF-8 bytes in CLIP's alphabet, so any script splits into known pieces.
		const chars = Array.from(utf8.encode(word), (b) => alphabet[b]);
		let parts = chars.slice(0, -1).concat(`${chars[chars.length - 1]}</w>`);
		while (parts.length > 1) {
			let best = -1;
			let bestRank = Number.POSITIVE_INFINITY;
			for (let i = 0; i < parts.length - 1; i++) {
				const rank = ranks.get(`${parts[i]} ${parts[i + 1]}`);
				if (rank !== undefined && rank < bestRank) {
					bestRank = rank;
					best = i;
				}
			}
			if (best < 0) break;
			const a = parts[best];
			const b = parts[best + 1];
			const next = [];
			for (let i = 0; i < parts.length; i++) {
				if (i < parts.length - 1 && parts[i] === a && parts[i + 1] === b) {
					next.push(a + b);
					i += 1;
				} else {
					next.push(parts[i]);
				}
			}
			parts = next;
		}
		const ids = parts.map((p) => vocab.get(p) ?? end);
		if (cache.size < 20_000) cache.set(word, ids);
		return ids;
	}

	/** The ids for one query, start and end tokens included, at most 77. */
	return function encode(text) {
		const clean = String(text ?? "").normalize("NFC").replace(/\s+/g, " ").toLowerCase();
		const ids = [start];
		for (const m of clean.matchAll(WORD)) {
			const word = m[0];
			if (word === "<|startoftext|>") ids.push(start);
			else if (word === "<|endoftext|>") ids.push(end);
			else ids.push(...bpe(word));
			if (ids.length >= CLIP_TEXT_MAX - 1) break;
		}
		ids.length = Math.min(ids.length, CLIP_TEXT_MAX - 1);
		ids.push(end);
		return ids;
	};
}
