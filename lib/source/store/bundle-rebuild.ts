/**
 * The source store made again from bundle files (plan safeguard F1;
 * scripts/rebuild-source-store.ts).
 *
 * A rebuild writes a bundle's records to a text namespace through the same
 * store write the records writer uses (putRecords: each row with its digest,
 * applied only when it changed) and its vector rows to the by-file vector
 * namespaces with the schema their writers declare. A verify compares, by id
 * and digest, what a bundle holds with what the namespaces hold, and writes
 * nothing: text records by the `digest` attribute the store keeps, vector
 * rows by a digest of their attributes and their vector at 32-bit precision
 * (the store keeps 16 bits, which 32 hold exactly).
 *
 * Where: the live namespaces only when asked for (`--production`) and only
 * with a key the organization check tells as production's; otherwise trial
 * namespaces of their own name (`{prefix}-text`, `{prefix}-look`, ...), which
 * the script deletes when asked. Card meaning vectors are not in a bundle:
 * the embed lane makes them again from the rebuilt text namespace.
 *
 * Server only (the store key), no Node module.
 */

import {
	type BundleVectorSection,
	type ReadRecordsBundle,
	readVectorRows,
	recordDigest,
	VECTOR_SECTIONS,
	VECTOR_SPECS,
	type VectorSectionName,
} from "./bundle-files";
import { CARD_NAMESPACE, type SourceRecord, TEXT_NAMESPACE } from "./records";
import { canonicalJson, hash64 } from "./store/query";
import { turbopufferStore } from "./store/tpuf";
import { STORE_MAX_ROWS, type StoreFetch, type StoreRow, storeQuery, storeRequest, storeUpsert } from "./turbopuffer";

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

export const STORE_ROLES = ["text", "card", ...VECTOR_SECTIONS] as const;
export type StoreRole = (typeof STORE_ROLES)[number];
export type StoreNamespaces = Record<StoreRole, string>;

/** Vector rows in one rebuild write: a 512-number row is about 10 KB as JSON. */
const VECTOR_WRITE_ROWS = 500;

export class RebuildRefused extends Error {}

/** The namespaces the app reads and writes. */
export function liveNamespaces(): StoreNamespaces {
	const out = { text: TEXT_NAMESPACE, card: CARD_NAMESPACE } as StoreNamespaces;
	for (const name of VECTOR_SECTIONS) out[name] = VECTOR_SPECS[name].namespace;
	return out;
}

export function isLiveNamespace(namespace: string): boolean {
	return Object.values(liveNamespaces()).includes(namespace);
}

const PREFIX_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;

/** A trial's own namespaces: `{prefix}-{role}`. A prefix that could be taken for a live namespace's is refused. */
export function trialNamespaces(prefix: string): StoreNamespaces {
	const p = String(prefix ?? "").trim();
	if (!PREFIX_RE.test(p) || p.startsWith("source")) {
		throw new RebuildRefused(`a trial prefix is 3 to 48 lower-case letters, digits and dashes, not starting with "source": ${JSON.stringify(p).slice(0, 60)}`);
	}
	const out = {} as StoreNamespaces;
	for (const role of STORE_ROLES) out[role] = `${p}-${role}`;
	if (Object.values(out).some(isLiveNamespace)) throw new RebuildRefused(`the prefix ${p} names a live namespace`);
	return out;
}

export interface RebuildTarget {
	kind: "live" | "trial";
	namespaces: StoreNamespaces;
	/** A trial's prefix; null for the live namespaces. */
	prefix: string | null;
}

/**
 * Where a rebuild writes, or a verify reads. Pure.
 *
 *   - `production`: the live namespaces. A write needs the organization check
 *     to say production; a verify only reads, so it does not.
 *   - `into`: the trial namespaces of that prefix (to resume a rebuild, or to
 *     verify one).
 *   - neither: a write goes to new trial namespaces (`rebuild-{stamp}`); a
 *     verify reads the live namespaces.
 */
