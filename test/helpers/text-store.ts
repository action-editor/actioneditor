/**
 * A stand-in for turbopuffer that answers what lib/source/store/store/tpuf.ts
 * sends, as the docs say the store does (https://turbopuffer.com/docs/write,
 * /docs/query, /docs/fts, /docs/delete-namespace): upserts with a schema,
 * an `upsert_condition` with {"$ref_new": attr} (a row not yet stored is
 * written unconditionally, a skipped one is not counted in rows_upserted),
 * `delete_by_filter` before the rows of the same request, an id named twice
 * in one write refused with 400, BM25 over full-text attributes (summed with
 * ["Sum", [...]]), nearest-vector ranking, id paging, `queries` in one
 * request, a namespace deleted whole, and 404 for a namespace nothing was
 * written to.
 *
 * test/helpers/look-store.ts's memoryStore does not read full-text queries,
 * Or, Not or ContainsAny, so this is its own; the filter reading here is
 * written apart from lib/source/store/store/query.ts rowHolds, so the two
 * check each other. Glob (on a list, any value matching) and
 * ContainsAnyToken (the attribute's words as text.ts keeps them) are read as
 * the query docs describe them (read 2026-11-17); how the real store reads a
 * Glob on a list is not measured here. BM25 is the bundle's (lib/source/store/store/text.ts):
 * how close that is to the real store's ranking is measured by
 * scripts/source-store-trial.ts, not here.
 */

import { Bm25Index, ftsTokens } from "../../lib/source/store/store/text";

type Row = Record<string, unknown>;

/** Unix-style glob over a whole string, as the docs describe Glob: `*` any run, `?` one character, the rest literal (no classes are sent). */
function globMatches(pattern: string, value: string): boolean {
	const p = Array.from(pattern);
	const s = Array.from(value);
	// Matched[i][j]: the first i pattern characters match the first j string characters.
	let row = new Array<boolean>(s.length + 1).fill(false);
	row[0] = true;
	for (const ch of p) {
		if (ch === "[" || ch === "]" || ch === "\\") throw new Error(`the fake store does not read the glob ${pattern}`);
		const next = new Array<boolean>(s.length + 1).fill(false);
		if (ch === "*") {
			for (let j = 0; j <= s.length; j++) next[j] = row[j] || (j > 0 && next[j - 1]);
		} else {
			for (let j = 1; j <= s.length; j++) next[j] = row[j - 1] && (ch === "?" || s[j - 1] === ch);
		}
		row = next;
	}
	return row[s.length];
}

