/**
 * Our file index's tables (provider_file_index, provider_file_walks,
 * provider_folder_listings) in memory behind the parts of the Supabase client
 * lib/storage/provider-file-index.ts and its readers use: select with eq, in,
 * is, not, lt, or, order (nullsFirst too), limit, range and maybeSingle;
 * update (with a returning select), upsert on each table's key, insert and
 * delete; and rpc, played by the function a test passes (missing otherwise,
 * as before a migration is applied). Any other table reads as empty, and
 * writes to it change nothing. Every call is recorded.
 */

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;
type Answer = { data: unknown; error: { message: string; code?: string } | null };

const KEYS: Record<string, string[]> = {
	provider_file_index: ["user_id", "provider", "location_id", "file_id"],
	provider_file_walks: ["user_id", "provider", "location_id"],
	provider_folder_listings: ["user_id", "provider", "location_id", "folder_id"],
};

export interface FileIndexCall {
	table: string;
	op: "select" | "insert" | "upsert" | "update" | "delete" | "rpc";
	columns?: string;
	filters: string[];
	args?: Record<string, unknown>;
}

export type RpcHandler = (fn: string, args: Record<string, unknown>, tables: Record<string, Row[]>) => Answer;

/** Top-level comma split of a PostgREST `or` expression. */
function terms(expr: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of expr) {
		if (ch === "(") depth++;
		if (ch === ")") depth--;
		if (ch === "," && depth === 0) {
			out.push(current);
			current = "";
		} else current += ch;
	}
	if (current) out.push(current);
	return out;
}

function matchesTerm(row: Row, term: string): boolean {
	const group = /^(and|or)\((.*)\)$/.exec(term);
	if (group) {
		const parts = terms(group[2] as string);
		return group[1] === "and" ? parts.every((p) => matchesTerm(row, p)) : parts.some((p) => matchesTerm(row, p));
	}
	const [column, op, ...rest] = term.split(".");
	const value = rest.join(".");
	const actual = row[column as string];
	switch (op) {
		case "eq":
			return actual != null && String(actual) === value;
		case "is":
			return value === "null" ? actual == null : String(actual) === value;
		case "lt":
			return actual != null && String(actual) < value;
		default:
			throw new Error(`file-index-db: unsupported or() operator ${op}`);
	}
}

export function fileIndexDb(seed: Record<string, Row[]> = {}, opts: { rpc?: RpcHandler; failReads?: Set<string> } = {}) {
	const tables: Record<string, Row[]> = {};
	for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => ({ ...r }));
	const calls: FileIndexCall[] = [];

	const from = (table: string) => {
		const call: FileIndexCall = { table, op: "select", filters: [] };
		const filters: Filter[] = [];
		let payload: Row | Row[] | null = null;
		let returning = false;
		const order: Array<{ column: string; ascending: boolean; nullsFirst: boolean }> = [];
		let limit: number | null = null;
		let range: [number, number] | null = null;
		const q: Record<string, unknown> = {};
		const add = (desc: string, filter: Filter) => {
			call.filters.push(desc);
			filters.push(filter);
			return q;
		};
		q.select = (columns = "*") => {
			if (call.op === "select") call.columns = columns;
			else returning = true;
			return q;
		};
		q.eq = (c: string, v: unknown) => add(`eq.${c}`, (r) => r[c] === v);
		q.neq = (c: string, v: unknown) => add(`neq.${c}`, (r) => r[c] !== v);
		q.in = (c: string, v: unknown[]) => add(`in.${c}`, (r) => v.includes(r[c]));
		q.is = (c: string, v: unknown) => add(`is.${c}`, (r) => (r[c] ?? null) === v);
		q.not = (c: string, op: string, v: unknown) => {
			if (op !== "is") throw new Error(`file-index-db: unsupported not() operator ${op}`);
			return add(`not.${c}`, (r) => (r[c] ?? null) !== v);
		};
		q.lt = (c: string, v: unknown) => add(`lt.${c}`, (r) => r[c] != null && String(r[c]) < String(v));
		q.or = (expr: string) => add(`or.${expr}`, (r) => terms(expr).some((t) => matchesTerm(r, t)));
		q.order = (column: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) => {
			order.push({ column, ascending: o.ascending !== false, nullsFirst: o.nullsFirst === true });
			return q;
		};
		q.limit = (n: number) => {
			limit = n;
			return q;
		};
		q.range = (a: number, b: number) => {
			range = [a, b];
			return q;
		};
		q.update = (values: Row) => {
			call.op = "update";
			payload = values;
			return q;
		};
		q.upsert = (values: Row | Row[]) => {
			call.op = "upsert";
			payload = values;
			return q;
		};
		q.insert = (values: Row | Row[]) => {
			call.op = "insert";
			payload = values;
			return q;
		};
		q.delete = () => {
			call.op = "delete";
			return q;
		};
		const run = (): Answer => {
			calls.push(call);
			if (opts.failReads?.has(table) && call.op === "select") {
				return { data: null, error: { message: `relation "${table}" is unreachable` } };
			}
			if (!tables[table]) tables[table] = [];
			const rows: Row[] = tables[table] ?? [];
			const hit = () => rows.filter((r) => filters.every((f) => f(r)));
			if (call.op === "upsert" || call.op === "insert") {
				const keys = KEYS[table];
				for (const value of Array.isArray(payload) ? payload : [payload as Row]) {
					const found = keys ? rows.find((r) => keys.every((k) => r[k] === value[k])) : undefined;
					if (found) Object.assign(found, value);
					else rows.push({ ...value });
				}
				return { data: null, error: null };
			}
			if (call.op === "update") {
				const changed = hit();
				for (const r of changed) Object.assign(r, payload);
				return { data: returning ? changed.map((r) => ({ ...r })) : null, error: null };
			}
			if (call.op === "delete") {
				const gone = new Set(hit());
				tables[table] = rows.filter((r) => !gone.has(r));
				return { data: null, error: null };
			}
			let out = hit();
			if (order.length) {
				out = [...out].sort((a, b) => {
					for (const { column, ascending, nullsFirst } of order) {
						const x = a[column] ?? null;
						const y = b[column] ?? null;
						if (x === y) continue;
						if (x === null) return nullsFirst ? -1 : 1;
						if (y === null) return nullsFirst ? 1 : -1;
						const cmp = String(x) < String(y) ? -1 : 1;
						return ascending ? cmp : -cmp;
					}
					return 0;
				});
			}
			if (range) out = out.slice(range[0], range[1] + 1);
			if (limit != null) out = out.slice(0, limit);
			return { data: out.map((r) => ({ ...r })), error: null };
		};
		q.maybeSingle = () => {
			const out = run();
			return Promise.resolve({ data: Array.isArray(out.data) ? (out.data[0] ?? null) : out.data, error: out.error });
		};
		q.single = q.maybeSingle;
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
		q.then = (resolve: (v: Answer) => unknown, reject?: (e: unknown) => unknown) =>
			Promise.resolve().then(run).then(resolve, reject);
		return q;
	};

	const rpc = (fn: string, args: Record<string, unknown>) => {
		calls.push({ table: fn, op: "rpc", filters: [], args });
		const answer: Answer = opts.rpc
			? opts.rpc(fn, args, tables)
			: { data: null, error: { code: "PGRST202", message: `Could not find the function public.${fn} in the schema cache` } };
		return Promise.resolve(answer);
	};

	return { tables, calls, client: { from, rpc } as never };
}