export function rebuildTarget(input: { write: boolean; production: boolean; into: string | null; org: "dev" | "production" | "unknown"; stamp: string }): RebuildTarget {
	if (input.production) {
		if (input.into) throw new RebuildRefused("--production is the live namespaces; it does not take --into");
		if (input.write && input.org !== "production") {
			throw new RebuildRefused(`--production writes the live namespaces, and this key's organization is ${input.org}, not production's`);
		}
		return { kind: "live", namespaces: liveNamespaces(), prefix: null };
	}
	if (input.into) return { kind: "trial", namespaces: trialNamespaces(input.into), prefix: input.into };
	if (!input.write) return { kind: "live", namespaces: liveNamespaces(), prefix: null };
	const prefix = `rebuild-${input.stamp}`;
	return { kind: "trial", namespaces: trialNamespaces(prefix), prefix };
}

// ─── Rebuild ─────────────────────────────────────────────────────────────────

interface Io {
	env?: Env;
	fetch?: StoreFetch;
}

export interface FileRebuild {
	canonicalId: string;
	records: number;
	/** Text rows the store applied (an unchanged one is skipped by its digest). */
	written: number;
	vectors: Partial<Record<VectorSectionName, number>>;
	/** Vector rows the bundle holds without a vector, not written. */
	withoutVector: number;
	requests: number;
	ms: number;
}

/** Write one bundle's records and vector rows to these namespaces. Throws when the store refuses. */
export async function rebuildFile(bundle: ReadRecordsBundle, ns: StoreNamespaces, io: Io = {}): Promise<FileRebuild> {
	const started = Date.now();
	const out: FileRebuild = { canonicalId: bundle.manifest.canonical, records: bundle.records.length, written: 0, vectors: {}, withoutVector: 0, requests: 0, ms: 0 };
	if (bundle.records.length) {
		const store = turbopufferStore({ env: io.env, fetch: io.fetch, textNamespace: ns.text, cardNamespace: ns.card });
		const put = await store.putRecords(bundle.records);
		out.written = put.written;
		out.requests += put.requests;
	}
	for (const section of bundle.vectors?.sections ?? []) {
		const spec = VECTOR_SPECS[section.name];
		const rows = section.rows.filter((r) => Array.isArray(r[spec.attribute])) as StoreRow[];
		out.withoutVector += section.rows.length - rows.length;
		for (let i = 0; i < rows.length; i += VECTOR_WRITE_ROWS) {
			const put = await storeUpsert(ns[section.name], rows.slice(i, i + VECTOR_WRITE_ROWS), { distance_metric: "cosine_distance", schema: spec.schema }, io);
			out.requests += put.requests;
		}
		if (rows.length) out.vectors[section.name] = rows.length;
	}
	out.ms = Date.now() - started;
	return out;
}

// ─── Verify ──────────────────────────────────────────────────────────────────

export interface Comparison {
	expected: number;
	held: number;
	same: number;
	/** In the bundle, not in the store. */
	missing: string[];
	/** In both, with another digest. */
	changed: string[];
	/** In the store, not in the bundle (written after it, or never removed). */
	extra: string[];
}

/** Two id → digest maps compared. Pure. */
export function compareDigests(expected: ReadonlyMap<string, string>, held: ReadonlyMap<string, string>): Comparison {
	const out: Comparison = { expected: expected.size, held: held.size, same: 0, missing: [], changed: [], extra: [] };
	for (const [id, digest] of expected) {
		const there = held.get(id);
		if (there === undefined) out.missing.push(id);
		else if (there !== digest) out.changed.push(id);
		else out.same += 1;
	}
	for (const id of held.keys()) if (!expected.has(id)) out.extra.push(id);
	out.missing.sort();
	out.changed.sort();
	out.extra.sort();
	return out;
}

export const comparisonOk = (c: Comparison) => !c.missing.length && !c.changed.length && !c.extra.length;

/** The digests a bundle's records have in the store. */
export function expectedTextDigests(records: readonly SourceRecord[]): Map<string, string> {
	return new Map(records.map((r) => [r.id, recordDigest(r)]));
}

