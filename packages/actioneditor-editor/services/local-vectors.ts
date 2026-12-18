/**
 * The vectors of a file on This computer, kept apart from its record.
 *
 * A Local file's vision index (`LocalVisionIndex`, services/local-sources.ts)
 * used to carry its vectors inline: 512 numbers on every face row, 384 on
 * every appearance row and the CLIP stills as one Float32Array, so listing
 * the files read all of them. They now live in the `vectors` store, one
 * block per file and kind (faces, appearance, look), packed as little-endian
 * float32 in the export bundle's layout (lib/source/bundle/format.ts,
 * `vision/vectors/*.f32`): a row keeps its place in the block as `vec`, and
 * the record's `vision.vectors` says each block's stamp, model, dimension
 * and count. A stamp changes with every write of a block, so rows read at
 * one time never take the vectors of another write.
 *
 * Pure: no IndexedDB here. `storeVision` works out what a write puts in the
 * two stores, `visionWithVectors` puts the vectors back on the rows, and
 * `loadVisionVectors` reads them on demand through an injected reader.
 * services/local-sources.ts runs these inside its transactions.
 */

import { bytesToFloats, floatsToBytes, packRowVectors, unpackRowFloats } from "@/lib/source/bundle/format";

export type LocalVectorKind = "faces" | "appearance" | "look";

export const LOCAL_VECTOR_KINDS: readonly LocalVectorKind[] = ["faces", "appearance", "look"];

/** The row kinds: their vectors sit on rows. The look is the clip's own block. */
const ROW_KINDS = ["faces", "appearance"] as const;

/** What a record says of one of its blocks. */
export interface LocalVectorRef {
	/** Changes with every write of the block: rows point into it only while the record's stamp and the block's agree. */
	stamp: string;
	/** The model that made the vectors; null when nothing said (a file moved from version 1, or imported). */
	model: string | null;
	dim: number;
	count: number;
}

export type LocalVectorRefs = Partial<Record<LocalVectorKind, LocalVectorRef>>;

/** One block as the vectors store keeps it, keyed [fileId, kind]. */
export interface LocalVectorRecord extends LocalVectorRef {
	fileId: string;
	kind: LocalVectorKind;
	/** `count` vectors of `dim` floats laid end to end, little-endian float32: a bundle's `.f32` bytes. */
	bytes: Uint8Array;
}

/** A block a write puts in the store; the store adds the file id. */
export type LocalVectorWrite = Omit<LocalVectorRecord, "fileId">;

/** A block read back. Its floats may be shared with a cache: read them, never write to them. */
export interface LocalVectorBlock extends LocalVectorRef {
	vectors: Float32Array;
}

/** The part of a vision index that holds vectors; LocalVisionIndex has all of it. */
export interface VectorVision {
	faces?: unknown[];
	appearance?: unknown[];
	clip?: { model: string; dim: number; times: number[]; embeddings?: Float32Array } | null;
	vectors?: LocalVectorRefs;
}

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
	return !!value && typeof value === "object";
}

/** A row's place in its block, when it has one that fits (unpackRowFloats's rule). */
export function vecOf(row: unknown, ref: LocalVectorRef | null | undefined): number | null {
	if (!ref || !isRow(row)) return null;
	const vec = row.vec;
	return typeof vec === "number" && Number.isInteger(vec) && vec >= 0 && vec < ref.count ? vec : null;
}

/** The length packRowVectors packs at: the first plain-array vector's. */
function packDim(rows: readonly unknown[]): number {
	for (const row of rows) {
		if (isRow(row) && Array.isArray(row.embedding) && row.embedding.length) return row.embedding.length;
	}
	return 0;
}

function packable(row: unknown, dim: number): boolean {
	return dim > 0 && isRow(row) && Array.isArray(row.embedding) && row.embedding.length === dim;
}

/** Rows that carry a vector of their own, of the length a block of them would have. */
function looseRows(rows: readonly unknown[], ref: LocalVectorRef | null | undefined): boolean {
	const pointing = ref ? rows.some((r) => vecOf(r, ref) !== null) : false;
	const dim = pointing && ref ? ref.dim : packDim(rows);
	return rows.some((r) => vecOf(r, pointing ? ref : null) === null && packable(r, dim));
}

/**
 * Rows into a block with packRowVectors: each row whose vector it takes gets
 * its `vec`. A vector it would drop (a typed array, an empty one, another
 * length) stays on its row, so nothing is lost, and a `vec` left there is
 * removed, since it points at nothing. Rows that are not objects are left
 * out, as in a bundle.
 */
