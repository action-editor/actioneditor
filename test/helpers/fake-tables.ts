/**
 * A few tables in memory behind the parts of the Supabase client core posting
 * uses: select / insert / update / delete with eq, neq, in, is, not (null), lt, gte, or,
 * contains, order, limit, range, single and maybeSingle, and a head count. Unique columns are
 * enforced, since a receipt's idempotency key is what stops a double post.
 */
import { randomUUID } from "node:crypto";

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

export interface FakeTables {
	tables: Record<string, Row[]>;
	unique: Record<string, string[]>;
	/** Table names whose next insert fails (once), to play a write that does not land. */
	failInsert: Set<string>;
	// biome-ignore lint/suspicious/noExplicitAny: stands in for SupabaseClient
	client: any;
}

function orFilter(expr: string): Filter {
	const parts = expr.split(",").map((part) => {
		const [col, op, ...rest] = part.split(".");
		const value = rest.join(".");
		if (op === "is" && value === "null") return (row: Row) => row[col] == null;
		if (op === "eq") return (row: Row) => String(row[col]) === value;
		if (op === "neq") return (row: Row) => row[col] != null && String(row[col]) !== value;
		if (op === "lt") return (row: Row) => row[col] != null && String(row[col]) < value;
		if (op === "gt") return (row: Row) => row[col] != null && String(row[col]) > value;
		if (op === "lte") return (row: Row) => row[col] != null && String(row[col]) <= value;
		throw new Error(`fake-tables: unsupported or() part "${part}"`);
	});
	return (row) => parts.some((f) => f(row));
}

class Query implements PromiseLike<{ data: unknown; error: { message: string; code?: string } | null; count?: number }> {
	private filters: Filter[] = [];
	private op: "select" | "insert" | "update" | "delete" = "select";
	private payload: Row | Row[] | null = null;
	private returning = false;
	private one: "single" | "maybe" | null = null;
	private head = false;
	private wantCount = false;
	private orderBy: { col: string; asc: boolean } | null = null;
	private max: number | null = null;
	private from: number | null = null;

	constructor(
		private db: FakeTables,
		private table: string,
	) {}

	select(_cols?: string, opts?: { count?: string; head?: boolean }) {
		if (this.op !== "select") this.returning = true;
		if (opts?.head) this.head = true;
		if (opts?.count) this.wantCount = true;
		return this;
	}
	insert(payload: Row | Row[]) { this.op = "insert"; this.payload = payload; return this; }
	update(payload: Row) { this.op = "update"; this.payload = payload; return this; }
	delete() { this.op = "delete"; return this; }
	eq(col: string, value: unknown) { this.filters.push((r) => r[col] === value); return this; }
	neq(col: string, value: unknown) { this.filters.push((r) => r[col] !== value); return this; }
	in(col: string, values: unknown[]) { this.filters.push((r) => values.includes(r[col])); return this; }
	lt(col: string, value: string) { this.filters.push((r) => r[col] != null && String(r[col]) < value); return this; }
	gte(col: string, value: string) { this.filters.push((r) => r[col] != null && String(r[col]) >= value); return this; }
	is(col: string, value: null) { this.filters.push((r) => (r[col] ?? null) === value); return this; }
	not(col: string, op: string, value: null) {
		if (op !== "is" || value !== null) throw new Error(`fake-tables: unsupported not("${col}", "${op}")`);
		this.filters.push((r) => r[col] != null);
		return this;
	}
	contains(col: string, part: Row) {
		this.filters.push((r) => Object.entries(part).every(([key, value]) => (r[col] as Row | null)?.[key] === value));
		return this;
	}
	gt(col: string, value: string) { this.filters.push((r) => r[col] != null && String(r[col]) > value); return this; }
	or(expr: string) { this.filters.push(orFilter(expr)); return this; }
	order(col: string, opts?: { ascending?: boolean }) { this.orderBy = { col, asc: opts?.ascending !== false }; return this; }
	limit(n: number) { this.max = n; return this; }
	range(first: number, last: number) { this.from = first; this.max = last - first + 1; return this; }
	single() { this.one = "single"; return this; }
	maybeSingle() { this.one = "maybe"; return this; }

	private run(): { data: unknown; error: { message: string; code?: string } | null; count?: number } {
		if (!this.db.tables[this.table]) this.db.tables[this.table] = [];
		const rows = this.db.tables[this.table];
		let out: Row[];
		if (this.op === "insert") {
			if (this.db.failInsert.delete(this.table)) return { data: null, error: { message: "insert failed" } };
			const incoming: Row[] = (Array.isArray(this.payload) ? this.payload : [this.payload as Row]).map((r) => ({
				id: randomUUID(),
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				...r,
			}));
			for (const row of incoming) {
				for (const col of this.db.unique[this.table] ?? []) {
					if (row[col] != null && rows.some((r) => r[col] === row[col])) {
						return { data: null, error: { message: `duplicate key value violates unique constraint on ${col}`, code: "23505" } };
					}
				}
			}
			rows.push(...incoming);
			out = incoming;
		} else {
			const matched = rows.filter((r) => this.filters.every((f) => f(r)));
			if (this.op === "update") for (const r of matched) Object.assign(r, this.payload);
			if (this.op === "delete") this.db.tables[this.table] = rows.filter((r) => !matched.includes(r));
			out = matched;
		}
		if (this.orderBy) {
			const { col, asc } = this.orderBy;
			out = [...out].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1));
		}
		const count = this.wantCount ? (this.from != null ? out.length : Math.min(out.length, this.max ?? out.length)) : undefined;
		if (this.from != null) out = out.slice(this.from);
		if (this.max != null) out = out.slice(0, this.max);
		if (this.head) return { data: null, error: null, count };
		if (this.op !== "select" && !this.returning) return { data: null, error: null, count };
		const copies = out.map((r) => ({ ...r }));
		if (this.one) {
			if (copies.length === 0) return this.one === "single" ? { data: null, error: { message: "no rows" } } : { data: null, error: null };
			return { data: copies[0], error: null };
		}
		return { data: copies, error: null, count };
	}

	// biome-ignore lint/suspicious/noThenProperty: a query is awaited, as Supabase's is
	then<A, B>(
		ok?: ((value: { data: unknown; error: { message: string; code?: string } | null; count?: number }) => A | PromiseLike<A>) | null,
		fail?: ((reason: unknown) => B | PromiseLike<B>) | null,
	): PromiseLike<A | B> {
		return Promise.resolve().then(() => this.run()).then(ok, fail);
	}
}

export function fakeTables(seed: Record<string, Row[]> = {}, unique: Record<string, string[]> = {}): FakeTables {
	const db: FakeTables = {
		tables: Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, v.map((r) => ({ ...r }))])),
		unique,
		failInsert: new Set(),
		client: null,
	};
	db.client = { from: (table: string) => new Query(db, table) };
	return db;
}
