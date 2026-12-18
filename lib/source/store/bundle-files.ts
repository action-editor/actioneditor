/**
 * Bundle section files for cloud files: the durable copy of a file's records, outside the
 * database and outside a vendor, from which the source store is rebuilt
 * (scripts/rebuild-source-store.ts).
 *
 * Where: the private bucket (post-media-private), under
 * `derived/{canonical id}/`. Every storage cap, usage sum and file listing
 * reads object names under a `{user id}/` prefix (a uuid), so nothing here is
 * counted toward a cap, listed or shown to anyone; nothing here writes the
 * storage_objects ledger either, which is what reconcile, the HighLevel sync
 * and the usage sums of other providers read. test/source-bundle-files.test.ts
 * holds every such function in the migrations to that.
 *
 * Layout: the guest bundle's format family (lib/source/bundle/format.ts):
 * JSON entries beside little-endian float32 blocks whose rows name their
 * vector by position (`vec`), and a manifest.
 *
 *   derived/{id}/manifest.json                     written last; names everything below
 *   derived/{id}/{section}.{digest}.json.gz        file (file + chapters), segments, frames,
 *                                                  persons, cards (cards, signposts, links, ideas)
 *   derived/{id}/{vectors}.{digest}.json.gz        look, faces, appearance, face-people,
 *                                                  appearance-people, speakers: rows and attributes
 *   derived/{id}/{vectors}.{digest}.{n}.f32        their vectors, packed, at most 16 MiB a block
 *
 * A section file is named by the SHA-256 of its content and never edited: a
 * newer one gets a new name, and the manifest, written after every file it
 * names, says which are current. A write that stops part way leaves the last
 * manifest and the files it names as they were, so a reader never sees half a
 * bundle as complete; the files the stopped write left are removed by a later
 * write once they are older than BUNDLE_CLEANUP_GRACE_MS. The same records
 * make the same bytes and the same names, so a second write of unchanged
 * records uploads nothing and leaves the manifest alone.
 *
 * Records are kept in the form the store gives them back
 * (fromStoreRow(toStoreRow(record))), with keys sorted, so a section's bytes
 * do not depend on whether the records came from the builders or from a read.
 *
 * Vectors: the six by-file namespaces (look windows, face and appearance
 * detections, face and appearance people, voices) hold vectors that exist
 * nowhere else since they moved to the store (the look column was dropped
 * 2026-11-14; face, appearance and voice vectors are written to the store
 * only). Without them a bundle could rebuild the text records, which the rows
 * can rebuild too, and not the data that cost GPU time, so the bundle carries
 * them now. They are keyed by the address whose rows made the records, and
 * for a split file by each later part's too (the store names them by
 * address, not canonical id), read whole per address with every attribute of
 * their namespace, at most VECTOR_ROWS_MAX rows a namespace, and read again
 * only when their stamp (the addresses, the frames and persons sections and
 * the file's passes) or their count in the store changed, or after
 * VECTOR_REFRESH_MS. Card meaning vectors (source-card-v2) are not carried: they
 * are made from the card records' text by the meaning model, so the embed
 * lane makes them again from a rebuilt text namespace.
 *
 * Server only (the service role's storage), though nothing here needs Node:
 * gzip is CompressionStream and digests are Web Crypto, so a client chunk
 * that reaches lib/source/store/write.ts reaches this as a lazy chunk too.
 * Behind SOURCE_BUNDLE_WRITE (off by default): `afterRecordsWritten` is the
 * one call the records writer makes.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { BUNDLE_FORMAT, BundleError, bytesToFloats, floatsToBytes } from "@/lib/source/bundle/format";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { POST_MEDIA_BUCKET_PRIVATE } from "@/lib/storage/post-media";
import { LOOK_DIM, LOOK_NAMESPACE, LOOK_SCHEMA, storeFileKey } from "./look";
import { DETECTION_NAMESPACE, detectionSchema, PEOPLE_DIM, PERSON_NAMESPACE, personSchema, SPEAKER_NAMESPACE, speakerSchema } from "./people";
import { canonicalFileKey, type FileRecord, fromStoreRow, RECORD_KINDS, RECORD_SHAPES, type RecordKind, type SourceRecord, toStoreRow } from "./records";
import { canonicalJson, rowDigest } from "./store/query";
import { type StoreFetch, storeQuery, storeRequest } from "./turbopuffer";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

export { BundleError };

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;
type Db = Pick<SupabaseClient, "from" | "rpc">;

export type BundleAddress = { provider: string; fileId: string };

/** The bucket bundles are kept in: private, read with the service role only. */
export const BUNDLE_BUCKET = POST_MEDIA_BUCKET_PRIVATE;
/** Every bundle's folder starts here, outside any `{user id}/` prefix. */
export const DERIVED_PREFIX = "derived/";
export const MANIFEST_NAME = "manifest.json";
/** The guest bundle holds rows in the tab's shapes; this layout holds records. */
export const RECORDS_LAYOUT = "records";
export const RECORDS_LAYOUT_VERSION = 1;
/** A file no manifest names is removed once it is this old (a write still running has not named its files yet). */
export const BUNDLE_CLEANUP_GRACE_MS = 10 * 60_000;
/** The most bytes in one vector block; a larger section is split. */
export const VECTOR_BLOCK_BYTES = 16 * 1024 * 1024;
/** The most rows of one vector namespace for one file; a file past it is not written (a ten-hour file at a still every 2 s is well under). */
export const VECTOR_ROWS_MAX = 200_000;
/** Vector rows in one read: each carries its vector (lib/source/store/rekey.ts reads 500 too). */
const VECTOR_PAGE = 500;
/**
 * Vectors are read again after this long even when their stamp and counts
 * are unchanged: a pass that rewrote a namespace's rows for a file with as
 * many rows as before and records that did not change is caught within it.
 */
