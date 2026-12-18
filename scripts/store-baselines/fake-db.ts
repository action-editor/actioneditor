/**
 * A database in memory that answers the PostgREST calls the rows readers make
 * (select, eq, in, gte, lte, not, or, ilike, match, order, range, limit,
 * maybeSingle), so the app's own reader functions run unchanged over dumped
 * rows: in the unit test and in the synthetic run. Never a stand-in for
 * production: RPCs (the search functions) answer with an error, so a reader
 * that needs one says it could not run.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;
type Test = (row: Row) => boolean;

const isNum = (v: unknown) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));

function cmp(a: unknown, b: unknown): number {
	if (isNum(a) && isNum(b)) return Number(a) - Number(b);
	const x = String(a);
	const y = String(b);
	return x < y ? -1 : x > y ? 1 : 0;
}

const same = (a: unknown, b: unknown) => (a === null || a === undefined || b === null || b === undefined ? false : cmp(a, b) === 0);

function likeTest(pattern: string): RegExp {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "\\" && i + 1 < pattern.length) out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		else if (ch === "%") out += ".*";
		else if (ch === "_") out += ".";
		else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`, "is");
}

function opTest(column: string, op: string, value: string): Test {
	const v = value === "null" ? null : value;
	switch (op) {
		case "eq":
			return (r) => same(r[column], v);
		case "neq":
			return (r) => r[column] !== null && r[column] !== undefined && !same(r[column], v);
		case "gt":
			return (r) => r[column] != null && cmp(r[column], v) > 0;
		case "gte":
			return (r) => r[column] != null && cmp(r[column], v) >= 0;
		case "lt":
			return (r) => r[column] != null && cmp(r[column], v) < 0;
		case "lte":
			return (r) => r[column] != null && cmp(r[column], v) <= 0;
		case "is":
			return (r) => (v === null ? r[column] === null || r[column] === undefined : String(r[column]) === v);
		case "ilike":
		case "like": {
			const re = likeTest(value.replace(/\*/g, "%"));
			return (r) => typeof r[column] === "string" && re.test(r[column] as string);
		}
		default:
			throw new Error(`the in-memory database does not know the filter ${op}`);
	}
}

/** Top-level terms of a PostgREST or/and list, split at commas outside parentheses. */
function terms(list: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let at = 0;
	for (let i = 0; i < list.length; i++) {
		if (list[i] === "(") depth++;
		else if (list[i] === ")") depth--;
		else if (list[i] === "," && depth === 0) {
			out.push(list.slice(at, i));
			at = i + 1;
		}
	}
	out.push(list.slice(at));
	return out.map((t) => t.trim()).filter(Boolean);
}

/** One `or(...)` term: `col.op.value`, `and(...)` or `or(...)`. */
function termTest(term: string): Test {
	const group = /^(and|or)\((.*)\)$/s.exec(term);
	if (group) {
		const parts = terms(group[2]).map(termTest);
		return group[1] === "and" ? (r) => parts.every((t) => t(r)) : (r) => parts.some((t) => t(r));
	}
	const m = /^([^.]+)\.(not\.)?([a-z]+)\.(.*)$/s.exec(term);
	if (!m) throw new Error(`the in-memory database cannot read the filter ${term}`);
	const test = opTest(m[1], m[3], m[4]);
	return m[2] ? (r) => !test(r) : test;
}

class Query implements PromiseLike<{ data: unknown; error: { message: string } | null }> {
	private readonly tests: Test[] = [];
	private readonly orders: Array<{ column: string; ascending: boolean }> = [];
	private from = 0;
	private to = Number.POSITIVE_INFINITY;
	private most = Number.POSITIVE_INFINITY;
	private one = false;
	private refused: string | null = null;

	constructor(
		private readonly rows: readonly Row[],
		private readonly onRead: (rows: number) => void,
	) {}

