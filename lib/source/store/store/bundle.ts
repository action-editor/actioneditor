/**
 * The source store over a tab's own records (plan "Bundle files"): every
 * record as the row the store would hold (records/namespaces.ts toStoreRow,
 * with its digest), word search by BM25 (text.ts), card meaning vectors
 * compared exactly. The same plan as turbopuffer runs (query.ts), so the two
 * answer alike. Pure and browser-safe: no fetch, no Node module, no
 * Supabase; loading and saving the bundle's files is the caller's
 * (lib/source/bundle).
 */

import { fromStoreRow } from "../records/namespaces";
import type { RecordKind, SourceRecord } from "../records/types";
import { clampLimit, DIGEST, type Filter, LONG_WORDS, mergeRows, planSearch, readFilter, recordFilters, rowDigest, rowHolds } from "./query";
import { assertQueryVector, cardsOfVectorHits, recordRows, vectorRows } from "./rows";
import { assertScope, fileKeyOf, filesIn, scopeNotes, skipped } from "./scope";
import { Bm25Index } from "./text";
import type {
	CardVectorStamp,
	DeleteResult,
	FileReadAccess,
	FileRecordsOptions,
	PutResult,
	Read,
	ScopeFile,
	SearchHit,
	SearchQuery,
	SourceStore,
	StoreScope,
	VectorHit,
	VectorQuery,
} from "./types";
import { OWN_VECTOR_SUFFIX, RECORDS_PASS, StoreScopeError } from "./types";

type Row = Record<string, unknown> & { id: string };

export interface BundleStore extends SourceStore {
	readonly backend: "bundle";
	/** Every text row (records as the store holds them), for saving. */
	rows(): Row[];
	/** Every card meaning row, for saving. */
	vectorRows(): Row[];
}

const cosine = (a: readonly number[], b: readonly number[]) => {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return dot / (Math.sqrt(na * nb) || 1);
};