export const VECTOR_REFRESH_MS = 7 * 24 * 3_600_000;
/** Failed bundle writes after which a file is no longer set due again, until its next pass. */
export const BUNDLE_MAX_ATTEMPTS = 12;
/** lib/source/store/write.ts RECORD_MARKS (not imported: write.ts imports this module). */
const RECORD_MARKS = "source_record_marks";
/** A storage request the bundle writer gives up on. */
const STORAGE_REQUEST_MS = 120_000;

// ─── Sections ────────────────────────────────────────────────────────────────

export const TEXT_SECTIONS = ["file", "segments", "frames", "persons", "cards"] as const;
export type TextSectionName = (typeof TEXT_SECTIONS)[number];

/** The section each record kind is kept in (the plan's: file + chapters, segments, frames, persons, cards + links + ideas). */
export const SECTION_OF: Readonly<Record<RecordKind, TextSectionName>> = Object.freeze({
	file: "file",
	chapter: "file",
	segment: "segments",
	frame: "frames",
	person: "persons",
	card: "cards",
	signpost: "cards",
	link: "cards",
	idea: "cards",
});

export interface VectorSpec {
	/** The live namespace these rows are rebuilt into. */
	namespace: string;
	/** Its schema, as its writer declares it (lib/source/store/look.ts, people.ts). */
	schema: Readonly<Record<string, unknown>>;
	/** The attribute holding the vector. */
	attribute: string;
	dim: number;
}

/** The by-file vector namespaces (lib/source/store/rekey.ts FILE_NAMESPACES), as sections. */
export const VECTOR_SECTIONS = ["look", "faces", "appearance", "face-people", "appearance-people", "speakers"] as const;
export type VectorSectionName = (typeof VECTOR_SECTIONS)[number];

export const VECTOR_SPECS: Readonly<Record<VectorSectionName, VectorSpec>> = Object.freeze({
	look: { namespace: LOOK_NAMESPACE, schema: LOOK_SCHEMA, attribute: "look", dim: LOOK_DIM },
	faces: { namespace: DETECTION_NAMESPACE.face, schema: detectionSchema("face"), attribute: "v", dim: PEOPLE_DIM.face },
	appearance: { namespace: DETECTION_NAMESPACE.appearance, schema: detectionSchema("appearance"), attribute: "v", dim: PEOPLE_DIM.appearance },
	"face-people": { namespace: PERSON_NAMESPACE.face, schema: personSchema("face"), attribute: "v", dim: PEOPLE_DIM.face },
	"appearance-people": { namespace: PERSON_NAMESPACE.appearance, schema: personSchema("appearance"), attribute: "v", dim: PEOPLE_DIM.appearance },
	speakers: { namespace: SPEAKER_NAMESPACE, schema: speakerSchema(), attribute: "v", dim: PEOPLE_DIM.face },
});

/** Where vectors are read from, by section: the live namespaces unless a trial names its own. */
export type VectorNamespaces = Partial<Record<VectorSectionName, string>>;

const namespaceOf = (name: VectorSectionName, ns?: VectorNamespaces) => ns?.[name] ?? VECTOR_SPECS[name].namespace;

// ─── The manifest ────────────────────────────────────────────────────────────

export interface TextSectionMeta {
	path: string;
	/** SHA-256 of the section's JSON before compression. */
	digest: string;
	/** Bytes stored (gzip) and before compression. */
	bytes: number;
	raw: number;
	count: number;
	kinds: Partial<Record<RecordKind, number>>;
}

export interface VectorFileMeta {
	path: string;
	/** SHA-256 of the content (the JSON before compression; a block's bytes). */
	digest: string;
	bytes: number;
}

export interface VectorSectionMeta {
	namespace: string;
	attribute: string;
	dim: number;
	/** Rows, and how many of them carry a vector. */
	count: number;
	vectors: number;
	/** SHA-256 over the rows file's digest and the blocks' digests. */
	digest: string;
	rows: VectorFileMeta & { raw: number };
	blocks: Array<VectorFileMeta & { rows: number }>;
}

export interface BundleVectorsMeta {
	/** The store key of the address the vectors were read under (lib/source/store/look.ts storeFileKey): the source address's. */
	source: string;
	/** Every store key they were read under: the source address's, then each later part's of a split file. */
	keys: string[];
	/** What the vectors were read for: when it and the counts are unchanged, they are not read again (until VECTOR_REFRESH_MS has passed). */
	stamp: string;
	/** When they were read from the store (ISO). */
	readAt: string;
	counts: Record<VectorSectionName, number>;
	sections: Partial<Record<VectorSectionName, VectorSectionMeta>>;
}

export interface RecordsBundleManifest {
	format: typeof BUNDLE_FORMAT;
	layout: typeof RECORDS_LAYOUT;
	version: number;
	canonical: string;
	/** canonicalFileKey(canonical): every record's `file`. */
	key: string;
	writtenAt: string;
	/** RECORD_SHAPES the records were built in. */
	shapes: Record<RecordKind, number>;
	/** Every record: how many, of which kinds, and SHA-256 over the lines `${id} ${row digest}` in id order. */
	records: { count: number; kinds: Partial<Record<RecordKind, number>>; digest: string };
	sections: Partial<Record<TextSectionName, TextSectionMeta>>;
	/** Null when the writer named no address to read vectors under. */
	vectors: BundleVectorsMeta | null;
}

// ─── Small pieces ────────────────────────────────────────────────────────────

const enc = new TextEncoder();
const dec = new TextDecoder();
const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

/** The bytes in a buffer of their own, as Web Crypto and Blob take them. */
function own(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", own(bytes)));
	return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
	return new Uint8Array(await new Response(new Blob([own(bytes)]).stream().pipeThrough(stream)).arrayBuffer());
}

export const gzip = (bytes: Uint8Array) => pipe(bytes, new CompressionStream("gzip"));
export const gunzip = (bytes: Uint8Array) => pipe(bytes, new DecompressionStream("gzip"));

