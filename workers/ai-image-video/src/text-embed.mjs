/**
 * Card meaning vectors on a box: bge-small-en-v1.5 (BAAI, MIT, fp32) on the
 * CPU with onnxruntime-node, through the recipe a tab uses
 * (text-embed-recipe.mjs; the tab's worker is
 * packages/openreel-ui/services/browser-text-embed). A card's ready text or
 * a search query in, 384 numbers of unit length out.
 *
 * embed-cards.mjs calls it: the `source_embed_cards` job (vision-dispatch.mjs,
 * the CPU studio) and a meaning search's query vector (the Salad vision
 * server's POST /control/embed-query).
 *
 * The files bake into /opt/vision-index beside CLIP's;
 * TEXT_EMBED_ONNX and TEXT_EMBED_VOCAB name others (a studio, a test).
 */

import { readFileSync, statSync } from "node:fs";
import { openOrtSession } from "./ort-session.mjs";
import {
	clsVector,
	createTextTokenizer,
	TEXT_EMBED_DIM,
	TEXT_EMBED_FILES,
	TEXT_EMBED_NAME,
	textEmbedFeeds,
} from "./text-embed-recipe.mjs";

export { TEXT_EMBED_DIM, TEXT_EMBED_NAME };

export const TEXT_EMBED_ONNX_PATH = "/opt/vision-index/bge-small-en-v1.5.onnx";
export const TEXT_EMBED_VOCAB_PATH = "/opt/vision-index/bge-small-en-v1.5.vocab.txt";

const INPUTS = ["input_ids", "attention_mask", "token_type_ids"];

export function textEmbedPaths(env = process.env) {
	return { onnx: env.TEXT_EMBED_ONNX || TEXT_EMBED_ONNX_PATH, vocab: env.TEXT_EMBED_VOCAB || TEXT_EMBED_VOCAB_PATH };
}

/** Both pinned files on disk at their pinned sizes (the bake checks their SHA-256): what a box would report as `textEmbed`. */
export function textEmbedReady(env = process.env) {
	const { onnx, vocab } = textEmbedPaths(env);
	try {
		return statSync(onnx).size === TEXT_EMBED_FILES.model.bytes && statSync(vocab).size === TEXT_EMBED_FILES.vocab.bytes;
	} catch {
		return false;
	}
}

let loading = null;

/**
 * The session and tokenizer, opened once. `opts.ort` hands in an
 * onnxruntime-node module (the parity script's, a test's fake); a box
 * imports its own.
 */
export function loadTextEmbed(opts = {}) {
	if (loading) return loading;
	const opening = (async () => {
		const { onnx, vocab } = textEmbedPaths(opts.env);
		if (!textEmbedReady(opts.env)) throw new Error(`bge-small-en-v1.5 is not on disk at ${onnx} and ${vocab}`);
		const ort = opts.ort ?? (await import("onnxruntime-node"));
		const encode = createTextTokenizer(readFileSync(vocab, "utf8"));
		const session = await openOrtSession(onnx, { label: "text-embed", wantCard: false, ort });
		return { ort, encode, session };
	})();
	// A failed open is tried again by the next call.
	opening.catch(() => {
		if (loading === opening) loading = null;
	});
	loading = opening;
	return opening;
}

/**
 * One unit vector per text, laid end to end (`dim` numbers each), one text a
 * run. `kind` is "passage" for card texts (the default) and "query" for
 * what a search types; a query gets bge's instruction in front.
 */
export async function embedTexts(texts, opts = {}) {
	const kind = opts.kind === "query" ? "query" : "passage";
	const { ort, encode, session } = await loadTextEmbed(opts);
	const names = INPUTS.filter((name) => session.inputNames.includes(name));
	const vectors = new Float32Array(texts.length * TEXT_EMBED_DIM);
	for (const [i, text] of texts.entries()) {
		const f = textEmbedFeeds(encode(text, kind));
		const feeds = {};
		for (const name of names) feeds[name] = new ort.Tensor("int64", f[name], f.dims);
		const out = await session.run(feeds);
		const hidden = out.last_hidden_state;
		vectors.set(clsVector(hidden.data, hidden.dims), i * TEXT_EMBED_DIM);
	}
	return { model: TEXT_EMBED_NAME, dim: TEXT_EMBED_DIM, vectors };
}

/** Hand the session back (about 240 MB on the CPU); the next embed opens it again. */
export async function releaseTextEmbed() {
	const open = loading;
	loading = null;
	if (!open) return;
	try {
		const { session } = await open;
		await session.release();
	} catch {
		/* never opened */
	}
}
