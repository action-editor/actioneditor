/**
 * The source store in turbopuffer. Server only: every request goes through
 * lib/source/store/turbopuffer.ts, which holds the key and the outage
 * breaker (plan F4). A read the breaker holds, or one that fails, comes back
 * as `complete: false` with the pass named in `notSearched`, never as an
 * empty answer. Writes are always sent.
 *
 * What the API does, from its docs (read 2026-11-16) and the D0 trial:
 *   - write: POST /v2/namespaces/:ns with `upsert_rows`, `schema`,
 *     `distance_metric`, `upsert_condition` (filter syntax, the incoming value
 *     as {"$ref_new": attr}; a row not yet stored is written unconditionally;
 *     a skipped row costs no write bytes) and `delete_by_filter` (answers
 *     `rows_affected`); an id once a request (https://turbopuffer.com/docs/write).
 *   - query: POST /v2/namespaces/:ns/query with `rank_by` (["id", "asc"],
 *     [attr, "BM25", words], ["Sum", [...]], [attr, "ANN", vector]),
 *     `filters`, `limit` (at most 10,000), `include_attributes`; `queries`
 *     runs up to 16 in one request; `$dist` is the BM25 score or the vector
 *     distance (https://turbopuffer.com/docs/query, /docs/fts).
 *   - delete a namespace: DELETE /v2/namespaces/:ns
 *     (https://turbopuffer.com/docs/delete-namespace).
 *
 * A second write of the same records is a no-op: every row carries the
 * digest of its content, and the write's condition applies a row only when
 * the stored digest differs. Measured: such a write answers rows_affected 0
 * and is billed no bytes written; like any conditional write it is billed a
 * query (the minimum, 1.28 GB queried, per request).
 *
 * Consistency (read 2026-11-16). The query docs give `consistency`
 * "default: {'level': 'strong'}", which "Searches all unindexed writes and
 * updates the cache. This ensures the query includes all data written before
 * the query started"; eventual "Searches at most 128MiB of unindexed writes"
 * and serves a cached view up to 60 s old; in a multi-query "The consistency
 * parameter must be set at the root level of the request, not on individual
 * subqueries" (https://turbopuffer.com/docs/query). Writes "are committed to
 * object storage upon successful return", and delete_by_filter finds its ids
 * on a snapshot, so "newly qualifying documents that were inserted or updated
 * between the two phases will be missed" (Read Committed;
 * https://turbopuffer.com/docs/guarantees). "Over 99.8% of queries return
 * consistent data, however staleness of about 100ms can be observed during
 * (rare) scaling/failover operations" is the eventual level's figure: the
 * query docs give it under eventual, and the guarantees page's "Consistent
 * Reads" gives it after "can be configured for performance at the cost of
 * read consistency". Nothing here reads eventually, so it does not explain
 * the one Dev trial read in five that still listed records straight after
 * deleteFileRecords (plan, D2 trial): that read was strong, and the cause is
 * unknown. A writer's own reads (an internal fileRecords, existingIds,
 * cardVectorStamps) name `{"level": "strong"}` themselves, one query to a
 * request, so the level stays strong whatever the default becomes; the
 * stale-removal risk that is left is noted at lib/source/store/write.ts
 * syncRecords, and what a removal by filter misses is found by
 * scripts/source-store-orphans.ts.
 */

import { KIND_CODES } from "../records/ids";
import { CARD_NAMESPACE, cardMeaningSchema, fromStoreRow, TEXT_NAMESPACE, TEXT_SCHEMA } from "../records/namespaces";
import type { RecordKind, SourceRecord } from "../records/types";
import { isStoreUnavailable, STORE_WRITE_ROWS, type StoreFetch, storeQuery, storeRequest } from "../turbopuffer";
import { clampLimit, DIGEST, type Filter, LONG_WORDS, MAX_ROWS, mergeRows, planSearch, readFilter, recordFilters, TEXT_ROW_ATTRIBUTES } from "./query";
import { assertQueryVector, cardsOfVectorHits, recordRows, type StoreRow, vectorRows } from "./rows";
import { assertScope, fileKeyOf, filesIn, readable, scopeNotes, skipped } from "./scope";
import {
	CARD_MEANING_DIM,
	type CardVectorStamp,
	type DeleteResult,
	type FileReadAccess,
	type FileRecordsOptions,
	MEANINGS_PASS,
	OWN_VECTOR_SUFFIX,
	type PutResult,
	type Read,
	type ReadNotes,
	RECORDS_PASS,
	type ScopeFile,
	type SearchHit,
	type SearchQuery,
	type SourceStore,
	type StoreScope,
	StoreScopeError,
	type VectorHit,
	type VectorQuery,
} from "./types";

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