const CANONICAL_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/** A file's folder: `derived/{canonical id}`. A canonical id is a uuid (a trial's `trial:…` id passes too); anything holding a slash is refused. */
export function bundleFolder(canonicalId: string): string {
	const id = String(canonicalId ?? "").trim();
	if (!CANONICAL_RE.test(id) || id.includes("..")) throw new BundleError(`not a canonical file id: ${JSON.stringify(id).slice(0, 80)}`);
	return `${DERIVED_PREFIX}${id}`;
}

/** Whether a storage object's name is a bundle file. */
export function isDerivedPath(name: string): boolean {
	return String(name).startsWith(DERIVED_PREFIX);
}

/** A record in the form the store gives it back. */
export function normalRecord(record: SourceRecord): SourceRecord {
	return fromStoreRow(toStoreRow(record));
}

/** A record's content digest, as the store keeps it (the `digest` attribute). */
export function recordDigest(record: SourceRecord): string {
	return rowDigest(toStoreRow(record));
}

/** SHA-256 over every record's id and digest, in id order. */
export async function recordsDigest(records: readonly SourceRecord[]): Promise<string> {
	const lines = [...records].sort(byId).map((r) => `${r.id} ${recordDigest(r)}\n`);
	return sha256Hex(enc.encode(lines.join("")));
}

function kindCounts(records: readonly SourceRecord[]): Partial<Record<RecordKind, number>> {
	const out: Partial<Record<RecordKind, number>> = {};
	for (const kind of RECORD_KINDS) {
		const n = records.filter((r) => r.kind === kind).length;
		if (n) out[kind] = n;
	}
	return out;
}

/** A stored row as a bundle keeps it: its id and attributes, nothing the store added (`$dist`), no empty attribute. */
function cleanRow(row: Row): Row {
	const out: Row = {};
	for (const [k, v] of Object.entries(row)) if (!k.startsWith("$") && v !== null && v !== undefined) out[k] = v;
	return out;
}

const wholeVector = (v: unknown, dim: number): v is number[] => Array.isArray(v) && v.length === dim && v.every((n) => typeof n === "number" && Number.isFinite(n));

// ─── Storage ─────────────────────────────────────────────────────────────────

export interface StoredObject {
	path: string;
	/** When it was last written, ms since the epoch; null when the storage does not say. */
	at: number | null;
}

/** Where bundle files are kept: the bucket in production, a directory or memory in a trial or a test. */
export interface BundleStorage {
	/** The bytes, or null when there is no such file. */
	get(path: string): Promise<Uint8Array | null>;
	/** Write, replacing a file of the same name. */
	put(path: string, body: Uint8Array, contentType: string): Promise<void>;
	/** The files directly inside `folder`. */
	list(folder: string): Promise<StoredObject[]>;
	/** The folders directly inside `folder`. */
	folders(folder: string): Promise<string[]>;
	remove(paths: readonly string[]): Promise<void>;
}

/**
 * Bundle files in memory: for tests, and for a trial that should write
 * nothing to storage. `faults.put` makes a write fail (a stopped write).
 */
export function memoryBundleStorage(opts: { now?: () => number } = {}) {
	const now = opts.now ?? Date.now;
	const files = new Map<string, { body: Uint8Array; at: number }>();
	const calls: Array<{ op: "get" | "put" | "list" | "folders" | "remove"; path: string }> = [];
	const faults: { put?: (path: string) => boolean } = {};
	const storage: BundleStorage = {
		async get(path) {
			calls.push({ op: "get", path });
			const f = files.get(path);
			return f ? new Uint8Array(f.body) : null;
		},
		async put(path, body) {
			calls.push({ op: "put", path });
			if (faults.put?.(path)) throw new Error(`storage refused ${path}`);
			files.set(path, { body: new Uint8Array(body), at: now() });
		},
		async list(folder) {
			calls.push({ op: "list", path: folder });
			const prefix = `${folder.replace(/\/+$/, "")}/`;
			return [...files]
				.filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
				.map(([path, f]) => ({ path, at: f.at }))
				.sort((a, b) => (a.path < b.path ? -1 : 1));
		},
		async folders(folder) {
			calls.push({ op: "folders", path: folder });
			const prefix = `${folder.replace(/\/+$/, "")}/`;
			const out = new Set<string>();
			for (const p of files.keys()) {
				if (!p.startsWith(prefix)) continue;
				const rest = p.slice(prefix.length);
				if (rest.includes("/")) out.add(rest.slice(0, rest.indexOf("/")));
			}
			return [...out].sort();
		},
		async remove(paths) {
			for (const p of paths) {
				calls.push({ op: "remove", path: p });
				files.delete(p);
			}
		},
	};
	return { storage, files, calls, faults };
}

/** Bundle files in a Supabase Storage bucket (the private one by default). */
export function supabaseBundleStorage(client: Pick<SupabaseClient, "storage">, bucket: string = BUNDLE_BUCKET): BundleStorage {
	const files = supabaseBucket(bucket, client);
	const entries = async (folder: string) => {
		const out: Array<{ name: string; id: string | null; updated_at: string | null; created_at: string | null }> = [];
		for (let offset = 0; ; offset += 1000) {
			const data = await files.list(folder, { limit: 1000, offset, sortBy: { column: "name", order: "asc" } });
			out.push(...data);
			if (data.length < 1000) return out;
		}
	};
	return {
		get: (path) => files.read(path),
		async put(path, body, contentType) {
			await files.upload(path, own(body), { upsert: true, contentType, cacheControl: "3600" });
		},
		async list(folder) {
			return (await entries(folder))
				.filter((e) => e.id !== null)
				.map((e) => {
					const at = Date.parse(e.updated_at ?? e.created_at ?? "");
					return { path: `${folder}/${e.name}`, at: Number.isFinite(at) ? at : null };
				});
		},
		async folders(folder) {
			return (await entries(folder)).filter((e) => e.id === null).map((e) => e.name);
		},
		async remove(paths) {
			for (let i = 0; i < paths.length; i += 1000) await files.remove(paths.slice(i, i + 1000));
		},
	};
}

