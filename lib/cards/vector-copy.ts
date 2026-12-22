/**
 * lib/cards/vector-copy.ts — one file's card meaning vectors as the small
 * file a person keeps in their own storage (./vector-copies.ts).
 *
 * JSON, so it can be read with any tool: the model and its width, the
 * file's address, a row a vector (its card's id, times, the hash of the words its
 * vector was made from, a line to show), and the vectors as base64 of
 * little-endian float32, laid end to end in the rows' order.
 *
 * Pure, and free of Node and of the browser's storage: the tab packs and
 * reads it, and the server checks it before it is written or handed back.
 */

import type { MeaningBlock, MeaningRow } from "./meaning";

export const VECTOR_COPY_VERSION = 1;
/** Cards one copy holds at most: 2,000 vectors of 768 numbers are about 8 MB as base64. */
export const VECTOR_COPY_MAX_ROWS = 2_000;
/** The widest vector a copy holds. */
export const VECTOR_COPY_MAX_DIM = 4_096;
/** The largest copy, as text. */
export const VECTOR_COPY_MAX_CHARS = 14_000_000;

export interface VectorCopy {
	v: typeof VECTOR_COPY_VERSION;
	model: string;
	dim: number;
	provider: string;
	fileId: string;
	rows: MeaningRow[];
	/** base64 of rows.length × dim little-endian float32. */
	vectors: string;
}

function toBase64(bytes: Uint8Array): string {
	let s = "";
	// In pieces: one call with every byte as an argument overflows the stack.
	for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

function fromBase64(text: string): Uint8Array | null {
	try {
		const s = atob(text);
		const out = new Uint8Array(s.length);
		for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

/** A block as the copy of the file at `address`. Null when it holds nothing, or more than a copy may. */
export function packVectorCopy(address: { provider: string; fileId: string }, block: MeaningBlock | null): VectorCopy | null {
	if (!block || !block.rows.length || block.rows.length > VECTOR_COPY_MAX_ROWS) return null;
	const floats = block.vectors.subarray(0, block.rows.length * block.dim);
	if (floats.length !== block.rows.length * block.dim) return null;
	const bytes = new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);
	return { v: VECTOR_COPY_VERSION, model: block.model, dim: block.dim, provider: address.provider, fileId: address.fileId, rows: block.rows, vectors: toBase64(bytes) };
}

const clean = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");

/**
 * A copy as it was read (parsed JSON), checked: the version, a model and a
 * width, rows of sense, and exactly as many numbers as the rows need.
 * Anything else is null: a file someone edited or another program wrote is
 * never loaded as vectors.
 */
export function readVectorCopy(raw: unknown): VectorCopy | null {
	const c = (raw ?? {}) as Record<string, unknown>;
	if (c.v !== VECTOR_COPY_VERSION) return null;
	const model = clean(c.model, 200);
	const provider = clean(c.provider, 80);
	const fileId = clean(c.fileId, 400);
	const dim = Number(c.dim);
	if (!model || !provider || !fileId || !Number.isInteger(dim) || dim < 1 || dim > VECTOR_COPY_MAX_DIM) return null;
	if (!Array.isArray(c.rows) || !c.rows.length || c.rows.length > VECTOR_COPY_MAX_ROWS || typeof c.vectors !== "string") return null;
	const rows: MeaningRow[] = [];
	for (const item of c.rows) {
		const r = (item ?? {}) as Record<string, unknown>;
		const id = clean(r.id, 600);
		const t0 = Number(r.t0);
		const t1 = Number(r.t1);
		const textHash = clean(r.textHash, 64);
		if (!id || !textHash || !Number.isFinite(t0) || !Number.isFinite(t1) || t0 < 0 || t1 < t0) return null;
		if (r.kind !== "speech" && r.kind !== "scene") return null;
		// `own`: the spoken card's second vector, of its sentence alone (./meaning.ts meaningKey).
		rows.push({ id, kind: r.kind, t0, t1, textHash, snippet: clean(r.snippet, 400), ...(r.own === true ? { own: true as const } : {}) });
	}
	// base64 is 4 characters for every 3 bytes, padded to a multiple of 4.
	const bytes = rows.length * dim * 4;
	if (c.vectors.length !== Math.ceil(bytes / 3) * 4) return null;
	return { v: VECTOR_COPY_VERSION, model, dim, provider, fileId, rows, vectors: c.vectors };
}

/** A checked copy as a block. Null when its vectors are not base64 of the right length, or hold a number that is not one. */
export function blockOfVectorCopy(copy: VectorCopy): MeaningBlock | null {
	const bytes = fromBase64(copy.vectors);
	if (!bytes || bytes.byteLength !== copy.rows.length * copy.dim * 4) return null;
	const vectors = new Float32Array(bytes.buffer, bytes.byteOffset, copy.rows.length * copy.dim).slice();
	for (let i = 0; i < vectors.length; i++) if (!Number.isFinite(vectors[i])) return null;
	return { model: copy.model, dim: copy.dim, rows: copy.rows, vectors };
}