	select(_columns?: string) {
		return this;
	}
	eq(column: string, value: unknown) {
		this.tests.push((r) => same(r[column], value));
		return this;
	}
	neq(column: string, value: unknown) {
		this.tests.push((r) => r[column] != null && !same(r[column], value));
		return this;
	}
	gt(column: string, value: unknown) {
		this.tests.push((r) => r[column] != null && cmp(r[column], value) > 0);
		return this;
	}
	gte(column: string, value: unknown) {
		this.tests.push((r) => r[column] != null && cmp(r[column], value) >= 0);
		return this;
	}
	lt(column: string, value: unknown) {
		this.tests.push((r) => r[column] != null && cmp(r[column], value) < 0);
		return this;
	}
	lte(column: string, value: unknown) {
		this.tests.push((r) => r[column] != null && cmp(r[column], value) <= 0);
		return this;
	}
	in(column: string, values: readonly unknown[]) {
		this.tests.push((r) => values.some((v) => same(r[column], v)));
		return this;
	}
	is(column: string, value: unknown) {
		this.tests.push((r) => (value === null ? r[column] == null : r[column] === value));
		return this;
	}
	not(column: string, op: string, value: unknown) {
		const test = op === "is" && value === null ? (r: Row) => r[column] == null : opTest(column, op, String(value));
		this.tests.push((r) => !test(r));
		return this;
	}
	ilike(column: string, pattern: string) {
		const re = likeTest(pattern);
		this.tests.push((r) => typeof r[column] === "string" && re.test(r[column] as string));
		return this;
	}
	match(where: Record<string, unknown>) {
		for (const [k, v] of Object.entries(where)) this.eq(k, v);
		return this;
	}
	or(expression: string) {
		try {
			const parts = terms(expression).map(termTest);
			this.tests.push((r) => parts.some((t) => t(r)));
		} catch (e) {
			this.refused = e instanceof Error ? e.message : String(e);
		}
		return this;
	}
	order(column: string, opts: { ascending?: boolean } = {}) {
		this.orders.push({ column, ascending: opts.ascending !== false });
		return this;
	}
	range(from: number, to: number) {
		this.from = from;
		this.to = to;
		return this;
	}
	limit(n: number) {
		this.most = n;
		return this;
	}
	abortSignal(_signal: AbortSignal) {
		return this;
	}
	maybeSingle() {
		this.one = true;
		return this;
	}
	single() {
		this.one = true;
		return this;
	}

	private run(): { data: unknown; error: { message: string } | null } {
		if (this.refused) return { data: null, error: { message: this.refused } };
		let out = this.rows.filter((r) => this.tests.every((t) => t(r)));
		if (this.orders.length) {
			out = [...out].sort((a, b) => {
				for (const { column, ascending } of this.orders) {
					const x = a[column];
					const y = b[column];
					// Postgres: nulls last going up, first going down.
					if (x == null || y == null) {
						if (x == null && y == null) continue;
						return (x == null ? 1 : -1) * (ascending ? 1 : -1);
					}
					const c = cmp(x, y);
					if (c) return ascending ? c : -c;
				}
				return 0;
			});
		}
		out = out.slice(this.from, Number.isFinite(this.to) ? this.to + 1 : undefined).slice(0, this.most);
		this.onRead(out.length);
		const copy = out.map((r) => structuredClone(r));
		return { data: this.one ? (copy[0] ?? null) : copy, error: null };
	}

	// biome-ignore lint/suspicious/noThenProperty: a PostgREST query is awaited as it is built, so this one must be too.
	then<A = { data: unknown; error: { message: string } | null }, B = never>(
		onfulfilled?: ((value: { data: unknown; error: { message: string } | null }) => A | PromiseLike<A>) | null,
		onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
	): PromiseLike<A | B> {
		return Promise.resolve()
			.then(() => this.run())
			.then(onfulfilled, onrejected);
	}
}

export interface FakeDb {
	/** The client to hand a reader. */
	client: SupabaseClient;
	/** Requests made and rows returned. */
	stats: { requests: number; rows: number; rpcs: string[] };
}

/** A client over `tables` (table name → rows). Unknown tables are empty. */
export function fakeDb(tables: Record<string, readonly Row[]>): FakeDb {
	const stats = { requests: 0, rows: 0, rpcs: [] as string[] };
	const client = {
		from(table: string) {
			stats.requests += 1;
			return new Query(tables[table] ?? [], (n) => {
				stats.rows += n;
			});
		},
		rpc(name: string) {
			stats.rpcs.push(name);
			return Promise.resolve({ data: null, error: { message: `rpc ${name} is not available offline` } });
		},
	};
	return { client: client as unknown as SupabaseClient, stats };
}
