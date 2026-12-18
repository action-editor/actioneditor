/**
 * The card meaning job, `source_embed_cards`: card texts in, snowflake-arctic-embed-m-v2.0
 * vectors out (lib/text-embed/shared/recipe.ts), and nothing else. It runs
 * on a box that reports `text_embed` (workers/ai-image-video/src/embed-cards.mjs, the
 * Salad vision image and the free CPU studio), in an editor box's Chrome or
 * in the owner's tab (packages/actioneditor-editor/services/browser-text-embed/cards.ts),
 * routed the way the CLIP sentence windows are (lib/mcp/index-route.ts,
 * lib/fleet/editor-vision-fallback.ts). Every runner gives the same numbers.
 *
 * Nothing here reads the database or keeps a vector. A caller builds the
 * card texts and queues jobs with embedCardsJobArgs; a writer reads a
 * finished job with readEmbedCardsResult (through lib/mcp/job-results.ts
 * readJobResult, since a large result may sit in mcp_job_results) and stores
 * the vectors under EMBED_CARDS_MODEL. The box's copy of the limits and the
 * packing is workers/ai-image-video/src/embed-cards.mjs; test/text-embed-wiring.test.ts
 * holds the two together.
 *
 * Sizes. A job's args go out whole with every poll of the box it is assigned
 * to (app/api/worker/pending/route.ts) and a result comes back in one PATCH
 * or POST: Vercel takes 4.5 MB a body. A vector is 768 float32 numbers,
 * 4,096 base64 characters, about 4.2 KB with its id, so a full job of 128
 * texts answers in about 540 KB and asks with at most 128 KiB of text.
 *
 * Pure, no Node or DOM imports: the server, a tab and the tests read it.
 */

import { MEANING_DIM as TEXT_EMBED_DIM, MEANING_NAME as TEXT_EMBED_NAME, type MeaningKind as TextEmbedKind } from "./shared/multilingual";

/** The job kind. Internal: enqueued by the app, never an MCP tool of its own. */
export const EMBED_CARDS_TOOL = "source_embed_cards";

export function isEmbedCardsTool(tool: string | null | undefined): boolean {
	return tool === EMBED_CARDS_TOOL;
}

/** The vectors this job makes, as a store names them. */
export const EMBED_CARDS_MODEL = TEXT_EMBED_NAME;

/** Texts per job. */
export const EMBED_CARDS_MAX_TEXTS = 128;

/** Characters of text per job, every text together. */
export const EMBED_CARDS_MAX_CHARS = 131_072;

/**
 * Characters of one text. The recipe reads no further (recipe.ts
 * MAX_TEXT_CHARS, 50,000 for a passage), so a longer text is cut here
 * with no change to its vector.
 */
export const EMBED_CARDS_MAX_TEXT_CHARS = 50_000;

/** Characters of a card id. */
export const EMBED_CARDS_MAX_ID_CHARS = 200;

/** How a vector travels: its float32 numbers, little-endian, as base64. */
export const EMBED_CARDS_ENCODING = "f32le-base64";

/** What a search caller is told when no machine can turn its words into a vector. */
export const MEANING_SEARCH_UNAVAILABLE = "meaning search not available right now";

export interface EmbedCardsText {
	id: string;
	text: string;
}

export interface EmbedCardsFile {
	provider: string;
	fileId: string;
}

export interface EmbedCardsArgs {
	texts: EmbedCardsText[];
	kind: TextEmbedKind;
	/** The vector name the caller will store; a runner that makes another refuses the job. */
	model: string;
	/**
	 * The source files the cards come from. Read only for charging, as the
	 * vision passes read theirs (lib/job/requirements.ts); a runner ignores them.
	 */
	files?: EmbedCardsFile[];
}

export interface EmbedCardsVector {
	id: string;
	/** EMBED_CARDS_ENCODING: 768 float32 numbers, unit length. */
	vector: string;
}

export interface EmbedCardsResult {
	ok: true;
	model: string;
	dim: number;
	encoding: typeof EMBED_CARDS_ENCODING;
	vectors: EmbedCardsVector[];
	where: "box" | "browser";
}

// ─── Packing ─────────────────────────────────────────────────────────────────

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = (() => {
	const index = new Int16Array(128).fill(-1);
	for (let i = 0; i < B64.length; i++) index[B64.charCodeAt(i)] = i;
	return index;
})();

function bytesToBase64(bytes: Uint8Array): string {
	let out = "";
	let i = 0;
	for (; i + 2 < bytes.length; i += 3) {
		const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
		out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
	}
	const rest = bytes.length - i;
	if (rest === 1) {
		const n = bytes[i] << 16;
		out += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}==`;
	} else if (rest === 2) {
		const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
		out += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}${B64[(n >> 6) & 63]}=`;
	}
	return out;
}

function base64ToBytes(text: string): Uint8Array | null {
	if (text.length % 4 !== 0) return null;
	const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
	const bytes = new Uint8Array((text.length / 4) * 3 - pad);
	let o = 0;
	for (let i = 0; i < text.length; i += 4) {
		let n = 0;
		for (let j = 0; j < 4; j++) {
			const c = text.charCodeAt(i + j);
			if (c === 61 && i + j >= text.length - pad) {
				n <<= 6;
				continue;
			}
			const v = c < 128 ? B64_INDEX[c] : -1;
			if (v < 0) return null;
			n = (n << 6) | v;
		}
		if (o < bytes.length) bytes[o++] = (n >> 16) & 255;
		if (o < bytes.length) bytes[o++] = (n >> 8) & 255;
		if (o < bytes.length) bytes[o++] = n & 255;
	}
	return bytes;
}

