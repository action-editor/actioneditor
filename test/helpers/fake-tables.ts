/**
 * A few tables in memory behind the parts of the Supabase client core posting
 * uses: select / insert / upsert / update / delete with eq, neq, in, is, not (null, in), lt, lte, gt, gte, like, or,
 * contains, order, limit, range, single and maybeSingle, and a head count. Unique columns are
 * enforced, since a receipt's idempotency key is what stops a double post. A database function is
 * whatever the test puts in `rpc` under its name.
 */
import { randomUUID } from "node:crypto";

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

export interface FakeTables {
	tables: Record<string, Row[]>;
	unique: Record<string, string[]>;
	/** What a column holds when an insert leaves it out, by table. */
	defaults: Record<string, Row>;
	/** Table names whose next insert fails (once), to play a write that does not land. */
	failInsert: Set<string>;
	/** Tables an older database does not have yet: whatever is asked of them fails. */
	missing: Set<string>;
	/** Database functions by name; one that throws answers with its error, and one that is not here answers as an older database does. */
	rpc: Record<string, (args: Row) => unknown>;
	// biome-ignore lint/suspicious/noExplicitAny: stands in for SupabaseClient
	client: any;
}

/** A column's value, or one inside a json column (`kind_def->>slug`, `args->stamp->>instance`). */
function cell(row: Row, col: string): unknown {
	const [name, ...keys] = col.split(/->>?/);
	return keys.reduce<unknown>((value, key) => (value as Row | null | undefined)?.[key] ?? null, row[name]);
}

