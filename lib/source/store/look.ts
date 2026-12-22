/**
 * Look-alike windows (CLIP ViT-B/32, 512 numbers) in the source store: the
 * first kind that lives there and nowhere else (plan Track D). Postgres keeps
 * one row per window with its times and no vector
 * (`source_segment_embeddings`: what resume and "is this file indexed" read);
 * the vectors are written, searched and read back here. A window is written
 * to the store before its row, so a row always has its record, and a store
 * that refuses a write fails the save: the pass saves that chunk again.
 * scripts/export-look-windows.ts compares rows against records per file.
 *
 * One namespace for every file's windows, each record naming its file by a
 * hash, so no file id, name, URL or account id is sent. A search names the
 * files its caller can reach, as the database function did with its file
 * list. The plan's namespace per user waits for file identity (C3): today a
 * window belongs to a provider file, not to an account.
 */

import { fanOut } from "./fan-out";
import { STORE_MAX_ROWS, type StoreFetch, type StoreRow, storeQuery, storeRequest, storeUpsert } from "./turbopuffer";

export const LOOK_NAMESPACE = "source-look-clip-v1";
export const LOOK_DIM = 512;
export const LOOK_MODEL = "clip_vit_b32";

/** Declared on every write: the first one makes the namespace. Vectors are kept at 16 bits. */
export const LOOK_SCHEMA = {
	file: { type: "string" },
	model: { type: "string" },
	t0_ms: { type: "int" },
	t1_ms: { type: "int" },
	look: { type: `[${LOOK_DIM}]f16`, ann: true },
} as const;

type Env = Record<string, string | undefined>;

/**
 * A file's name in the store: 20 hex of sha256 over provider and file id.
 * Web Crypto, not node:crypto: lib/source/vision/segments.ts is also bundled
 * for the browser, where this module is reached but never run.
 */
export async function storeFileKey(provider: string, fileId: string): Promise<string> {
	const bytes = new TextEncoder().encode(`${provider}\u0000${fileId}`);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
}

const toMs = (sec: unknown) => Math.round((Number(sec) || 0) * 1000);

/** One record per window start, so a window made again replaces the one before, as its row does. */
export function lookWindowId(fileKey: string, t0Sec: number): string {
	return `${fileKey}:w:${toMs(t0Sec)}`;
}

export interface LookWindow {
	t0?: number;
	t1?: number;
	/** Unit length, as the row stores it. */
	embedding?: number[];
}

/** The records for a file's windows; a window without a whole vector is left out. */
export async function lookRecords(provider: string, fileId: string, windows: LookWindow[]): Promise<StoreRow[]> {
	const file = await storeFileKey(provider, fileId);
	const rows: StoreRow[] = [];
	for (const w of windows) {
		const v = w.embedding;
		if (!Array.isArray(v) || v.length !== LOOK_DIM || !v.every((n) => Number.isFinite(n))) continue;
		rows.push({
			id: lookWindowId(file, Number(w.t0) || 0),
			file,
			model: LOOK_MODEL,
			t0_ms: toMs(w.t0),
			t1_ms: toMs(w.t1),
			look: v,
		});
	}
	return rows;
}

/** Write a file's windows to the store. Throws when the store refuses them. */
async function putLookWindowsHere(
	provider: string,
	fileId: string,
	windows: LookWindow[],
	opts: { env?: Env; fetch?: StoreFetch } = {},
): Promise<{ rows: number; requests: number }> {
	const rows = await lookRecords(provider, fileId, windows);
	if (!rows.length) return { rows: 0, requests: 0 };
	return storeUpsert(LOOK_NAMESPACE, rows, { distance_metric: "cosine_distance", schema: LOOK_SCHEMA }, opts);
}

type StoreOpts = { env?: Env; fetch?: StoreFetch };
type FileRef = { provider: string; fileId: string };

/** Files named in one query's filter; more files run as more queries in the same request. */
export const LOOK_FILES_PER_QUERY = 400;

const timeFilters = (fromSec?: number | null, toSec?: number | null): unknown[] => [
	...(typeof fromSec === "number" && Number.isFinite(fromSec) ? [["t1_ms", "Gte", toMs(fromSec)]] : []),
	...(typeof toSec === "number" && Number.isFinite(toSec) ? [["t0_ms", "Lte", toMs(toSec)]] : []),
];