/** The text namespace's schema as written: the plan's (records/namespaces.ts) and the digest a write's condition compares. */
export const TEXT_STORE_SCHEMA = Object.freeze({ ...TEXT_SCHEMA, [DIGEST]: { type: "string" } });
/** The card namespace's schema as written: the plan's at CARD_MEANING_DIM, the hash of the text each vector was made from, and the digest. */
export const CARD_STORE_SCHEMA = Object.freeze({
	...cardMeaningSchema(CARD_MEANING_DIM),
	text_hash: { type: "string", filterable: false },
	[DIGEST]: { type: "string" },
});

/** A writer's read: every write that returned before it is in its answer (the store's default, named so it stays so). */
const STRONG = Object.freeze({ level: "strong" });

/** Apply a written row only when its content changed, or the stored row has no digest. */
export const WRITE_IF_CHANGED = Object.freeze(["Or", [[DIGEST, "NotEq", { $ref_new: DIGEST }], [DIGEST, "Eq", null]]]);

/**
 * Files named in one query's filter; more run as more queries, packed into
 * requests of 16 slots by storeQuery. scripts/source-store-trial.ts measured
 * one word search (2026-11-16, Dev organization, aws-us-east-1) at 31 ms for
 * 1 file key, 36 to 45 ms for 2,001, 54 to 59 ms for 5,001 and 82 ms for
 * 20,001 (450 KB sent), the same whether the keys went in one query or in
 * queries of 2,000; so every file the gate can name (MAX_REACHABLE_KEYS,
 * 20,000) goes in one query, which takes one of the namespace's 16 slots
 * instead of eleven.
 */
export const TEXT_FILES_PER_QUERY = 20_000;

export interface TurbopufferStoreOptions {
	env?: Env;
	fetch?: StoreFetch;
	/** Namespaces other than the plan's (a trial writes to its own). */
	textNamespace?: string;
	cardNamespace?: string;
	filesPerQuery?: number;
}

export interface TurbopufferStore extends SourceStore {
	readonly backend: "turbopuffer";
	readonly textNamespace: string;
	readonly cardNamespace: string;
}

const failure = (e: unknown) =>
	isStoreUnavailable(e) ? e.message : `the store did not answer: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`;

const notFound = (e: unknown) => e instanceof Error && / 404: /.test(e.message);

/** Ids named in one removal (lib/source/store/people.ts removes detections the same way). */
const IDS_PER_DELETE = 500;
const CARD_CODES: ReadonlySet<string> = new Set(Object.values(KIND_CODES.card));
/** A card record's id: `<file key>:<card code>:…`; its meaning vector has the same id. */
const isCardId = (id: string) => CARD_CODES.has(id.split(":")[1] ?? "");

/** A row the scope lets through: its file in scope and inside the stretches the person may read. */
function inScope(scope: StoreScope, row: Row): boolean {
	const file = scope.files.get(String(row.file));
	return !!file && readable(file, Number(row.t0_ms), Number(row.t1_ms));
}