let defaultStorage: { url: string; storage: BundleStorage } | null = null;

/** The bucket, through a service client of its own whose every request gives up after STORAGE_REQUEST_MS. */
export async function defaultBundleStorage(env: Env = process.env): Promise<BundleStorage> {
	const url = (env.PUBLIC_SUPABASE_URL ?? "").trim();
	const key = (serviceRoleKey(env) ?? "").trim();
	if (!url || !key) throw new Error("bundle files need PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
	if (defaultStorage?.url === url) return defaultStorage.storage;
	const { createClient } = await import("@supabase/supabase-js");
	const timed: typeof fetch = (input, init) => {
		const limit = AbortSignal.timeout(STORAGE_REQUEST_MS);
		return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
	};
	const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: timed } });
	defaultStorage = { url, storage: supabaseBundleStorage(client) };
	return defaultStorage.storage;
}

// ─── Building sections ───────────────────────────────────────────────────────

export interface BuiltFile {
	/** Name inside the folder. */
	name: string;
	/** What is stored (gzip for JSON). */
	body: Uint8Array;
	contentType: string;
}

export interface BuiltTextSection {
	name: TextSectionName;
	/** The section's JSON, before compression. */
	json: Uint8Array;
	digest: string;
	count: number;
	kinds: Partial<Record<RecordKind, number>>;
}

const fileName = (section: string, digest: string, ext: string) => `${section}.${digest.slice(0, 16)}.${ext}`;

/**
 * A file's records as text sections, in the normal form, keys sorted, ids in
 * order. Refuses records of another file, and an id twice.
 */
export async function textSections(file: { canonical: string; key: string }, records: readonly SourceRecord[]): Promise<BuiltTextSection[]> {
	const seen = new Set<string>();
	const normal = records.map((r) => {
		if (r.file !== file.key || r.canonical !== file.canonical) throw new BundleError(`record ${r.id} belongs to ${r.canonical}, not ${file.canonical}`);
		if (seen.has(r.id)) throw new BundleError(`record ${r.id} is named twice`);
		seen.add(r.id);
		return normalRecord(r);
	});
	normal.sort(byId);
	const out: BuiltTextSection[] = [];
	for (const name of TEXT_SECTIONS) {
		const list = normal.filter((r) => SECTION_OF[r.kind] === name);
		if (!list.length) continue;
		const json = enc.encode(
			canonicalJson({ format: BUNDLE_FORMAT, layout: RECORDS_LAYOUT, version: RECORDS_LAYOUT_VERSION, section: name, canonical: file.canonical, key: file.key, count: list.length, records: list }),
		);
		out.push({ name, json, digest: await sha256Hex(json), count: list.length, kinds: kindCounts(list) });
	}
	return out;
}

/** A text section as the file stored and the manifest's entry for it. */
export async function packTextSection(s: BuiltTextSection): Promise<{ file: BuiltFile; meta: TextSectionMeta }> {
	const body = await gzip(s.json);
	const path = fileName(s.name, s.digest, "json.gz");
	return { file: { name: path, body, contentType: "application/gzip" }, meta: { path, digest: s.digest, bytes: body.byteLength, raw: s.json.byteLength, count: s.count, kinds: s.kinds } };
}

export interface BuiltVectorSection {
	name: VectorSectionName;
	meta: VectorSectionMeta;
	files: BuiltFile[];
}

/**
 * One namespace's rows of a file as a vector section: the rows' ids and
 * attributes as JSON (each row with a whole vector names it by `vec`), the
 * vectors packed as float32 blocks of at most VECTOR_BLOCK_BYTES.
 */
export async function vectorSection(name: VectorSectionName, rows: readonly Row[]): Promise<BuiltVectorSection> {
	const spec = VECTOR_SPECS[name];
	const sorted = rows.map((r) => cleanRow(r)).sort((a, b) => byId({ id: String(a.id) }, { id: String(b.id) }));
	const kept: Row[] = [];
	const vectors: number[][] = [];
	for (const row of sorted) {
		const { [spec.attribute]: vector, ...rest } = row;
		if (wholeVector(vector, spec.dim)) {
			kept.push({ ...rest, vec: vectors.length });
			vectors.push(vector);
		} else kept.push(rest);
	}
	const json = enc.encode(
		canonicalJson({ format: BUNDLE_FORMAT, layout: RECORDS_LAYOUT, version: RECORDS_LAYOUT_VERSION, section: name, namespace: spec.namespace, attribute: spec.attribute, dim: spec.dim, count: kept.length, rows: kept }),
	);
	const rowsDigest = await sha256Hex(json);
	const perBlock = Math.max(1, Math.floor(VECTOR_BLOCK_BYTES / (spec.dim * 4)));
	const blockBytes: Uint8Array[] = [];
	for (let i = 0; i < vectors.length; i += perBlock) {
		const part = vectors.slice(i, i + perBlock);
		const floats = new Float32Array(part.length * spec.dim);
		for (const [j, v] of part.entries()) floats.set(v, j * spec.dim);
		blockBytes.push(floatsToBytes(floats));
	}
	const blockDigests = await Promise.all(blockBytes.map((b) => sha256Hex(b)));
	const digest = await sha256Hex(enc.encode(canonicalJson({ rows: rowsDigest, blocks: blockDigests })));
	const body = await gzip(json);
	const rowsPath = fileName(name, digest, "json.gz");
	const blocks = blockBytes.map((b, i) => ({ path: fileName(name, digest, `${i}.f32`), digest: blockDigests[i], bytes: b.byteLength, rows: b.byteLength / (spec.dim * 4) }));
	return {
		name,
		meta: {
			namespace: spec.namespace,
			attribute: spec.attribute,
			dim: spec.dim,
			count: kept.length,
			vectors: vectors.length,
			digest,
			rows: { path: rowsPath, digest: rowsDigest, bytes: body.byteLength, raw: json.byteLength },
			blocks,
		},
		files: [{ name: rowsPath, body, contentType: "application/gzip" }, ...blockBytes.map((b, i) => ({ name: blocks[i].path, body: b, contentType: "application/octet-stream" }))],
	};
}

