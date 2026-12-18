/**
 * The card meaning job on a box (`source_embed_cards`) and a search query's
 * vector for the app, both with bge-small-en-v1.5 on the CPU
 * (text-embed.mjs). The app's half is lib/text-embed/cards-job.ts: the same
 * limits and the same packing, held together by
 * test/text-embed-wiring.test.ts, so a box, an editor's Chrome and a tab give
 * one answer.
 *
 * A job: `{ texts: [{ id, text }], kind: "passage", model }` in,
 * `{ ok, model, dim, encoding: "f32le-base64", vectors: [{ id, vector }], where: "box" }`
 * out. Nothing is saved here; the app stores what the job returns.
 *
 * A query (POST /control/embed-query on the Salad vision server): one text
 * with bge's query instruction, answered beside the job slot like CLIP's
 * /control/embed-text, one at a time.
 */

import { embedTexts, textEmbedReady } from "./text-embed.mjs";
import { TEXT_EMBED_DIM, TEXT_EMBED_NAME } from "./text-embed-recipe.mjs";

export const EMBED_CARDS_TOOL = "source_embed_cards";
export const EMBED_CARDS_MODEL = TEXT_EMBED_NAME;
export const EMBED_CARDS_MAX_TEXTS = 128;
export const EMBED_CARDS_MAX_CHARS = 131_072;
export const EMBED_CARDS_MAX_TEXT_CHARS = 50_000;
export const EMBED_CARDS_MAX_ID_CHARS = 200;
export const EMBED_CARDS_ENCODING = "f32le-base64";

/** Both pinned files on disk: what the heartbeat reports as `textEmbed`. */
export function textEmbedFilesReady(env = process.env) {
	return textEmbedReady(env);
}

/** A vector as the job returns it: float32 numbers, little-endian, base64. */
export function packVector(values) {
	const bytes = new Uint8Array(values.length * 4);
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, values[i], true);
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function cleanId(value) {
	return typeof value === "string" ? value.trim() : "";
}

/** As lib/text-embed/cards-job.ts parseEmbedCardsArgs: the texts and kind, or why the job is refused. */
export function parseEmbedCardsArgs(args) {
	const a = args ?? {};
	const model = a.model;
	if (model !== undefined && model !== EMBED_CARDS_MODEL) {
		return { ok: false, error: `this runner makes ${EMBED_CARDS_MODEL}, the job asks for ${String(model)}` };
	}
	const kind = a.kind === undefined ? "passage" : a.kind;
	if (kind !== "passage" && kind !== "query") return { ok: false, error: "kind is passage or query" };
	if (!Array.isArray(a.texts) || a.texts.length === 0) return { ok: false, error: "texts is required" };
	if (a.texts.length > EMBED_CARDS_MAX_TEXTS) {
		return { ok: false, error: `at most ${EMBED_CARDS_MAX_TEXTS} texts a job, this one has ${a.texts.length}` };
	}
	const seen = new Set();
	const texts = [];
	let chars = 0;
	for (const [i, raw] of a.texts.entries()) {
		const item = raw ?? {};
		const id = cleanId(item.id);
		if (!id || id.length > EMBED_CARDS_MAX_ID_CHARS) return { ok: false, error: `texts[${i}] needs an id of 1 to ${EMBED_CARDS_MAX_ID_CHARS} characters` };
		if (seen.has(id)) return { ok: false, error: `texts[${i}]: id ${id} is listed twice` };
		seen.add(id);
		if (typeof item.text !== "string" || !item.text.trim()) return { ok: false, error: `texts[${i}] (${id}) has no text` };
		if (item.text.length > EMBED_CARDS_MAX_TEXT_CHARS) {
			return { ok: false, error: `texts[${i}] (${id}) is longer than ${EMBED_CARDS_MAX_TEXT_CHARS} characters` };
		}
		chars += item.text.length;
		texts.push({ id, text: item.text });
	}
	if (chars > EMBED_CARDS_MAX_CHARS) {
		return { ok: false, error: `at most ${EMBED_CARDS_MAX_CHARS} characters of text a job, this one has ${chars}` };
	}
	return { ok: true, texts, kind };
}

/**
 * Run one job. `deps.embedTexts` is the embedder (text-embed.mjs's by
 * default; a test hands in a stub with the same reply). Throws on args a box
 * must not run, so the job ends as an error with the reason.
 */
export async function runEmbedCards(args, deps = {}) {
	const parsed = parseEmbedCardsArgs(args);
	if (!parsed.ok) throw new Error(parsed.error);
	const embed = typeof deps.embedTexts === "function" ? deps.embedTexts : embedTexts;
	const out = await embed(
		parsed.texts.map((t) => t.text),
		{ kind: parsed.kind },
	);
	const dim = Number(out?.dim);
	if (out?.model !== EMBED_CARDS_MODEL || dim !== TEXT_EMBED_DIM) {
		throw new Error(`the text model answered ${out?.model ?? "nothing"} at ${out?.dim ?? "?"} numbers`);
	}
	const vectors = out.vectors;
	if (!vectors || vectors.length !== parsed.texts.length * dim) {
		throw new Error(`${parsed.texts.length} texts gave ${vectors ? vectors.length / dim : 0} vectors`);
	}
	return {
		ok: true,
		model: EMBED_CARDS_MODEL,
		dim,
		encoding: EMBED_CARDS_ENCODING,
		vectors: parsed.texts.map((t, i) => ({ id: t.id, vector: packVector(vectors.subarray(i * dim, (i + 1) * dim)) })),
		where: "box",
	};
}

let queryChain = Promise.resolve();

/**
 * One search query's vector, for the control route: `{ ok, model, dim,
 * embedding }` or `{ ok: false, error }`. Queries run one after another, on
 * the session a job uses (one text at a time, a few milliseconds each).
 */
export function runTextEmbedQuery(body = {}, deps = {}) {
	// Embedded as sent: the tokenizer drops the spaces around it itself, and
	// a wider trim than its own could change the vector.
	const query = typeof body?.query === "string" ? body.query : "";
	if (!query.trim()) return Promise.resolve({ ok: false, error: "query required" });
	const ready = typeof deps.ready === "function" ? deps.ready : textEmbedReady;
	if (!ready()) return Promise.resolve({ ok: false, error: "bge-small-en-v1.5 is not on this box" });
	const embed = typeof deps.embedTexts === "function" ? deps.embedTexts : embedTexts;
	const run = queryChain.then(async () => {
		const out = await embed([query], { kind: "query" });
		if (out?.model !== EMBED_CARDS_MODEL || Number(out?.dim) !== TEXT_EMBED_DIM || out.vectors?.length !== TEXT_EMBED_DIM) {
			return { ok: false, error: "the text model gave no vector" };
		}
		return { ok: true, model: EMBED_CARDS_MODEL, dim: TEXT_EMBED_DIM, embedding: Array.from(out.vectors) };
	});
	queryChain = run.then(
		() => {},
		() => {},
	);
	return run.catch((e) => ({ ok: false, error: e?.message ?? String(e) }));
}