export function turbopufferStore(opts: TurbopufferStoreOptions = {}): TurbopufferStore {
	const textNs = opts.textNamespace ?? TEXT_NAMESPACE;
	const cardNs = opts.cardNamespace ?? CARD_NAMESPACE;
	const per = Math.max(1, Math.floor(opts.filesPerQuery ?? TEXT_FILES_PER_QUERY));
	const io = { env: opts.env, fetch: opts.fetch };

	const groups = (files: readonly ScopeFile[]): ScopeFile[][] => {
		const out: ScopeFile[][] = [];
		for (let i = 0; i < files.length; i += per) out.push(files.slice(i, i + per));
		return out;
	};

	const write = async (namespace: string, rows: readonly StoreRow[], extra: Row): Promise<PutResult> => {
		let requests = 0;
		let written = 0;
		let unchanged: number | null = 0;
		for (let i = 0; i < rows.length; i += STORE_WRITE_ROWS) {
			const chunk = rows.slice(i, i + STORE_WRITE_ROWS);
			const { json } = await storeRequest(namespace, "", { upsert_rows: chunk, upsert_condition: WRITE_IF_CHANGED, ...extra }, io);
			requests += 1;
			// Measured: a write whose condition skipped every row answers rows_affected 0 and leaves
			// rows_upserted out; a write of upserts alone counts the same rows in both.
			const count = json.rows_upserted ?? json.rows_affected;
			const n = Number(count);
			if (count !== undefined && Number.isFinite(n)) {
				written += n;
				if (unchanged !== null) unchanged += chunk.length - n;
			} else {
				written += chunk.length;
				unchanged = null;
			}
		}
		return { rows: rows.length, requests, written, unchanged };
	};

	/**
	 * Every row passing a filter, in id order, a page of 10,000 at a time. A
	 * writer's read (`strong`) names the strong level; each page is one query
	 * to a request, so the level sits at the request's root, as the store asks.
	 */
	const allRows = async (
		filter: Filter,
		attributes: readonly string[] | null,
		failFast: boolean,
		opts: { strong?: boolean; namespace?: string } = {},
	): Promise<Row[]> => {
		const out: Row[] = [];
		let after: string | null = null;
		for (;;) {
			const filters: Filter = after === null ? filter : ["And", [filter, ["id", "Gt", after]]];
			const [rows] = await storeQuery(
				opts.namespace ?? textNs,
				[
					{
						rank_by: ["id", "asc"],
						filters,
						limit: MAX_ROWS,
						...(attributes ? { include_attributes: [...attributes] } : {}),
						...(opts.strong ? { consistency: STRONG } : {}),
					},
				],
				{ ...io, failFast },
			);
			out.push(...rows);
			if (rows.length < MAX_ROWS) return out;
			after = String(rows[rows.length - 1].id);
		}
	};

	return {
		backend: "turbopuffer",
		textNamespace: textNs,
		cardNamespace: cardNs,

		async putRecords(records: readonly SourceRecord[]): Promise<PutResult> {
			return write(textNs, recordRows(records), { schema: TEXT_STORE_SCHEMA });
		},

		async fileRecords(file: string, o: FileRecordsOptions & FileReadAccess): Promise<Read<SourceRecord>> {
			const key = await fileKeyOf(file);
			let target: Pick<ScopeFile, "key" | "ranges"> = { key };
			let notes: ReadNotes = { complete: true };
			const internal = o.internal === true;
			if (!internal) {
				assertScope(o.scope);
				const held = o.scope.files.get(key);
				if (!held) return { ...scopeNotes(o.scope, { dropped: 1 }), items: [] };
				notes = scopeNotes(o.scope);
				target = held;
			} else if (o.scope !== undefined) throw new StoreScopeError("a read is either internal or in a scope");
			const filter = readFilter([target], recordFilters({ kinds: o.kinds, time: { t0: o.t0, t1: o.t1 } }));
			try {
				// A writer's read is part of a write, so the breaker does not hold it, and it reads strongly.
				const rows = await allRows(filter, TEXT_ROW_ATTRIBUTES, !internal, { strong: internal });
				return { ...notes, items: rows.filter((r) => r.file === key).map((r) => fromStoreRow(r)) };
			} catch (e) {
				return { ...skipped(notes, RECORDS_PASS, failure(e)), items: [] };
			}
		},

		async recordsById(scope: StoreScope, ids: readonly string[]): Promise<Read<SourceRecord>> {
			assertScope(scope);
			const notes = scopeNotes(scope);
			const fileOf = (id: string) => id.slice(0, Math.max(0, id.indexOf(":")));
			const wanted = [...new Set(ids)].filter((id) => scope.files.has(fileOf(id)));
			if (!wanted.length) return { ...notes, items: [] };
			const queries: Row[] = [];
			for (let i = 0; i < wanted.length; i += MAX_ROWS) {
				const chunk = wanted.slice(i, i + MAX_ROWS);
				const files = [...new Set(chunk.map(fileOf))].map((k) => scope.files.get(k)).filter((f): f is ScopeFile => !!f);
				queries.push({
					rank_by: ["id", "asc"],
					filters: readFilter(files, [["id", "In", chunk]]),
					limit: chunk.length,
					include_attributes: [...TEXT_ROW_ATTRIBUTES],
				});
			}
			try {
				const answers = await storeQuery(textNs, queries, io);
				const { rows } = mergeRows(
					answers.map((a) => a.filter((r) => inScope(scope, r))),
					"id",
					wanted.length,
				);
				return { ...notes, items: rows.map((r) => fromStoreRow(r)) };
			} catch (e) {
				return { ...skipped(notes, RECORDS_PASS, failure(e)), items: [] };
			}
		},

		async existingIds(file: string, kind: RecordKind): Promise<Set<string>> {
			const key = await fileKeyOf(file);
			const rows = await allRows(
				[
					"And",
					[
						["file", "Eq", key],
						["kind", "Eq", kind],
					],
				],
				null,
				false,
				{ strong: true },
			);
			return new Set(rows.map((r) => String(r.id)));
		},

		async cardVectorStamps(file: string): Promise<Map<string, CardVectorStamp>> {
			const key = await fileKeyOf(file);
			// A namespace nothing was written to answers no rows (storeQuery).
			const rows = await allRows(["file", "Eq", key], ["model", "text_hash"], false, { strong: true, namespace: cardNs });
			const text = (v: unknown) => (typeof v === "string" && v ? v : null);
			return new Map(rows.map((r) => [String(r.id), { model: text(r.model), textHash: text(r.text_hash) }]));
		},

		async search(scope: StoreScope, query: SearchQuery): Promise<Read<SearchHit>> {
			assertScope(scope);
			const plan = planSearch(scope, query);
			const notes = scopeNotes(scope, { dropped: plan.dropped });
			if (!plan.files.length || plan.noWords) return { ...notes, items: [] };
			// Words past the store's query length: not sent, and said, so a caller can read rows.
			if (plan.long) return { ...skipped(notes, RECORDS_PASS, LONG_WORDS), items: [] };
			const ask = Math.min(plan.limit + 1, MAX_ROWS);
			const queries = groups(plan.files).map((files) => ({
				rank_by: plan.rank ?? ["id", "asc"],
				filters: readFilter(files, plan.conditions),
				limit: ask,
				include_attributes: [...TEXT_ROW_ATTRIBUTES],
			}));
			try {
				const answers = await storeQuery(textNs, queries, io);
				const { rows, more } = mergeRows(
					answers.map((a) => a.filter((r) => inScope(scope, r))),
					plan.rank ? "score" : "id",
					plan.limit,
				);
				return {
					...notes,
					...(more ? { more } : {}),
					items: rows.map((r) => ({ record: fromStoreRow(r), score: plan.rank ? Number(r.$dist) : null })),
				};
			} catch (e) {
				return { ...skipped(notes, RECORDS_PASS, failure(e)), items: [] };
			}
		},

		async deleteFileRecords(file: string): Promise<DeleteResult> {
			const key = await fileKeyOf(file);
			let deleted: number | null = 0;
			for (const namespace of [textNs, cardNs]) {
				try {
					const { json } = await storeRequest(namespace, "", { delete_by_filter: ["file", "Eq", key] }, io);
					const n = Number(json.rows_affected);
					if (json.rows_affected !== undefined && Number.isFinite(n) && deleted !== null) deleted += n;
					else deleted = null;
				} catch (e) {
					// Nothing was ever written there.
					if (!notFound(e)) throw e;
				}
			}
			return { deleted };
		},

		async deleteRecords(file: string, ids: readonly string[]): Promise<DeleteResult> {
			const key = await fileKeyOf(file);
			const mine = [...new Set(ids)].filter((id) => id.startsWith(`${key}:`));
			let deleted: number | null = 0;
			for (const [namespace, list] of [
				[textNs, mine],
				// A spoken card's two vector rows go with it.
				[cardNs, mine.filter(isCardId).flatMap((id) => [id, `${id}${OWN_VECTOR_SUFFIX}`])],
			] as const) {
				for (let i = 0; i < list.length; i += IDS_PER_DELETE) {
					const filter = ["And", [["file", "Eq", key], ["id", "In", list.slice(i, i + IDS_PER_DELETE)]]];
					try {
						const { json } = await storeRequest(namespace, "", { delete_by_filter: filter }, io);
						const n = Number(json.rows_affected);
						if (json.rows_affected !== undefined && Number.isFinite(n) && deleted !== null) deleted += n;
						else deleted = null;
					} catch (e) {
						// Nothing was ever written there.
						if (!notFound(e)) throw e;
					}
				}
			}
			return { deleted };
		},

		async putCardVectors(rows, model): Promise<PutResult> {
			return write(cardNs, vectorRows(rows, model), { schema: CARD_STORE_SCHEMA, distance_metric: "cosine_distance" });
		},

		async searchCardVectors(scope: StoreScope, query: VectorQuery): Promise<Read<VectorHit>> {
			assertScope(scope);
			assertQueryVector(query.vector);
			const { files, dropped } = filesIn(scope, query.files);
			const notes = scopeNotes(scope, { dropped });
			if (!files.length) return { ...notes, items: [] };
			const limit = clampLimit(query.limit);
			const queries = groups(files).map((group) => ({
				rank_by: ["meaning", "ANN", [...query.vector]],
				filters: readFilter(group, [["model", "Eq", query.model], ...recordFilters({ sub: query.sub })]),
				// A spoken card may answer twice (its two vectors): twice the rows, then each card once.
				limit: Math.min(limit * 2 + 1, MAX_ROWS),
				include_attributes: ["file", "t0_ms", "t1_ms"],
			}));
			try {
				const answers = await storeQuery(cardNs, queries, io);
				const { rows, more } = mergeRows(
					answers.map((a) => a.filter((r) => inScope(scope, r))),
					"distance",
					limit * 2,
				);
				const hits = rows.map((r) => ({ id: String(r.id), file: String(r.file), similarity: 1 - Number(r.$dist) }));
				return {
					...notes,
					...(more ? { more } : {}),
					items: cardsOfVectorHits(hits, limit),
				};
			} catch (e) {
				return { ...skipped(notes, MEANINGS_PASS, failure(e)), items: [] };
			}
		},
	};
}