/** What a file's vectors are read for: the address they are keyed by, the sections they go with, the passes that wrote them. */
export async function vectorStamp(keys: readonly string[], sections: readonly BuiltTextSection[], records: readonly SourceRecord[]): Promise<string> {
	const file = records.find((r): r is FileRecord => r.kind === "file");
	const digestOf = (name: TextSectionName) => sections.find((s) => s.name === name)?.digest ?? null;
	return sha256Hex(enc.encode(canonicalJson({ keys, frames: digestOf("frames"), persons: digestOf("persons"), passes: file?.passes ?? null })));
}

/** The store keys a manifest's vectors were read under (a manifest from before `keys` names its source only). */
export const vectorKeys = (v: Pick<BundleVectorsMeta, "source"> & { keys?: string[] }): string[] => (v.keys?.length ? v.keys : [v.source]);

// ─── Reading vectors from the store ──────────────────────────────────────────

interface StoreIo {
	env?: Env;
	fetch?: StoreFetch;
}

/** How many rows a namespace holds for one store key. A namespace nothing was written to holds none. */
export async function countVectorRows(namespace: string, key: string, io: StoreIo = {}): Promise<number> {
	try {
		const { json } = await storeRequest(namespace, "/query", { aggregate_by: { n: ["Count"] }, filters: ["file", "Eq", key] }, { ...io, failFast: false });
		return Number((json.aggregations as { n?: unknown } | undefined)?.n) || 0;
	} catch (e) {
		if (e instanceof Error && / 404: /.test(e.message)) return 0;
		throw e;
	}
}

/**
 * Every row a namespace holds for one store key, with every attribute of the
 * section's schema (its vector too), in id order, a page at a time. Sent
 * while the breaker holds reads: it is part of a write.
 */
export async function readVectorRows(name: VectorSectionName, key: string, opts: StoreIo & { namespaces?: VectorNamespaces; max?: number } = {}): Promise<Row[]> {
	const namespace = namespaceOf(name, opts.namespaces);
	const attributes = Object.keys(VECTOR_SPECS[name].schema);
	const max = opts.max ?? VECTOR_ROWS_MAX;
	const out: Row[] = [];
	for (let after = ""; ; ) {
		const [rows] = await storeQuery(
			namespace,
			[
				{
					rank_by: ["id", "asc"],
					filters: after ? ["And", [["file", "Eq", key], ["id", "Gt", after]]] : ["file", "Eq", key],
					limit: VECTOR_PAGE,
					include_attributes: attributes,
				},
			],
			{ env: opts.env, fetch: opts.fetch, failFast: false },
		);
		for (const r of rows) out.push(cleanRow(r));
		if (out.length > max) throw new BundleError(`${namespace} holds more than ${max} rows for one file`);
		if (rows.length < VECTOR_PAGE) return out;
		after = String(rows[rows.length - 1].id);
	}
}

// ─── Writing a bundle ────────────────────────────────────────────────────────

export interface BundleFile {
	/** The canonical file id (source_files.id): the bundle's folder. */
	canonicalId: string;
	/**
	 * The address whose rows made the records (lib/source/store/write.ts
	 * sourceOf). Its store key names the file's vectors; without it the bundle
	 * keeps whatever vectors it had and reads none.
	 */
	source?: BundleAddress | null;
	/** The address whose mark asked for the write, when it differs from `source`: the mark a failed write sets due again. */
	address?: BundleAddress | null;
	/**
	 * A split file's later parts (lib/source/store/write.ts WrittenFile.parts).
	 * Each part's vectors are under its own store key, at its own times, and
	 * are read beside the source's, so a rebuild puts every part's back.
	 */
	parts?: ReadonlyArray<BundleAddress> | null;
}

export interface BundleWriteOptions extends StoreIo {
	/** Where files go: the bucket unless a caller (a trial, a test) names other storage. */
	storage?: BundleStorage;
	now?: () => number;
	/** Where vectors are read from (a trial's own namespaces). */
	namespaces?: VectorNamespaces;
	/** auto: read vectors when their stamp or count changed. refresh: always. keep: never (the last bundle's stay). */
	vectors?: "auto" | "refresh" | "keep";
	graceMs?: number;
}

export interface BundleWrite {
	canonicalId: string;
	/** written: a new manifest. unchanged: the bundle already held these records and vectors; nothing was uploaded. */
	outcome: "written" | "unchanged" | "failed";
	records: number;
	/** Sections uploaded, and kept from the last bundle. */
	sections: { written: string[]; kept: string[] };
	vectors: { read: boolean; rows: number };
	uploaded: { files: number; bytes: number };
	/** Files of earlier bundles removed. */
	removed: number;
	ms: number;
	error?: string;
}

/** A layout newer than this code reads: never overwritten by it. */
class NewerLayoutError extends BundleError {}

function parseManifest(bytes: Uint8Array | null): RecordsBundleManifest | null {
	if (!bytes) return null;
	let m: RecordsBundleManifest;
	try {
		m = JSON.parse(dec.decode(bytes)) as RecordsBundleManifest;
	} catch {
		throw new BundleError("the bundle's manifest is not JSON");
	}
	if (!m || m.format !== BUNDLE_FORMAT || m.layout !== RECORDS_LAYOUT || typeof m.version !== "number") throw new BundleError("not a records bundle manifest");
	if (m.version > RECORDS_LAYOUT_VERSION) throw new NewerLayoutError(`the bundle is layout ${m.version}; this code reads up to ${RECORDS_LAYOUT_VERSION}`);
	return m;
}