interface Space {
	rows: Map<string, Row>;
	schema: Row;
	/** Word indexes by attribute, made on the first word search after a write. */
	indexes: Map<string, Bm25Index>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function cmp(x: unknown, v: unknown): number | null {
	if (typeof x === "number" && typeof v === "number") return x - v;
	if (typeof x === "string" && typeof v === "string") return x < v ? -1 : x > v ? 1 : 0;
	return null;
}

/** Whether a stored row passes a filter. */
export function passes(row: Row | undefined, filter: unknown): boolean {
	if (filter === undefined || filter === null) return true;
	const [a, op, v] = filter as [string, unknown, unknown];
	if (a === "And") return (op as unknown[]).every((f) => passes(row, f));
	if (a === "Or") return (op as unknown[]).some((f) => passes(row, f));
	if (a === "Not") return !passes(row, op);
	const x = row?.[a];
	const missing = x === undefined || x === null;
	switch (op) {
		case "Eq":
			return v === null ? missing : x === v;
		case "NotEq":
			return v === null ? !missing : x !== v;
		case "In":
			return (v as unknown[]).includes(x);
		case "NotIn":
			return !(v as unknown[]).includes(x);
		case "Lt":
		case "Lte":
		case "Gt":
		case "Gte": {
			const c = cmp(x, v);
			if (c === null) return false;
			return op === "Lt" ? c < 0 : op === "Lte" ? c <= 0 : op === "Gt" ? c > 0 : c >= 0;
		}
		case "Contains":
			return Array.isArray(x) && x.includes(v);
		case "ContainsAny":
			return Array.isArray(x) && (v as unknown[]).some((y) => x.includes(y));
		case "Glob": {
			// "against string or []string attribute values": on a list, any value.
			const values = Array.isArray(x) ? x : [x];
			return values.some((e) => typeof e === "string" && globMatches(String(v), e));
		}
		case "ContainsAnyToken": {
			// A full-text attribute: its words as the index keeps them, against the input's.
			if (typeof x !== "string") return false;
			const held = new Set(ftsTokens(x));
			return ftsTokens(String(v)).some((w) => held.has(w));
		}
		default:
			throw new Error(`the fake store does not read the filter ${String(op)}`);
	}
}

/** A condition with each {"$ref_new": attr} replaced by the incoming row's value. */
function bindNew(filter: unknown, incoming: Row): unknown {
	if (Array.isArray(filter)) return filter.map((f) => bindNew(f, incoming));
	if (filter && typeof filter === "object" && "$ref_new" in filter) return incoming[String((filter as Row).$ref_new)] ?? null;
	return filter;
}

const cosineDistance = (a: number[], b: number[]) => {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return 1 - dot / (Math.sqrt(na * nb) || 1);
};

/** BM25 scores of one rank_by clause over a namespace's rows (word statistics over the whole namespace). */
function bm25(space: Space, clause: unknown[]): Map<string, number> {
	const [attr, how, words] = clause as [string, string, string];
	if (how !== "BM25") throw new Error(`the fake store does not rank by ${how} inside a sum`);
	let index = space.indexes.get(attr);
	if (!index) {
		index = new Bm25Index();
		for (const [id, row] of space.rows) index.set(id, typeof row[attr] === "string" ? (row[attr] as string) : undefined);
		space.indexes.set(attr, index);
	}
	return index.scores(words);
}

export interface TextStoreRequest {
	method: string;
	namespace: string;
	path: string;
	body: Row;
}

/** A store holding namespaces in memory. `failNext(n)` makes the next n requests fail with a 503. */
export function textStore() {
	const spaces = new Map<string, Space>();
	const requests: TextStoreRequest[] = [];
	let failures = 0;
	let failStatus = 503;

	const run = (space: Space, q: Row): Row => {
		const rank = q.rank_by as unknown[];
		const limitRaw = q.limit ?? q.top_k;
		const limit = typeof limitRaw === "number" ? limitRaw : Number((limitRaw as Row | undefined)?.total ?? 10);
		if (!(limit >= 1 && limit <= 10_000)) return { error: `limit ${String(limitRaw)}` };
		let rows: Row[];
		if (rank[0] === "Sum" || rank[1] === "BM25") {
			const clauses = rank[0] === "Sum" ? (rank[1] as unknown[][]) : [rank];
			const total = new Map<string, number>();
			for (const clause of clauses) for (const [id, s] of bm25(space, clause)) total.set(id, (total.get(id) ?? 0) + s);
			rows = [...total]
				.filter(([id]) => passes(space.rows.get(id), q.filters))
				.map(([id, s]): Row => ({ ...(space.rows.get(id) as Row), $dist: s }))
				.sort((a, b) => (b.$dist as number) - (a.$dist as number) || (String(a.id) < String(b.id) ? -1 : 1));
		} else if (rank[1] === "ANN" || rank[1] === "kNN") {
			rows = [...space.rows.values()]
				.filter((r) => passes(r, q.filters))
				.map((r): Row => ({ ...r, $dist: cosineDistance(r[rank[0] as string] as number[], rank[2] as number[]) }))
				.sort((a, b) => (a.$dist as number) - (b.$dist as number) || (String(a.id) < String(b.id) ? -1 : 1));
		} else {
			const [attr, dir] = rank as [string, string];
			const sign = dir === "desc" ? -1 : 1;
			rows = [...space.rows.values()].filter((r) => passes(r, q.filters)).sort((a, b) => sign * (cmp(a[attr], b[attr]) ?? 0));
		}
		rows = rows.slice(0, limit);
		const include = q.include_attributes;
		if (include === true) return { rows };
		const keep = new Set(["id", "$dist", ...((include as string[] | undefined) ?? [])]);
		return { rows: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => keep.has(k)))) };
	};

	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const m = /\/v2\/namespaces\/([^/?]+)(\/[a-z]+)?/.exec(url);
		const namespace = m?.[1] ?? "";
		const path = m?.[2] ?? "";
		const method = init.method ?? "GET";
		const body = init.body ? (JSON.parse(String(init.body)) as Row) : {};
		requests.push({ method, namespace, path, body });
		if (failures > 0) {
			failures -= 1;
			return new Response("upstream failed", { status: failStatus });
		}
		const space = spaces.get(namespace);
		if (method === "DELETE") {
			if (!space) return new Response("namespace not found", { status: 404 });
			spaces.delete(namespace);
			return json({ status: "ok" });
		}
		if (path === "/query") {
			if (!space) return new Response("namespace not found", { status: 404 });
			if (Array.isArray(body.queries)) {
				if (body.queries.length > 16) return new Response("too many queries", { status: 400 });
				return json({ results: (body.queries as Row[]).map((q) => run(space, q)) });
			}
			return json(run(space, body));
		}
		// A write.
		const upserts = (body.upsert_rows as Row[] | undefined) ?? [];
		const ids = upserts.map((r) => String(r.id));
		if (new Set(ids).size !== ids.length) return new Response("an id is named twice in one write", { status: 400 });
		if (!space && !upserts.length) return new Response("namespace not found", { status: 404 });
		const held: Space = space ?? { rows: new Map<string, Row>(), schema: {}, indexes: new Map() };
		if (!space) spaces.set(namespace, held);
		held.indexes.clear();
		if (body.schema) held.schema = { ...held.schema, ...(body.schema as Row) };
		let deleted = 0;
		if (body.delete_by_filter) {
			for (const [id, row] of [...held.rows]) {
				if (!passes(row, body.delete_by_filter)) continue;
				held.rows.delete(id);
				deleted += 1;
			}
		}
		for (const id of (body.deletes as string[] | undefined) ?? []) if (held.rows.delete(String(id))) deleted += 1;
		let upserted = 0;
		for (const row of upserts) {
			const old = held.rows.get(String(row.id));
			if (old && body.upsert_condition && !passes(old, bindNew(body.upsert_condition, row))) continue;
			held.rows.set(String(row.id), row);
			upserted += 1;
		}
		return json({
			status: "OK",
			rows_affected: upserted + deleted,
			// As the store answers: a write that applied no row leaves rows_upserted out.
			...(upserted ? { rows_upserted: upserted } : {}),
			...(body.delete_by_filter || body.deletes ? { rows_deleted: deleted } : {}),
		});
	};

	return {
		fetch,
		requests,
		/** What a namespace holds. */
		rows: (namespace: string) => [...(spaces.get(namespace)?.rows.values() ?? [])],
		schema: (namespace: string) => spaces.get(namespace)?.schema,
		namespaces: () => [...spaces.keys()],
		/** The next `n` requests fail with `status` (a 503 by default). */
		failNext(n: number, status = 503) {
			failures = n;
			failStatus = status;
		},
		/** The queries sent, one entry per query (a request of several counts each). */
		queries: () => requests.filter((r) => r.path === "/query").flatMap((r) => (Array.isArray(r.body.queries) ? (r.body.queries as Row[]) : [r.body])),
	};
}