/** A vector row's digest: its attributes and its vector at 32-bit precision, `$` keys and empty attributes aside. Pure. */
export function vectorRowDigest(row: Row, attribute: string): string {
	const clean: Row = {};
	for (const [k, v] of Object.entries(row)) {
		if (k.startsWith("$") || k === "vec" || v === null || v === undefined) continue;
		clean[k] = k === attribute && Array.isArray(v) ? v.map((n) => Math.fround(Number(n))) : v;
	}
	return hash64(canonicalJson(clean));
}

export function expectedVectorDigests(section: Pick<BundleVectorSection, "rows" | "attribute">): Map<string, string> {
	return new Map(section.rows.filter((r) => Array.isArray(r[section.attribute])).map((r) => [String(r.id), vectorRowDigest(r, section.attribute)]));
}

/** id → digest of every text row a namespace holds for one file key. A namespace nothing was written to holds none. */
export async function heldTextDigests(namespace: string, key: string, io: Io = {}): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for (let after = ""; ; ) {
		const [rows] = await storeQuery(
			namespace,
			[{ rank_by: ["id", "asc"], filters: after ? ["And", [["file", "Eq", key], ["id", "Gt", after]]] : ["file", "Eq", key], limit: STORE_MAX_ROWS, include_attributes: ["digest"] }],
			{ ...io, failFast: false },
		);
		for (const r of rows) out.set(String(r.id), String(r.digest ?? ""));
		if (rows.length < STORE_MAX_ROWS) return out;
		after = String(rows[rows.length - 1].id);
	}
}

/** id → digest of every row a vector namespace holds for one store key. */
export async function heldVectorDigests(name: VectorSectionName, namespace: string, key: string, io: Io = {}): Promise<Map<string, string>> {
	const rows = await readVectorRows(name, key, { ...io, namespaces: { [name]: namespace }, max: Number.POSITIVE_INFINITY });
	const attribute = VECTOR_SPECS[name].attribute;
	return new Map(rows.filter((r) => Array.isArray(r[attribute])).map((r) => [String(r.id), vectorRowDigest(r, attribute)]));
}

export interface FileVerify {
	canonicalId: string;
	text: Comparison;
	vectors: Partial<Record<VectorSectionName, Comparison>>;
	ok: boolean;
}

/** One bundle against what these namespaces hold for its file. Reads only. */
export async function verifyFile(bundle: ReadRecordsBundle, ns: StoreNamespaces, io: Io = {}): Promise<FileVerify> {
	const text = compareDigests(expectedTextDigests(bundle.records), await heldTextDigests(ns.text, bundle.manifest.key, io));
	const vectors: FileVerify["vectors"] = {};
	// Every key the bundle read its vectors under: the source's, and a split file's later parts'.
	const keys = bundle.vectors?.keys ?? [];
	if (keys.length) {
		for (const name of VECTOR_SECTIONS) {
			const section = bundle.vectors?.sections.find((s) => s.name === name);
			const expected = section ? expectedVectorDigests(section) : new Map<string, string>();
			const held = new Map<string, string>();
			for (const key of keys) for (const [id, digest] of await heldVectorDigests(name, ns[name], key, io)) held.set(id, digest);
			if (expected.size || held.size) vectors[name] = compareDigests(expected, held);
		}
	}
	const ok = comparisonOk(text) && Object.values(vectors).every((c) => !c || comparisonOk(c));
	return { canonicalId: bundle.manifest.canonical, text, vectors, ok };
}

// ─── Trial namespaces ────────────────────────────────────────────────────────

/** Delete a trial's namespaces. Refuses a live one. Returns the ones deleted; one never made is not an error. */
export async function deleteTrialNamespaces(ns: StoreNamespaces, io: Io = {}): Promise<string[]> {
	const deleted: string[] = [];
	for (const namespace of Object.values(ns)) {
		if (isLiveNamespace(namespace)) throw new RebuildRefused(`${namespace} is a live namespace; a trial's delete never touches one`);
		try {
			await storeRequest(namespace, "", undefined, { ...io, method: "DELETE" });
			deleted.push(namespace);
		} catch (e) {
			if (!(e instanceof Error && / 404: /.test(e.message))) throw e;
		}
	}
	return deleted;
}