/** A vector as EMBED_CARDS_ENCODING. */
export function packVector(values: ArrayLike<number>): string {
	const bytes = new Uint8Array(values.length * 4);
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, values[i], true);
	return bytesToBase64(bytes);
}

/** EMBED_CARDS_ENCODING back to numbers: null unless it is `dim` finite float32 numbers. */
export function unpackVector(text: unknown, dim: number = TEXT_EMBED_DIM): Float32Array | null {
	if (typeof text !== "string") return null;
	const bytes = base64ToBytes(text);
	if (!bytes || bytes.length !== dim * 4) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const out = new Float32Array(dim);
	for (let i = 0; i < dim; i++) {
		const v = view.getFloat32(i * 4, true);
		if (!Number.isFinite(v)) return null;
		out[i] = v;
	}
	return out;
}

// ─── Args ────────────────────────────────────────────────────────────────────

function cleanId(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/**
 * A job's args as a runner reads them, or why it refuses them. Runners check
 * what the queue side already made sure of, so a hand-made row cannot send
 * a box more than one job's worth.
 */
export function parseEmbedCardsArgs(
	args: unknown,
): { ok: true; texts: EmbedCardsText[]; kind: TextEmbedKind } | { ok: false; error: string } {
	const a = (args ?? {}) as Record<string, unknown>;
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
	const seen = new Set<string>();
	const texts: EmbedCardsText[] = [];
	let chars = 0;
	for (const [i, raw] of a.texts.entries()) {
		const item = (raw ?? {}) as Record<string, unknown>;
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
 * Card texts as the args of as few jobs as the limits allow, in order. A text
 * longer than the recipe reads is cut where the recipe would stop; an item
 * without an id or a text, or with an id already seen, is skipped and named.
 */
export function embedCardsJobArgs(
	items: readonly { id: unknown; text: unknown }[],
	opts: { files?: readonly EmbedCardsFile[]; kind?: TextEmbedKind; maxTexts?: number; maxChars?: number } = {},
): { jobs: EmbedCardsArgs[]; skipped: { id: string; reason: string }[] } {
	const maxTexts = Math.max(1, Math.min(EMBED_CARDS_MAX_TEXTS, Math.floor(opts.maxTexts ?? EMBED_CARDS_MAX_TEXTS)));
	const maxChars = Math.max(EMBED_CARDS_MAX_TEXT_CHARS, Math.min(EMBED_CARDS_MAX_CHARS, Math.floor(opts.maxChars ?? EMBED_CARDS_MAX_CHARS)));
	const files = (opts.files ?? [])
		.filter((f) => f && typeof f.provider === "string" && typeof f.fileId === "string" && f.provider && f.fileId)
		.map((f) => ({ provider: f.provider, fileId: f.fileId }));
	const kind = opts.kind ?? "passage";
	const jobs: EmbedCardsArgs[] = [];
	const skipped: { id: string; reason: string }[] = [];
	const seen = new Set<string>();
	let texts: EmbedCardsText[] = [];
	let chars = 0;
	const flush = () => {
		if (!texts.length) return;
		jobs.push({ texts, kind, model: EMBED_CARDS_MODEL, ...(files.length ? { files } : {}) });
		texts = [];
		chars = 0;
	};
	for (const item of items) {
		const id = cleanId(item?.id);
		if (!id || id.length > EMBED_CARDS_MAX_ID_CHARS) {
			skipped.push({ id, reason: "no usable id" });
			continue;
		}
		if (seen.has(id)) {
			skipped.push({ id, reason: "id listed twice" });
			continue;
		}
		if (typeof item.text !== "string" || !item.text.trim()) {
			skipped.push({ id, reason: "no text" });
			continue;
		}
		seen.add(id);
		const text = item.text.slice(0, EMBED_CARDS_MAX_TEXT_CHARS);
		if (texts.length >= maxTexts || chars + text.length > maxChars) flush();
		texts.push({ id, text });
		chars += text.length;
	}
	flush();
	return { jobs, skipped };
}

// ─── Result ──────────────────────────────────────────────────────────────────

/** A runner's answer: one packed vector per text, in the args' order. */
export function embedCardsResult(
	texts: readonly EmbedCardsText[],
	vectors: Float32Array,
	where: EmbedCardsResult["where"],
	dim: number = TEXT_EMBED_DIM,
): EmbedCardsResult {
	if (vectors.length !== texts.length * dim) {
		throw new Error(`${texts.length} texts gave ${vectors.length / dim} vectors`);
	}
	return {
		ok: true,
		model: EMBED_CARDS_MODEL,
		dim,
		encoding: EMBED_CARDS_ENCODING,
		vectors: texts.map((t, i) => ({ id: t.id, vector: packVector(vectors.subarray(i * dim, (i + 1) * dim)) })),
		where,
	};
}

/**
 * A finished job's vectors by card id, for the writer, or null when the
 * result is not this job's shape (another model, another size, a stub not
 * yet read back through readJobResult). A vector that does not decode is
 * left out, so a writer stores what came back whole.
 */
export function readEmbedCardsResult(result: unknown): { model: string; vectors: Map<string, Float32Array> } | null {
	const r = (result ?? {}) as Record<string, unknown>;
	if (r.ok !== true || r.model !== EMBED_CARDS_MODEL || r.dim !== TEXT_EMBED_DIM || r.encoding !== EMBED_CARDS_ENCODING) return null;
	if (!Array.isArray(r.vectors)) return null;
	const vectors = new Map<string, Float32Array>();
	for (const raw of r.vectors) {
		const item = (raw ?? {}) as Record<string, unknown>;
		const id = cleanId(item.id);
		const vector = unpackVector(item.vector);
		if (id && vector) vectors.set(id, vector);
	}
	return { model: EMBED_CARDS_MODEL, vectors };
}