const allOf = (filters: unknown[]): unknown => (filters.length === 1 ? filters[0] : ["And", filters]);

export interface LookHit extends FileRef {
	t0: number;
	t1: number;
	/** Cosine similarity, 1 − distance. */
	score: number;
}

/**
 * The windows nearest a vector among these files' (the files the caller may
 * reach), best first. A window overlapping [fromSec, toSec] when given.
 */
export async function searchLookWindows(
	input: { files: FileRef[]; embedding: number[]; fromSec?: number | null; toSec?: number | null; limit: number },
	opts: StoreOpts = {},
): Promise<LookHit[]> {
	if (input.embedding.length !== LOOK_DIM) throw new Error(`a ${input.embedding.length}-d vector cannot search ${LOOK_DIM}-d windows`);
	const byKey = new Map<string, FileRef>();
	for (const f of input.files) byKey.set(await storeFileKey(f.provider, f.fileId), { provider: f.provider, fileId: f.fileId });
	const keys = [...byKey.keys()];
	if (!keys.length) return [];
	const limit = Math.max(1, Math.min(STORE_MAX_ROWS, Math.floor(input.limit)));
	const queries: Array<Record<string, unknown>> = [];
	for (let i = 0; i < keys.length; i += LOOK_FILES_PER_QUERY) {
		const some = keys.slice(i, i + LOOK_FILES_PER_QUERY);
		queries.push({
			rank_by: ["look", "ANN", input.embedding],
			filters: allOf([some.length === 1 ? ["file", "Eq", some[0]] : ["file", "In", some], ...timeFilters(input.fromSec, input.toSec)]),
			limit,
			include_attributes: ["file", "t0_ms", "t1_ms"],
		});
	}
	const hits: LookHit[] = [];
	for (const rows of await storeQuery(LOOK_NAMESPACE, queries, opts)) {
		for (const r of rows) {
			const file = byKey.get(String(r.file));
			if (!file) continue;
			hits.push({ ...file, t0: Number(r.t0_ms) / 1000, t1: Number(r.t1_ms) / 1000, score: 1 - (Number(r.$dist) || 0) });
		}
	}
	return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export interface StoredLookWindow {
	t0: number;
	t1: number;
	/** Present when asked for. */
	embedding?: number[];
}

/**
 * A file's windows in time order, read back from the store: all of them, or
 * those overlapping [fromSec, toSec], with their vectors when `vectors`.
 */
export async function readLookWindows(
	input: FileRef & { fromSec?: number | null; toSec?: number | null; vectors?: boolean; max?: number },
	opts: StoreOpts = {},
): Promise<StoredLookWindow[]> {
	const file = await storeFileKey(input.provider, input.fileId);
	const max = Math.max(1, input.max ?? 50_000);
	// With vectors a page is kept small: 512 numbers a row as JSON.
	const page = Math.min(max, input.vectors ? 1000 : STORE_MAX_ROWS);
	const out: StoredLookWindow[] = [];
	let after = -1;
	while (out.length < max) {
		const [rows] = await storeQuery(
			LOOK_NAMESPACE,
			[
				{
					rank_by: ["t0_ms", "asc"],
					filters: allOf([["file", "Eq", file], ["t0_ms", "Gt", after], ...timeFilters(input.fromSec, input.toSec)]),
					limit: Math.min(page, max - out.length),
					include_attributes: ["t0_ms", "t1_ms", ...(input.vectors ? ["look"] : [])],
				},
			],
			opts,
		);
		for (const r of rows) {
			out.push({
				t0: Number(r.t0_ms) / 1000,
				t1: Number(r.t1_ms) / 1000,
				...(input.vectors && Array.isArray(r.look) ? { embedding: r.look as number[] } : {}),
			});
		}
		if (rows.length < page) break;
		after = Number(rows[rows.length - 1].t0_ms);
	}
	return out;
}

/** The vectors of a file's windows at these starts (seconds), in no fixed order. */
export async function lookVectorsAt(file: FileRef, t0s: number[], opts: StoreOpts = {}): Promise<StoredLookWindow[]> {
	const key = await storeFileKey(file.provider, file.fileId);
	const ids = [...new Set(t0s.map((t) => lookWindowId(key, t)))];
	if (!ids.length) return [];
	const queries: Array<Record<string, unknown>> = [];
	for (let i = 0; i < ids.length; i += 500) {
		queries.push({ rank_by: ["t0_ms", "asc"], filters: ["id", "In", ids.slice(i, i + 500)], limit: 500, include_attributes: ["t0_ms", "t1_ms", "look"] });
	}
	return (await storeQuery(LOOK_NAMESPACE, queries, opts)).flat().flatMap((r) =>
		Array.isArray(r.look) ? [{ t0: Number(r.t0_ms) / 1000, t1: Number(r.t1_ms) / 1000, embedding: r.look as number[] }] : [],
	);
}

/**
 * For each stretch of a file, the vectors of up to `max` windows that overlap
 * it (a window that only touches its edge does not), in the order asked.
 */
export async function lookVectorsInRanges(
	file: FileRef,
	ranges: Array<{ t0: number; t1: number }>,
	max: number,
	opts: StoreOpts = {},
): Promise<number[][][]> {
	if (!ranges.length) return [];
	const key = await storeFileKey(file.provider, file.fileId);
	const queries = ranges.map((r) => ({
		rank_by: ["t0_ms", "asc"],
		filters: ["And", [["file", "Eq", key], ["t0_ms", "Lt", toMs(r.t1)], ["t1_ms", "Gt", toMs(r.t0)]]],
		limit: Math.max(1, max),
		include_attributes: ["look"],
	}));
	return (await storeQuery(LOOK_NAMESPACE, queries, opts)).map((rows) =>
		rows.flatMap((r) => (Array.isArray(r.look) ? [r.look as number[]] : [])),
	);
}

/** Windows whose vectors make the centre a file's windows are measured against; a shorter file uses them all. */
export const LOOK_CENTRE_SAMPLES = 256;
/** The most windows of a file that are measured, from its start (what the database function measured). */
export const LOOK_CENTRALITY_MAX = 4000;

/**
 * How like the file's centre each window is (cosine), in time order: the
 * centre is the mean of up to LOOK_CENTRE_SAMPLES windows spread evenly over
 * the file, and one search by that centre gives every window's likeness
 * without reading its vector back.
 */
export async function lookCentrality(file: FileRef, opts: StoreOpts = {}): Promise<Array<{ t0: number; t1: number; likeness: number }>> {
	const windows = await readLookWindows({ ...file, max: LOOK_CENTRALITY_MAX }, opts);
	if (!windows.length) return [];
	const step = Math.max(1, windows.length / LOOK_CENTRE_SAMPLES);
	const picked: number[] = [];
	for (let i = 0; i < windows.length && picked.length < LOOK_CENTRE_SAMPLES; i += step) picked.push(windows[Math.floor(i)].t0);
	const vectors = (await lookVectorsAt(file, picked, opts)).flatMap((w) => (w.embedding?.length === LOOK_DIM ? [w.embedding] : []));
	if (!vectors.length) return [];
	const centre = new Array<number>(LOOK_DIM).fill(0);
	for (const v of vectors) for (let i = 0; i < LOOK_DIM; i++) centre[i] += v[i];
	const norm = Math.hypot(...centre);
	if (!(norm > 0)) return [];
	const last = windows[windows.length - 1].t0;
	const hits = await searchLookWindows({ files: [file], embedding: centre.map((n) => n / norm), toSec: last, limit: windows.length }, opts);
	return hits.map((h) => ({ t0: h.t0, t1: h.t1, likeness: h.score })).sort((a, b) => a.t0 - b.t0);
}

/** How many windows the store holds for a file. */
export async function countLookWindows(provider: string, fileId: string, opts: { env?: Env; fetch?: StoreFetch } = {}): Promise<number> {
	const { json } = await storeRequest(
		LOOK_NAMESPACE,
		"/query",
		{ aggregate_by: { n: ["Count"] }, filters: ["file", "Eq", await storeFileKey(provider, fileId)] },
		opts,
	);
	const n = (json.aggregations as { n?: unknown } | undefined)?.n;
	return typeof n === "number" ? n : 0;
}

/** `putLookWindowsHere` for every account that holds the file, the current person's included (./fan-out.ts). */
export async function putLookWindows(...a: Parameters<typeof putLookWindowsHere>): ReturnType<typeof putLookWindowsHere> {
	return fanOut({ provider: a[0], fileId: a[1] }, () => putLookWindowsHere(...a));
}