/** The manifest a write replaces: none when it cannot be read (the write makes a whole one), but a newer layout stops the write. */
function priorManifest(bytes: Uint8Array | null, folder: string): RecordsBundleManifest | null {
	try {
		return parseManifest(bytes);
	} catch (e) {
		if (e instanceof NewerLayoutError) throw e;
		console.warn(`[source-bundle] ${folder}: the manifest could not be read (${reason(e)}); a whole bundle is written`);
		return null;
	}
}

/** Every file a manifest names, its own name aside. */
export function manifestFiles(m: RecordsBundleManifest | null): string[] {
	if (!m) return [];
	const out: string[] = [];
	for (const s of Object.values(m.sections)) if (s) out.push(s.path);
	for (const v of Object.values(m.vectors?.sections ?? {})) if (v) out.push(v.rows.path, ...v.blocks.map((b) => b.path));
	return out;
}

/** Two manifests that name the same content (the time aside). */
export function sameBundle(a: RecordsBundleManifest | null, b: RecordsBundleManifest | null): boolean {
	if (!a || !b) return false;
	return canonicalJson({ ...a, writtenAt: "" }) === canonicalJson({ ...b, writtenAt: "" });
}

/**
 * The files of a folder a write may remove: named by neither the manifest it
 * wrote nor the one it replaced (a reader may still be reading those), and
 * older than the grace (a write still running has not named its files yet).
 * A file whose age the storage does not give is kept. Pure.
 */
export function cleanupPaths(listed: readonly StoredObject[], keep: ReadonlySet<string>, now: number, graceMs: number = BUNDLE_CLEANUP_GRACE_MS): string[] {
	return listed.filter((o) => !keep.has(o.path) && !o.path.endsWith(`/${MANIFEST_NAME}`) && o.at !== null && now - o.at >= graceMs).map((o) => o.path);
}

const zeroCounts = (): Record<VectorSectionName, number> => Object.fromEntries(VECTOR_SECTIONS.map((n) => [n, 0])) as Record<VectorSectionName, number>;

/**
 * Write a file's records, and the vectors its source address holds in the
 * store, as its bundle: the sections whose content changed, then the
 * manifest, then the files no bundle names any more. Unchanged records and
 * vectors upload nothing. Throws when the storage or the store refuses; the
 * last bundle then stays as it was.
 */
export async function writeFileBundle(file: BundleFile, records: readonly SourceRecord[], opts: BundleWriteOptions = {}): Promise<BundleWrite> {
	const started = Date.now();
	const now = opts.now ?? Date.now;
	const storage = opts.storage ?? (await defaultBundleStorage(opts.env));
	const canonical = String(file.canonicalId ?? "").trim();
	const folder = bundleFolder(canonical);
	const key = await canonicalFileKey(canonical);
	const io: StoreIo = { env: opts.env, fetch: opts.fetch };
	const out: BundleWrite = { canonicalId: canonical, outcome: "unchanged", records: records.length, sections: { written: [], kept: [] }, vectors: { read: false, rows: 0 }, uploaded: { files: 0, bytes: 0 }, removed: 0, ms: 0 };

	const old = priorManifest(await storage.get(`${folder}/${MANIFEST_NAME}`), folder);
	const upload = async (f: BuiltFile) => {
		await storage.put(`${folder}/${f.name}`, f.body, f.contentType);
		out.uploaded.files += 1;
		out.uploaded.bytes += f.body.byteLength;
	};

	// Text sections: upload those whose content differs from the last bundle's; a kept one keeps its entry.
	const built = await textSections({ canonical, key }, records);
	const sections: Partial<Record<TextSectionName, TextSectionMeta>> = {};
	for (const s of built) {
		const held = old?.sections[s.name];
		if (held?.digest === s.digest) {
			sections[s.name] = held;
			out.sections.kept.push(s.name);
			continue;
		}
		const packed = await packTextSection(s);
		await upload(packed.file);
		sections[s.name] = packed.meta;
		out.sections.written.push(s.name);
	}

	// Vectors: read again when their stamp or their counts changed, or they are older than VECTOR_REFRESH_MS.
	// A split file's are under the source's key and each later part's.
	let vectors: BundleVectorsMeta | null = old?.vectors ?? null;
	const mode = opts.vectors ?? "auto";
	const addresses = file.source ? [file.source, ...(file.parts ?? [])] : [];
	if (addresses.length && mode !== "keep") {
		const keys = [...new Set(await Promise.all(addresses.map((a) => storeFileKey(a.provider, a.fileId))))];
		const stamp = await vectorStamp(keys, built, records);
		// The six namespaces at once; one key at a time in each, as one write asks of a namespace.
		const held = await Promise.all(
			VECTOR_SECTIONS.map(async (name) => {
				let n = 0;
				for (const k of keys) n += await countVectorRows(namespaceOf(name, opts.namespaces), k, io);
				return n;
			}),
		);
		const counts = zeroCounts();
		for (const [i, name] of VECTOR_SECTIONS.entries()) counts[name] = held[i];
		const fresh = now() - Date.parse(old?.vectors?.readAt ?? "") < VECTOR_REFRESH_MS;
		const same =
			mode === "auto" &&
			fresh &&
			!!old?.vectors &&
			vectorKeys(old.vectors).join(" ") === keys.join(" ") &&
			old.vectors.stamp === stamp &&
			VECTOR_SECTIONS.every((n) => old.vectors?.counts[n] === counts[n]);
		if (!same) {
			out.vectors.read = true;
			const next: BundleVectorsMeta = { source: keys[0], keys, stamp, readAt: new Date(now()).toISOString(), counts, sections: {} };
			for (const name of VECTOR_SECTIONS) {
				if (!counts[name]) continue;
				const rows: Row[] = [];
				for (const k of keys) rows.push(...(await readVectorRows(name, k, { ...io, namespaces: opts.namespaces })));
				next.counts[name] = rows.length;
				out.vectors.rows += rows.length;
				if (!rows.length) continue;
				const v = await vectorSection(name, rows);
				const kept = old?.vectors?.sections[name];
				if (kept?.digest === v.meta.digest) {
					next.sections[name] = kept;
					out.sections.kept.push(name);
					continue;
				}
				for (const f of v.files) await upload(f);
				next.sections[name] = v.meta;
				out.sections.written.push(name);
			}
			vectors = next;
		}
	}

	const manifest: RecordsBundleManifest = {
		format: BUNDLE_FORMAT,
		layout: RECORDS_LAYOUT,
		version: RECORDS_LAYOUT_VERSION,
		canonical,
		key,
		writtenAt: new Date(now()).toISOString(),
		shapes: { ...RECORD_SHAPES },
		records: { count: records.length, kinds: kindCounts(records), digest: await recordsDigest(records) },
		sections,
		vectors,
	};
	if (sameBundle(old, manifest)) {
		out.ms = Date.now() - started;
		return out;
	}
	// The manifest last: until it is written, readers read the last bundle whole.
	await upload({ name: MANIFEST_NAME, body: enc.encode(`${JSON.stringify(manifest, null, 1)}\n`), contentType: "application/json" });
	out.outcome = "written";

	const keep = new Set([...manifestFiles(manifest), ...manifestFiles(old)].map((p) => `${folder}/${p}`));
	const gone = cleanupPaths(await storage.list(folder), keep, now(), opts.graceMs);
	if (gone.length) {
		await storage.remove(gone);
		out.removed = gone.length;
	}
	out.ms = Date.now() - started;
	return out;
}