/** Negative, zero or positive, as the database orders the two: numbers by size, anything else as text. */
function compare(a: unknown, b: unknown): number {
	if (typeof a === "number" && typeof b === "number") return a - b;
	return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** The parts of a list of filters: a comma inside brackets, as in in.(…) or and(…), does not start the next one. */
function partsOf(expr: string): string[] {
	const parts = [""];
	let depth = 0;
	for (const c of expr) {
		depth += c === "(" ? 1 : c === ")" ? -1 : 0;
		if (c === "," && depth === 0) parts.push("");
		else parts[parts.length - 1] += c;
	}
	return parts;
}

/**
 * What a select answers of a row: the columns it names ("col", "col->key->>key", either with a name of its own before
 * it), as the database does, so that code which reads a column it never asked for is found out. The whole row for "*",
 * and for a select that reaches into another table, which these do not join.
 */
function answering(columns = "*"): (row: Row) => Row {
	const parts = partsOf(columns.replace(/\s/g, "")).filter(Boolean);
	const named = parts.filter((p) => p !== "*" && !p.includes("(")).map((part) => {
		const [, own, path] = part.match(/^(?:(\w+):)?([^:]+)/) as RegExpMatchArray;
		const keys = path.split(/->>?/);
		return { name: own ?? (keys.at(-1) as string), path, column: keys.length === 1, text: /->>\w+$/.test(path) };
	});
	const whole = named.length < parts.length;
	return (row) => {
		const out: Row = whole ? { ...row } : {};
		for (const { name, path, column, text } of named) {
			const value = cell(row, path);
			if (column && value === undefined) continue;
			out[name] = text && value != null ? (typeof value === "object" ? JSON.stringify(value) : String(value)) : value;
		}
		return out;
	};
}

function orFilter(expr: string): Filter {
	const parts = partsOf(expr).map((part): Filter => {
		if (/^and\(.*\)$/.test(part)) {
			// Each of its parts, as an or() of one.
			const all = partsOf(part.slice(4, -1)).map(orFilter);
			return (row) => all.every((f) => f(row));
		}
		const [col, op, ...rest] = part.split(".");
		const value = rest.join(".");
		if (op === "not" && value === "is.null") return (row: Row) => row[col] != null;
		if (op === "in" && /^\(.*\)$/.test(value)) {
			const list = value.slice(1, -1).split(",");
			return (row: Row) => row[col] != null && list.includes(String(row[col]));
		}
		if (op === "is" && value === "null") return (row: Row) => row[col] == null;
		if (op === "eq") return (row: Row) => String(row[col]) === value;
		if (op === "neq") return (row: Row) => row[col] != null && String(row[col]) !== value;
		if (op === "lt") return (row: Row) => row[col] != null && String(row[col]) < value;
		if (op === "gt") return (row: Row) => row[col] != null && String(row[col]) > value;
		if (op === "lte") return (row: Row) => row[col] != null && String(row[col]) <= value;
		if (op === "gte") return (row: Row) => row[col] != null && String(row[col]) >= value;
		// With a % at both ends: somewhere in it.
		if (op === "ilike" && /^%[^%_\\]*%$/.test(value)) return (row: Row) => row[col] != null && String(row[col]).toLowerCase().includes(value.slice(1, -1).toLowerCase());
		throw new Error(`fake-tables: unsupported or() part "${part}"`);
	});
	return (row) => parts.some((f) => f(row));
}

class Query implements PromiseLike<{ data: unknown; error: { message: string; code?: string } | null; count?: number }> {
	private filters: Filter[] = [];
	private op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
	private payload: Row | Row[] | null = null;
	private conflict: { columns: string[]; keep: boolean } = { columns: ["id"], keep: false };
	private returning = false;
	private one: "single" | "maybe" | null = null;
	private head = false;
	private wantCount = false;
	private orderBy: Array<{ col: string; asc: boolean }> = [];
	private max: number | null = null;
	private from: number | null = null;
	private answer = answering();

	constructor(
		private db: FakeTables,
		private table: string,
	) {}

	select(cols?: string, opts?: { count?: string; head?: boolean }) {
		this.answer = answering(cols);
		if (this.op !== "select") this.returning = true;
		if (opts?.head) this.head = true;
		if (opts?.count) this.wantCount = true;
		return this;
	}
	insert(payload: Row | Row[]) { this.op = "insert"; this.payload = payload; return this; }
	upsert(payload: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
		this.op = "upsert";
		this.payload = payload;
		this.conflict = { columns: (opts?.onConflict ?? "id").split(",").map((c) => c.trim()), keep: opts?.ignoreDuplicates === true };
		return this;
	}
	update(payload: Row) { this.op = "update"; this.payload = payload; return this; }
	delete() { this.op = "delete"; return this; }
	eq(col: string, value: unknown) { this.filters.push((r) => cell(r, col) === value); return this; }
	/** Case-insensitive, with the pattern's own % and _ escapes taken as written: whole-value matches only. */
	ilike(col: string, value: string) { this.filters.push((r) => r[col] != null && String(r[col]).toLowerCase() === value.replace(/\\([%_\\])/g, "$1").toLowerCase()); return this; }
	like(col: string, pattern: string) {
		const whole = new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("%", ".*").replaceAll("_", ".")}$`, "s");
		this.filters.push((r) => cell(r, col) != null && whole.test(String(cell(r, col))));
		return this;
	}
	neq(col: string, value: unknown) { this.filters.push((r) => r[col] !== value); return this; }
	in(col: string, values: unknown[]) { this.filters.push((r) => values.includes(cell(r, col))); return this; }
	lt(col: string, value: string | number) { this.filters.push((r) => r[col] != null && compare(r[col], value) < 0); return this; }
	lte(col: string, value: string | number) { this.filters.push((r) => r[col] != null && compare(r[col], value) <= 0); return this; }
	gte(col: string, value: string | number) { this.filters.push((r) => r[col] != null && compare(r[col], value) >= 0); return this; }
	is(col: string, value: null) { this.filters.push((r) => (cell(r, col) ?? null) === value); return this; }
	not(col: string, op: string, value: string | null) {
		if (op === "in" && value !== null) {
			const values = value.slice(1, -1).split(",");
			this.filters.push((r) => cell(r, col) != null && !values.includes(String(cell(r, col))));
			return this;
		}
		if (op === "like" && value !== null) {
			const start = value.replace(/%$/, "");
			this.filters.push((r) => cell(r, col) != null && !String(cell(r, col)).startsWith(start));
			return this;
		}
		if (op !== "is" || value !== null) throw new Error(`fake-tables: unsupported not("${col}", "${op}")`);
		this.filters.push((r) => cell(r, col) != null);
		return this;
	}
	contains(col: string, part: Row) {
		this.filters.push((r) => Object.entries(part).every(([key, value]) => (r[col] as Row | null)?.[key] === value));
		return this;
	}
	gt(col: string, value: string | number) { this.filters.push((r) => r[col] != null && compare(r[col], value) > 0); return this; }
	or(expr: string) { this.filters.push(orFilter(expr)); return this; }
	order(col: string, opts?: { ascending?: boolean }) { this.orderBy.push({ col, asc: opts?.ascending !== false }); return this; }
	limit(n: number) { this.max = n; return this; }
	range(first: number, last: number) { this.from = first; this.max = last - first + 1; return this; }
	single() { this.one = "single"; return this; }
	maybeSingle() { this.one = "maybe"; return this; }

	private run(): { data: unknown; error: { message: string; code?: string } | null; count?: number } {
		if (this.db.missing.has(this.table)) return { data: null, error: { message: `Could not find the table 'public.${this.table}' in the schema cache`, code: "PGRST205" } };
		if (!this.db.tables[this.table]) this.db.tables[this.table] = [];
		const rows = this.db.tables[this.table];
		let out: Row[];
		if (this.op === "insert") {
			if (this.db.failInsert.delete(this.table)) return { data: null, error: { message: "insert failed" } };
			const incoming: Row[] = (Array.isArray(this.payload) ? this.payload : [this.payload as Row]).map((r) => ({
				id: randomUUID(),
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				...this.db.defaults[this.table],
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
		} else if (this.op === "upsert") {
			out = [];
			for (const row of Array.isArray(this.payload) ? this.payload : [this.payload as Row]) {
				const there = rows.find((r) => this.conflict.columns.every((col) => r[col] === row[col]));
				if (there && this.conflict.keep) continue;
				const kept = there ? Object.assign(there, row) : { id: randomUUID(), ...row };
				if (!there) rows.push(kept);
				out.push(kept);
			}
		} else {
			const matched = rows.filter((r) => this.filters.every((f) => f(r)));
			const change = this.op === "update" ? (this.payload as Row) : {};
			for (const col of this.db.unique[this.table] ?? []) {
				if (matched.length && change[col] != null && rows.some((r) => r[col] === change[col] && r !== matched[0])) {
					return { data: null, error: { message: `duplicate key value violates unique constraint on ${col}`, code: "23505" } };
				}
			}
			if (this.op === "update") for (const r of matched) Object.assign(r, this.payload);
			if (this.op === "delete") this.db.tables[this.table] = rows.filter((r) => !matched.includes(r));
			out = matched;
		}
		if (this.orderBy.length > 0) {
			const text = (row: Row, col: string) => String(row[col]);
			out = [...out].sort((a, b) => {
				const by = this.orderBy.find(({ col }) => text(a, col) !== text(b, col));
				return by ? (text(a, by.col) < text(b, by.col) ? -1 : 1) * (by.asc ? 1 : -1) : 0;
			});
		}
		const count = this.wantCount ? (this.from != null ? out.length : Math.min(out.length, this.max ?? out.length)) : undefined;
		if (this.from != null) out = out.slice(this.from);
		if (this.max != null) out = out.slice(0, this.max);
		if (this.head) return { data: null, error: null, count };
		if (this.op !== "select" && !this.returning) return { data: null, error: null, count };
		const copies = out.map(this.answer);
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

export function fakeTables(seed: Record<string, Row[]> = {}, unique: Record<string, string[]> = {}, defaults: Record<string, Row> = {}): FakeTables {
	const db: FakeTables = {
		tables: Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, v.map((r) => ({ ...r }))])),
		unique,
		defaults,
		failInsert: new Set(),
		missing: new Set(),
		rpc: {},
		client: null,
	};
	db.client = {
		from: (table: string) => new Query(db, table),
		rpc: async (name: string, args: Row = {}) => {
			const run = db.rpc[name];
			if (!run) return { data: null, error: { message: `Could not find the function public.${name}`, code: "PGRST202" } };
			try {
				return { data: (await run(args)) ?? null, error: null };
			} catch (e) {
				return { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
			}
		},
	};
	return db;
}