function packRows(rows: readonly unknown[]): { rows: Row[]; dim: number; count: number; bytes: Uint8Array | null } {
	const dim = packDim(rows);
	const moving = rows.filter((r) => packable(r, dim));
	const packed = packRowVectors(moving);
	const out: Row[] = [];
	let next = 0;
	for (const row of rows) {
		if (!isRow(row)) continue;
		if (packable(row, dim)) {
			out.push(packed.rows[next]);
			next += 1;
		} else if ("vec" in row) {
			const { vec: _vec, ...rest } = row;
			out.push(rest);
		} else {
			out.push(row);
		}
	}
	return { rows: out, dim: packed.dim, count: packed.count, bytes: packed.bytes };
}

type Clip = NonNullable<VectorVision["clip"]>;

/** A clip whose vectors make one whole block. */
function packableClip(clip: Clip | null | undefined): clip is Clip & { embeddings: Float32Array } {
	return (
		!!clip &&
		clip.embeddings instanceof Float32Array &&
		clip.dim > 0 &&
		Array.isArray(clip.times) &&
		clip.times.length > 0 &&
		clip.embeddings.length === clip.dim * clip.times.length
	);
}

/** Whether any vector still sits on the vision itself, where a write would move it into the vectors store. */
export function hasInlineVectors(vision: VectorVision | null | undefined): boolean {
	if (!vision) return false;
	for (const kind of ROW_KINDS) {
		const rows = vision[kind];
		if (Array.isArray(rows) && looseRows(rows, vision.vectors?.[kind])) return true;
	}
	return packableClip(vision.clip);
}

let stampCount = 0;