// ─── Reading a bundle ────────────────────────────────────────────────────────

export interface BundleVectorSection {
	name: VectorSectionName;
	namespace: string;
	attribute: string;
	dim: number;
	/** The rows as the store held them, each with its vector under `attribute` when it had one. */
	rows: Row[];
}

export interface ReadRecordsBundle {
	manifest: RecordsBundleManifest;
	/** Every record, in id order. */
	records: SourceRecord[];
	/** `keys`: every store key the rows were read under (the source's, then a split file's later parts'). */
	vectors: { source: string; keys: string[]; sections: BundleVectorSection[] } | null;
	/** The records were built in today's shapes (RECORD_SHAPES); false means a rebuild needs a conversion first. */
	current: boolean;
}

async function readChecked(storage: BundleStorage, path: string, digest: string, gz: boolean): Promise<Uint8Array> {
	const stored = await storage.get(path);
	if (!stored) throw new BundleError(`the bundle names ${path}, which is missing: the bundle is not complete`);
	let bytes: Uint8Array;
	try {
		bytes = gz ? await gunzip(stored) : stored;
	} catch {
		throw new BundleError(`${path} could not be read: the bundle is not complete`);
	}
	if ((await sha256Hex(bytes)) !== digest) throw new BundleError(`${path} does not match its digest: the bundle is not complete`);
	return bytes;
}

/**
 * A file's bundle, every file it names read and checked against its digest
 * and counts; null when the file has none. Throws a BundleError when a named
 * file is missing or differs, so a bundle that is not whole is never read as
 * one.
 */
export async function readFileBundle(canonicalId: string, opts: { storage?: BundleStorage; env?: Env } = {}): Promise<ReadRecordsBundle | null> {
	const storage = opts.storage ?? (await defaultBundleStorage(opts.env));
	const canonical = String(canonicalId ?? "").trim();
	const folder = bundleFolder(canonical);
	const manifest = parseManifest(await storage.get(`${folder}/${MANIFEST_NAME}`));
	if (!manifest) return null;
	const key = await canonicalFileKey(canonical);
	if (manifest.canonical !== canonical || manifest.key !== key) throw new BundleError(`the manifest in ${folder} names ${manifest.canonical}`);

	const records: SourceRecord[] = [];
	for (const name of TEXT_SECTIONS) {
		const meta = manifest.sections[name];
		if (!meta) continue;
		const body = JSON.parse(dec.decode(await readChecked(storage, `${folder}/${meta.path}`, meta.digest, true))) as { section?: string; canonical?: string; key?: string; records?: SourceRecord[] };
		const list = Array.isArray(body.records) ? body.records : [];
		if (body.section !== name || body.canonical !== canonical || body.key !== key || list.length !== meta.count) throw new BundleError(`${meta.path} is not the ${name} section the manifest names`);
		for (const r of list) {
			if (r.file !== key || SECTION_OF[r.kind] !== name) throw new BundleError(`${meta.path} holds ${r.id}, which is not a ${name} record of this file`);
			records.push(r);
		}
	}
	records.sort(byId);
	if (records.length !== manifest.records.count || (await recordsDigest(records)) !== manifest.records.digest) {
		throw new BundleError(`the records in ${folder} are not the ones its manifest counts`);
	}

	let vectors: ReadRecordsBundle["vectors"] = null;
	if (manifest.vectors) {
		const sections: BundleVectorSection[] = [];
		for (const name of VECTOR_SECTIONS) {
			const meta = manifest.vectors.sections[name];
			if (!meta) continue;
			const body = JSON.parse(dec.decode(await readChecked(storage, `${folder}/${meta.rows.path}`, meta.rows.digest, true))) as { section?: string; dim?: number; rows?: Row[] };
			const rows = Array.isArray(body.rows) ? body.rows : [];
			if (body.section !== name || body.dim !== meta.dim || rows.length !== meta.count) throw new BundleError(`${meta.rows.path} is not the ${name} rows the manifest names`);
			const blocks: Float32Array[] = [];
			for (const b of meta.blocks) blocks.push(bytesToFloats(await readChecked(storage, `${folder}/${b.path}`, b.digest, false)));
			const floats = new Float32Array(blocks.reduce((n, b) => n + b.length, 0));
			let at = 0;
			for (const b of blocks) {
				floats.set(b, at);
				at += b.length;
			}
			if (floats.length !== meta.vectors * meta.dim) throw new BundleError(`the ${name} vectors in ${folder} are not whole`);
			sections.push({
				name,
				namespace: meta.namespace,
				attribute: meta.attribute,
				dim: meta.dim,
				rows: rows.map((row) => {
					const { vec, ...rest } = row;
					if (typeof vec !== "number" || !Number.isInteger(vec) || vec < 0 || vec >= meta.vectors) return rest;
					return { ...rest, [meta.attribute]: Array.from(floats.subarray(vec * meta.dim, (vec + 1) * meta.dim)) };
				}),
			});
		}
		vectors = { source: manifest.vectors.source, keys: vectorKeys(manifest.vectors), sections };
	}
	const current = RECORD_KINDS.every((k) => manifest.shapes[k] === RECORD_SHAPES[k]);
	return { manifest, records, vectors, current };
}