/** A store holding `rows` and `vectors` (as `rows()` and `vectorRows()` gave them). */
export function bundleStore(seed: { rows?: readonly Row[]; vectors?: readonly Row[] } = {}): BundleStore {
	const byId = new Map<string, Row>();
	const byFile = new Map<string, Map<string, Row>>();
	const text = new Bm25Index();
	const screen = new Bm25Index();
	const meanings = new Map<string, Row>();

	const hold = (row: Row) => {
		const id = row.id;
		const old = byId.get(id);
		if (old) byFile.get(String(old.file))?.delete(id);
		byId.set(id, row);
		let file = byFile.get(String(row.file));
		if (!file) {
			file = new Map();
			byFile.set(String(row.file), file);
		}
		file.set(id, row);
		// As the store counts them: a row with the attribute, even empty, is a document; one without it is not.
		text.set(id, typeof row.text === "string" ? row.text : undefined);
		screen.set(id, typeof row.screen === "string" ? row.screen : undefined);
	};
	const drop = (id: string) => {
		const row = byId.get(id);
		if (!row) return;
		byId.delete(id);
		byFile.get(String(row.file))?.delete(id);
		text.remove(id);
		screen.remove(id);
	};
	for (const row of seed.rows ?? []) hold({ ...row, [DIGEST]: rowDigest(row) } as Row);
	for (const row of seed.vectors ?? []) meanings.set(row.id, { ...row, [DIGEST]: rowDigest(row) } as Row);

	/** Rows of these files passing a filter, in id order. */
	const listing = (keys: Iterable<string>, filter: Filter): Row[] => {
		const out: Row[] = [];
		for (const key of keys) for (const row of byFile.get(key)?.values() ?? []) if (rowHolds(row, filter)) out.push(row);
		return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	};

	const put = (rows: readonly Row[], into: (row: Row) => void, held: (id: string) => Row | undefined): PutResult => {
		let written = 0;
		for (const row of rows) {
			if (held(row.id)?.[DIGEST] === row[DIGEST]) continue;
			into(row);
			written += 1;
		}
		return { rows: rows.length, requests: 0, written, unchanged: rows.length - written };
	};

	const store: BundleStore = {
		backend: "bundle",

		async putRecords(records) {
			return put(recordRows(records), hold, (id) => byId.get(id));
		},

		async fileRecords(file: string, opts: FileRecordsOptions & FileReadAccess): Promise<Read<SourceRecord>> {
			const key = await fileKeyOf(file);
			let target: Pick<ScopeFile, "key" | "ranges"> = { key };
			let notes: Read<SourceRecord> = { complete: true, items: [] };
			if (opts.internal !== true) {
				assertScope(opts.scope);
				notes = { ...scopeNotes(opts.scope), items: [] };
				const inScope = opts.scope.files.get(key);
				if (!inScope) return { ...scopeNotes(opts.scope, { dropped: 1 }), items: [] };
				target = inScope;
			} else if (opts.scope !== undefined) throw new StoreScopeError("a read is either internal or in a scope");
			const conditions = recordFilters({ kinds: opts.kinds, time: { t0: opts.t0, t1: opts.t1 } });
			const rows = listing([key], readFilter([target], conditions));
			return { ...notes, items: rows.map((r) => fromStoreRow(r)) };
		},

		async recordsById(scope, ids) {
			assertScope(scope);
			const notes = scopeNotes(scope);
			const wanted = [...new Set(ids)];
			const files = filesIn(scope).files;
			if (!wanted.length || !files.length) return { ...notes, items: [] };
			const filter = readFilter(files, [["id", "In", wanted]]);
			const rows = wanted
				.map((id) => byId.get(id))
				.filter((r): r is Row => !!r && rowHolds(r, filter))
				.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
			return { ...notes, items: rows.map((r) => fromStoreRow(r)) };
		},

		async existingIds(file: string, kind: RecordKind) {
			const key = await fileKeyOf(file);
			return new Set(listing([key], ["kind", "Eq", kind]).map((r) => r.id));
		},

		async search(scope: StoreScope, query: SearchQuery): Promise<Read<SearchHit>> {
			assertScope(scope);
			const plan = planSearch(scope, query);
			const notes = scopeNotes(scope, { dropped: plan.dropped });
			if (!plan.files.length || plan.noWords) return { ...notes, items: [] };
			// As the turbopuffer store answers words past its query length, so both stores answer alike.
			if (plan.long) return { ...skipped(notes, RECORDS_PASS, LONG_WORDS), items: [] };
			const filter = readFilter(plan.files, plan.conditions);
			if (!plan.rank) {
				const { rows, more } = mergeRows([listing(plan.files.map((f) => f.key), filter)], "id", plan.limit);
				return { ...notes, ...(more ? { more } : {}), items: rows.map((r) => ({ record: fromStoreRow(r), score: null })) };
			}
			const accept = (id: string) => {
				const row = byId.get(id);
				return !!row && rowHolds(row, filter);
			};
			const scores = new Map<string, number>();
			for (const [index, words] of [
				[text, query.text],
				[screen, query.screen],
			] as const) {
				if (!words?.trim()) continue;
				for (const [id, s] of index.scores(words, accept)) scores.set(id, (scores.get(id) ?? 0) + s);
			}
			const ranked = [...scores].map(([id, s]) => ({ ...(byId.get(id) as Row), $dist: s }));
			const { rows, more } = mergeRows([ranked], "score", plan.limit);
			return { ...notes, ...(more ? { more } : {}), items: rows.map((r) => ({ record: fromStoreRow(r), score: Number(r.$dist) })) };
		},

		async deleteFileRecords(file: string): Promise<DeleteResult> {
			const key = await fileKeyOf(file);
			const ids = [...(byFile.get(key)?.keys() ?? [])];
			for (const id of ids) drop(id);
			byFile.delete(key);
			let vectors = 0;
			for (const [id, row] of meanings) {
				if (row.file !== key) continue;
				meanings.delete(id);
				vectors += 1;
			}
			return { deleted: ids.length + vectors };
		},

		async deleteRecords(file: string, ids: readonly string[]): Promise<DeleteResult> {
			const key = await fileKeyOf(file);
			const held = byFile.get(key);
			let deleted = 0;
			for (const id of new Set(ids)) {
				if (held?.has(id)) {
					drop(id);
					deleted += 1;
				}
				// A spoken card's two vector rows go with it.
				for (const row of [id, `${id}${OWN_VECTOR_SUFFIX}`]) if (meanings.get(row)?.file === key && meanings.delete(row)) deleted += 1;
			}
			return { deleted };
		},

		async putCardVectors(rows, model) {
			return put(
				vectorRows(rows, model),
				(row) => meanings.set(row.id, row),
				(id) => meanings.get(id),
			);
		},

		async cardVectorStamps(file: string): Promise<Map<string, CardVectorStamp>> {
			const key = await fileKeyOf(file);
			const text = (v: unknown) => (typeof v === "string" && v ? v : null);
			const out = new Map<string, CardVectorStamp>();
			for (const row of [...meanings.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
				if (row.file === key) out.set(row.id, { model: text(row.model), textHash: text(row.text_hash) });
			}
			return out;
		},

		async searchCardVectors(scope: StoreScope, query: VectorQuery): Promise<Read<VectorHit>> {
			assertScope(scope);
			assertQueryVector(query.vector);
			const { files, dropped } = filesIn(scope, query.files);
			const notes = scopeNotes(scope, { dropped });
			if (!files.length) return { ...notes, items: [] };
			const filter = readFilter(files, [["model", "Eq", query.model], ...recordFilters({ sub: query.sub })]);
			const limit = clampLimit(query.limit);
			const hits = [...meanings.values()]
				.filter((r) => rowHolds(r, filter))
				.map((r): Row => ({ ...r, $dist: 1 - cosine(r.meaning as number[], query.vector) }));
			const { rows, more } = mergeRows([hits], "distance", limit * 2);
			return {
				...notes,
				...(more ? { more } : {}),
				items: cardsOfVectorHits(
					rows.map((r) => ({ id: r.id, file: String(r.file), similarity: 1 - Number(r.$dist) })),
					limit,
				),
			};
		},

		rows: () => [...byId.values()].map((r) => ({ ...r })),
		vectorRows: () => [...meanings.values()].map((r) => ({ ...r })),
	};
	return store;
}