/** A new block's stamp: unique in this page, and across pages by time and chance. */
export function newVectorStamp(): string {
	stampCount += 1;
	return `${Date.now().toString(36)}.${stampCount.toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
}

export interface StoreVisionOptions {
	/** The model of a block written now, by kind. Unsaid: a look block takes its clip's model, the rows' blocks null. */
	models?: Partial<Record<LocalVectorKind, string | null>>;
	/** Makes a new block's stamp; tests pass their own. */
	stamp?: () => string;
}

export type StorePlan<V> =
	/** Write `vision` on the record, `put` in the vectors store, and delete the `drop` kinds' blocks. */
	| { ok: true; vision: V; put: LocalVectorWrite[]; drop: LocalVectorKind[] }
	/** Rows point into these blocks and others carry vectors: call again with the blocks' floats. */
	| { ok: false; needs: LocalVectorKind[] }
	/** Rows point into blocks that were written again since they were read: writing them would point them at other vectors. */
	| { ok: false; stale: LocalVectorKind[] };

/**
 * What a write of `vision` puts in the stores, given the blocks the record
 * has now (`current`). Every vector on a row, or on the clip, goes into its
 * kind's block, and the row keeps `vec`; rows that already point into the
 * current block keep it. Rows that point into it while others carry vectors
 * are put together again from the block's floats (`blocks`, asked for with
 * `needs`), so the new block holds both. A vision with no vector of a kind
 * drops that kind's block. Pure; the vision passed in is not changed.
 */
export function storeVision<V extends VectorVision>(
	vision: V | null | undefined,
	current: LocalVectorRefs | null | undefined,
	blocks: Partial<Record<LocalVectorKind, Float32Array>> | null,
	opts: StoreVisionOptions = {},
): StorePlan<V | null | undefined> {
	const now = current ?? {};
	const dropAll = (): StorePlan<V | null | undefined> => ({
		ok: true,
		vision,
		put: [],
		drop: LOCAL_VECTOR_KINDS.filter((k) => now[k]),
	});
	if (!vision) return dropAll();
	const given = vision.vectors ?? {};
	const stamp = opts.stamp ?? newVectorStamp;
	const next: Row = { ...(vision as Row) };
	const refs: LocalVectorRefs = {};
	const put: LocalVectorWrite[] = [];
	const needs: LocalVectorKind[] = [];
	const stale: LocalVectorKind[] = [];
	const model = (kind: LocalVectorKind, fallback: string | null): string | null => {
		const said = opts.models?.[kind];
		return said !== undefined ? said : fallback;
	};

	for (const kind of ROW_KINDS) {
		const rows = vision[kind];
		if (!Array.isArray(rows)) continue;
		const ref = given[kind];
		const pointing = !!ref && rows.some((r) => vecOf(r, ref) !== null);
		if (pointing && ref.stamp !== now[kind]?.stamp) {
			stale.push(kind);
			continue;
		}
		const loose = looseRows(rows, ref);
		if (!loose) {
			// Nothing to pack: the rows keep pointing into the block there is, or have no vectors.
			if (pointing && now[kind]) refs[kind] = now[kind];
			continue;
		}
		let all: unknown[] = rows;
		if (pointing && ref) {
			const floats = blocks?.[kind];
			if (!floats || floats.length !== ref.dim * ref.count) {
				// Asked once; a block that is not there to read is as good as rewritten.
				if (blocks) stale.push(kind);
				else needs.push(kind);
				continue;
			}
			all = unpackRowFloats(rows, floats, ref.dim, ref.count, kind);
		}
		const packed = packRows(all);
		next[kind] = packed.rows;
		if (packed.bytes) {
			const block: LocalVectorWrite = {
				kind,
				stamp: stamp(),
				model: model(kind, null),
				dim: packed.dim,
				count: packed.count,
				bytes: packed.bytes,
			};
			put.push(block);
			refs[kind] = { stamp: block.stamp, model: block.model, dim: block.dim, count: block.count };
		}
	}

	const clip = vision.clip;
	if (clip) {
		const ref = given.look;
		if (packableClip(clip)) {
			const { embeddings, ...kept } = clip;
			const block: LocalVectorWrite = {
				kind: "look",
				stamp: stamp(),
				model: model("look", clip.model ?? null),
				dim: clip.dim,
				count: clip.times.length,
				bytes: floatsToBytes(embeddings),
			};
			put.push(block);
			refs.look = { stamp: block.stamp, model: block.model, dim: block.dim, count: block.count };
			next.clip = kept;
		} else if (!clip.embeddings && ref) {
			const cur = now.look;
			if (!cur || ref.stamp !== cur.stamp || clip.dim !== cur.dim || !Array.isArray(clip.times) || clip.times.length !== cur.count) {
				stale.push("look");
			} else {
				refs.look = cur;
			}
		}
		// Otherwise the clip has vectors that are not one whole block, or none: it stays as it is.
	}

	if (stale.length) return { ok: false, stale };
	if (needs.length) return { ok: false, needs };
	if (Object.keys(refs).length) next.vectors = refs;
	else delete next.vectors;
	return { ok: true, vision: next as V, put, drop: LOCAL_VECTOR_KINDS.filter((k) => now[k] && !refs[k]) };
}

/**
 * The vision with the vectors of the kinds in `blocks` back where they were:
 * a row's `vec` becomes its `embedding` again, the clip gets its
 * `embeddings`. A kind whose block is null or does not match its stamp is
 * read without vectors (rows lose `vec`, the clip is left out). Kinds not in
 * `blocks` keep pointing into theirs.
 */
export function visionWithVectors<V extends VectorVision>(
	vision: V,
	blocks: Partial<Record<LocalVectorKind, LocalVectorBlock | null>>,
): V {
	const refs = vision.vectors;
	if (!refs) return vision;
	const next: Row = { ...(vision as Row) };
	const left: LocalVectorRefs = { ...refs };
	for (const kind of LOCAL_VECTOR_KINDS) {
		if (!(kind in blocks)) continue;
		const ref = refs[kind];
		delete left[kind];
		if (!ref) continue;
		const block = blocks[kind];
		const fits =
			!!block &&
			block.stamp === ref.stamp &&
			block.dim === ref.dim &&
			block.count === ref.count &&
			block.vectors.length === block.dim * block.count;
		if (kind === "look") {
			const clip = vision.clip;
			if (clip && !clip.embeddings) {
				next.clip = fits && block && clip.times.length === block.count && clip.dim === block.dim ? { ...clip, embeddings: block.vectors } : null;
			}
			continue;
		}
		const rows = vision[kind];
		if (!Array.isArray(rows)) continue;
		next[kind] = fits && block ? unpackRowFloats(rows, block.vectors, block.dim, block.count, kind) : unpackRowFloats(rows, undefined, 0, 0, kind);
	}
	if (Object.keys(left).length) next.vectors = left;
	else delete next.vectors;
	return next as V;
}

/** A stored block read back; null when it is not a whole block. */
export function blockOf(raw: unknown): LocalVectorBlock | null {
	if (!isRow(raw)) return null;
	const { stamp, model, dim, count, bytes } = raw as Partial<LocalVectorRecord>;
	if (typeof stamp !== "string" || typeof dim !== "number" || typeof count !== "number") return null;
	if (!Number.isInteger(dim) || !Number.isInteger(count) || dim <= 0 || count <= 0) return null;
	if (!(bytes instanceof Uint8Array) || bytes.byteLength !== dim * count * 4) return null;
	return { stamp, model: typeof model === "string" ? model : null, dim, count, vectors: bytesToFloats(bytes) };
}

/** How a vision's vectors are read: the block, and the vision again when its blocks were written since it was read. */
export interface VectorReader<V extends VectorVision> {
	/** One kind's block, or null. `stamp` is the one the rows point into, so a cached copy can answer. */
	fileVectors: (fileId: string, kind: LocalVectorKind, stamp?: string) => Promise<LocalVectorBlock | null>;
	readVision: (fileId: string) => Promise<V | null>;
}

/** Tries before a vision is read without the vectors that keep changing under it. */
const LOAD_TRIES = 3;

/**
 * The vision with the vectors of `kinds` on it, read from the vectors store
 * now. A vision still in the old form (vectors on its rows) is returned as it
 * is. When a block was written again after the vision was read (another tab,
 * an index saving), the vision is read again and its rows follow the new
 * block. Null when the file is gone.
 */
export async function loadVisionVectors<V extends VectorVision>(
	fileId: string,
	vision: V | null | undefined,
	kinds: readonly LocalVectorKind[],
	reader: VectorReader<V>,
): Promise<V | null> {
	let current = vision ?? null;
	for (let attempt = 0; attempt < LOAD_TRIES; attempt++) {
		if (!current) return null;
		const refs = current.vectors ?? {};
		const wanted = kinds.filter((k) => refs[k]);
		if (!wanted.length) return current;
		const blocks: Partial<Record<LocalVectorKind, LocalVectorBlock>> = {};
		let behind = false;
		for (const kind of wanted) {
			const stamp = refs[kind]?.stamp;
			const block = await reader.fileVectors(fileId, kind, stamp);
			if (!block || block.stamp !== stamp) {
				behind = true;
				break;
			}
			blocks[kind] = block;
		}
		if (!behind) return visionWithVectors(current, blocks);
		current = await reader.readVision(fileId);
	}
	if (!current) return null;
	console.warn("[local-vectors] a file's vectors could not be read; it is read without them:", fileId);
	return visionWithVectors(current, Object.fromEntries(kinds.map((k) => [k, null])));
}

/**
 * Blocks read lately, by file and kind, up to a byte budget, the least
 * recently used going first. An entry answers only for its own stamp, so a
 * block written again (here or in another tab) is read again.
 */
export class VectorCache {
	private readonly entries = new Map<string, LocalVectorBlock>();
	private held = 0;

	constructor(private readonly maxBytes: number) {}

	private static key(fileId: string, kind: LocalVectorKind): string {
		return `${kind}\u0000${fileId}`;
	}

	get(fileId: string, kind: LocalVectorKind, stamp: string): LocalVectorBlock | null {
		const key = VectorCache.key(fileId, kind);
		const hit = this.entries.get(key);
		if (!hit || hit.stamp !== stamp) return null;
		this.entries.delete(key);
		this.entries.set(key, hit);
		return hit;
	}

	set(fileId: string, kind: LocalVectorKind, block: LocalVectorBlock): void {
		this.remove(VectorCache.key(fileId, kind));
		const size = block.vectors.byteLength;
		if (size > this.maxBytes) return;
		this.entries.set(VectorCache.key(fileId, kind), block);
		this.held += size;
		for (const [key, old] of this.entries) {
			if (this.held <= this.maxBytes) break;
			this.entries.delete(key);
			this.held -= old.vectors.byteLength;
		}
	}

	dropFile(fileId: string): void {
		for (const kind of LOCAL_VECTOR_KINDS) this.remove(VectorCache.key(fileId, kind));
	}

	clear(): void {
		this.entries.clear();
		this.held = 0;
	}

	/** Bytes held now. */
	get bytes(): number {
		return this.held;
	}

	private remove(key: string): void {
		const old = this.entries.get(key);
		if (!old) return;
		this.entries.delete(key);
		this.held -= old.vectors.byteLength;
	}
}