/** The canonical ids that have a bundle folder. */
export async function listBundleIds(opts: { storage?: BundleStorage; env?: Env } = {}): Promise<string[]> {
	const storage = opts.storage ?? (await defaultBundleStorage(opts.env));
	return storage.folders(DERIVED_PREFIX.replace(/\/$/, ""));
}

/** Remove a file's bundle (plan F3: with its records, once no address names the file). The manifest goes first, so a reader sees no bundle rather than half of one. */
export async function deleteFileBundle(canonicalId: string, opts: { storage?: BundleStorage; env?: Env } = {}): Promise<{ removed: number }> {
	const storage = opts.storage ?? (await defaultBundleStorage(opts.env));
	const folder = bundleFolder(canonicalId);
	const listed = (await storage.list(folder)).map((o) => o.path);
	const manifest = `${folder}/${MANIFEST_NAME}`;
	if (listed.includes(manifest)) await storage.remove([manifest]);
	const rest = listed.filter((p) => p !== manifest);
	if (rest.length) await storage.remove(rest);
	return { removed: listed.length };
}

// ─── The records writer's hook ───────────────────────────────────────────────

/** SOURCE_BUNDLE_WRITE=1 (or true): the records writer also writes each file's bundle. Off by default. */
export function sourceBundleWriteOn(env: Env = process.env): boolean {
	const value = String(env.SOURCE_BUNDLE_WRITE ?? "").trim().toLowerCase();
	return value === "1" || value === "true";
}

export interface BundleHookOptions extends BundleWriteOptions {
	/** The service role's database client, for the mark (lib/supabase/service.ts unless given). */
	db?: Db;
}

async function hookDb(opts: BundleHookOptions): Promise<Db> {
	if (opts.db) return opts.db;
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	return getServiceSupabase();
}

/**
 * Record the bundle's state on the address's mark
 *,
 * making the mark when the address has none. Only the bundle's columns are
 * written: the records' (due_at, attempts) are the writer's.
 */
async function noteBundle(db: Db, address: BundleAddress, patch: Row): Promise<void> {
	const { error } = await db
		.from(RECORD_MARKS)
		.upsert({ provider: address.provider, provider_file_id: address.fileId, ...patch }, { onConflict: "provider,provider_file_id" });
	if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
}

async function bundleAttempts(db: Db, address: BundleAddress): Promise<number> {
	const { data, error } = await db.from(RECORD_MARKS).select("bundle_attempts").eq("provider", address.provider).eq("provider_file_id", address.fileId).maybeSingle();
	if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
	return Number((data as { bundle_attempts?: unknown } | null)?.bundle_attempts) || 0;
}

/**
 * The records writer's hook (lib/source/store/write.ts, once the records it
 * built are in the store): with SOURCE_BUNDLE_WRITE on, write the file's
 * bundle from those records. Never throws. A failure is one "[source-bundle]"
 * line and `bundle_error` on the mark, and the file is marked due again
 * (markRecordsDue) so the sweep writes its records, a no-op, and this again;
 * after BUNDLE_MAX_ATTEMPTS failures in a row it waits for the file's next pass.
 * Null while the flag is off.
 */
export async function afterRecordsWritten(file: BundleFile, records: readonly SourceRecord[], opts: BundleHookOptions = {}): Promise<BundleWrite | null> {
	const env = opts.env ?? process.env;
	if (!sourceBundleWriteOn(env)) return null;
	const markAt = file.address ?? file.source ?? null;
	const now = opts.now ?? Date.now;
	try {
		const out = await writeFileBundle(file, records, { ...opts, env });
		if (markAt) {
			try {
				await noteBundle(await hookDb(opts), markAt, { bundle_at: new Date(now()).toISOString(), bundle_error: null, bundle_attempts: 0 });
			} catch (e) {
				console.warn(`[source-bundle] ${file.canonicalId}: the bundle was written but its mark was not: ${reason(e)}`);
			}
		}
		return out;
	} catch (e) {
		const why = reason(e);
		console.warn(`[source-bundle] the bundle of ${file.canonicalId} was not written: ${why}`);
		if (markAt) {
			try {
				const db = await hookDb(opts);
				const tries = (await bundleAttempts(db, markAt)) + 1;
				await noteBundle(db, markAt, { bundle_error: why, bundle_attempts: tries });
				if (tries < BUNDLE_MAX_ATTEMPTS) {
					const { markRecordsDue } = await import("./write");
					await markRecordsDue(db, [markAt], { now });
				} else console.warn(`[source-bundle] ${file.canonicalId}: ${tries} failed bundle writes in a row; left for the file's next pass`);
			} catch (err) {
				console.warn(`[source-bundle] ${file.canonicalId}: the failure was not kept on the mark either: ${reason(err)}`);
			}
		}
		return {
			canonicalId: file.canonicalId,
			outcome: "failed",
			records: records.length,
			sections: { written: [], kept: [] },
			vectors: { read: false, rows: 0 },
			uploaded: { files: 0, bytes: 0 },
			removed: 0,
			ms: 0,
			error: why,
		};
	}
}
