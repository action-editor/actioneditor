/**
 * A stand-in for the source store (turbopuffer) in tests: holds records and
 * answers the queries lib/source/store/look.ts sends, as the store does.
 */

type Rec = Record<string, unknown>;

/** A store holding these records. `asked` is every query it was sent. */
export function recordStore(records: Rec[]) {
	const asked: Rec[] = [];
	const cosDist = (a: number[], b: number[]) => {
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
	const holds = (r: Rec, f: unknown): boolean => {
		if (!f) return true;
		const [a, op, v] = f as [string, string, unknown];
		if (a === "And") return (op as unknown as unknown[]).every((x) => holds(r, x));
		const x = r[a] as number | string;
		if (op === "Eq") return x === v;
		if (op === "In") return (v as unknown[]).includes(x);
		if (op === "Gt") return (x as number) > (v as number);
		if (op === "Gte") return (x as number) >= (v as number);
		if (op === "Lt") return (x as number) < (v as number);
		if (op === "Lte") return (x as number) <= (v as number);
		throw new Error(`unexpected filter ${op}`);
	};
	const run = (q: Rec) => {
		asked.push(q);
		const [attr, how, value] = q.rank_by as [string, string, unknown];
		let rows = records.filter((r) => holds(r, q.filters)).map((r) => ({ ...r }) as Rec);
		if (how === "ANN" || how === "kNN") {
			for (const r of rows) r.$dist = cosDist(r[attr] as number[], value as number[]);
			rows.sort((x, y) => (x.$dist as number) - (y.$dist as number));
		} else rows.sort((x, y) => (x[attr] as number | string) < (y[attr] as number | string) ? -1 : (x[attr] as number | string) > (y[attr] as number | string) ? 1 : 0);
		rows = rows.slice(0, q.limit as number);
		if (q.include_attributes === true) return { rows };
		const keep = new Set(["id", "$dist", ...((q.include_attributes as string[]) ?? [])]);
		return { rows: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => keep.has(k)))) };
	};
	const fetch = async (_url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body)) as Rec;
		const out = Array.isArray(body.queries) ? { results: (body.queries as Rec[]).map(run) } : run(body);
		return new Response(JSON.stringify(out), { status: 200 });
	};
	/** The look-alike searches among the queries asked. */
	const searches = () => asked.filter((q) => ["ANN", "kNN"].includes(String((q.rank_by as unknown[])?.[1])));
	return { asked, searches, fetch };
}

/**
 * Run `fn` with the store's address answered by `fetch`, for code that
 * offers no seam of its own. Any other address is refused.
 */
export async function withStore<T>(fetch: (url: string, init: RequestInit) => Promise<Response>, fn: () => Promise<T>): Promise<T> {
	const realFetch = globalThis.fetch;
	const realKey = process.env.TURBOPUFFER_API_KEY;
	process.env.TURBOPUFFER_API_KEY = "test-key";
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		if (!String(url).includes(".turbopuffer.com/")) throw new Error(`unexpected request to ${String(url)}`);
		return fetch(String(url), init ?? {});
	}) as typeof globalThis.fetch;
	try {
		return await fn();
	} finally {
		globalThis.fetch = realFetch;
		if (realKey === undefined) delete process.env.TURBOPUFFER_API_KEY;
		else process.env.TURBOPUFFER_API_KEY = realKey;
	}
}

/**
 * A unit vector whose cosine to `to` is `cosine`. `axis` picks which
 * direction the rest of it points in, so two calls give different vectors.
 */
export function vectorAt(to: number[], cosine: number, axis = 0): number[] {
	const n = Math.hypot(...to);
	const u = to.map((x) => x / n);
	// A direction at right angles to u: one axis, less its part along u.
	const w = u.map((x, i) => (i === axis ? 1 : 0) - u[axis] * x);
	const wn = Math.hypot(...w);
	const side = Math.sqrt(Math.max(0, 1 - cosine * cosine));
	return u.map((x, i) => cosine * x + (side * w[i]) / wn);
}

/**
 * A store that accepts every write and answers every query with no rows,
 * keeping what it was sent. `at` numbers each request on a counter the test
 * may share with its database stand-in, to tell which came first.
 */
export function storeLog(tick: () => number = () => 0) {
	const requests: Array<{ at: number; namespace: string; path: string; body: Rec }> = [];
	const fetch = async (url: string, init: RequestInit) => {
		const m = /\/v2\/namespaces\/([^/?]+)(\/[a-z]+)?/.exec(url);
		const body = init.body ? (JSON.parse(String(init.body)) as Rec) : {};
		requests.push({ at: tick(), namespace: m?.[1] ?? "", path: m?.[2] ?? "", body });
		const out = m?.[2] === "/query" ? (Array.isArray(body.queries) ? { results: (body.queries as Rec[]).map(() => ({ rows: [] })) } : { rows: [] }) : { status: "OK" };
		return new Response(JSON.stringify(out), { status: 200 });
	};
	const writes = (namespace: string) => requests.filter((r) => r.namespace === namespace && r.path === "");
	return { requests, writes, fetch };
}

/**
 * A store that keeps what it is written, by namespace, and answers the
 * writes and queries lib/source/store sends as turbopuffer does: removals by
 * filter before the rows of the same request, exact and approximate nearest
 * searches over the namespace's vector, ordering by an attribute, counts,
 * and 404 for a namespace nothing was written to.
 */
export function memoryStore() {
	const spaces = new Map<string, Map<string, Rec>>();
	const requests: Array<{ namespace: string; path: string; body: Rec }> = [];
	const fetch = async (url: string, init: RequestInit) => {
		const m = /\/v2\/namespaces\/([^/?]+)(\/[a-z]+)?/.exec(url);
		const namespace = m?.[1] ?? "";
		const path = m?.[2] ?? "";
		const body = init.body ? (JSON.parse(String(init.body)) as Rec) : {};
		requests.push({ namespace, path, body });
		if (path === "") {
			const rows = (body.upsert_rows as Rec[] | undefined) ?? [];
			if (!spaces.has(namespace)) {
				if (!rows.length) return new Response("namespace not found", { status: 404 });
				spaces.set(namespace, new Map());
			}
			const space = spaces.get(namespace) as Map<string, Rec>;
			if (body.delete_by_filter) {
				const gone = recordStore([...space.values()]);
				const res = await gone.fetch("", { body: JSON.stringify({ rank_by: ["id", "asc"], filters: body.delete_by_filter, limit: 1e9 }) });
				for (const r of ((await res.json()) as { rows: Rec[] }).rows) space.delete(String(r.id));
			}
			for (const r of rows) space.set(String(r.id), r);
			return new Response(JSON.stringify({ status: "OK" }), { status: 200 });
		}
		const space = spaces.get(namespace);
		if (!space) return new Response("namespace not found", { status: 404 });
		const held = recordStore([...space.values()]);
		if (body.aggregate_by) {
			const res = await held.fetch("", { body: JSON.stringify({ rank_by: ["id", "asc"], filters: body.filters, limit: 1e9 }) });
			const n = ((await res.json()) as { rows: Rec[] }).rows.length;
			return new Response(JSON.stringify({ aggregations: { n } }), { status: 200 });
		}
		return held.fetch("", { body: JSON.stringify(body) });
	};
	const records = (namespace: string) => [...(spaces.get(namespace)?.values() ?? [])];
	return { requests, records, fetch };
}

/**
 * A database stand-in holding rows by table, for code that reads and writes
 * through the PostgREST builder: select with eq / neq / in / is / not-is-null
 * / lt / lte / gt / gte / match filters, order, range and limit; insert,
 * update, delete, and upsert on the columns `onConflict` names (with
 * `ignoreDuplicates`). A `.select()` after a write answers the rows it wrote.
 * `writes` lists what changed, in order.
 */
export function memoryDb(tables: Record<string, Rec[]>) {
	const writes: Array<{ table: string; op: string; rows: number; patch?: Rec }> = [];
	const from = (table: string) => {
		if (!tables[table]) tables[table] = [];
		let op: "select" | "insert" | "update" | "delete" | "upsert" = "select";
		let patch: Rec = {};
		let added: Rec[] = [];
		let conflict: string[] = [];
		let ignoreDuplicates = false;
		let returning = false;
		const tests: Array<(r: Rec) => boolean> = [];
		const orders: string[] = [];
		let window: [number, number] | null = null;
		let wantCount = false;
		const answer = (rows: Rec[]) => ({ data: returning ? rows.map((r) => ({ ...r })) : null, error: null, count: null });
		const run = () => {
			if (op === "insert") {
				const copies = added.map((r) => ({ ...r }));
				tables[table].push(...copies);
				writes.push({ table, op, rows: added.length });
				return answer(copies);
			}
			if (op === "upsert") {
				const touched: Rec[] = [];
				for (const row of added) {
					const held = conflict.length ? tables[table].find((r) => conflict.every((c) => r[c] === row[c])) : undefined;
					if (held && ignoreDuplicates) continue;
					if (held) Object.assign(held, row);
					else tables[table].push({ ...row });
					touched.push(held ?? tables[table][tables[table].length - 1]);
				}
				writes.push({ table, op, rows: touched.length });
				return answer(touched);
			}
			let rows = tables[table].filter((r) => tests.every((t) => t(r)));
			if (op === "update") {
				for (const r of rows) Object.assign(r, patch);
				writes.push({ table, op, rows: rows.length, patch });
				return answer(rows);
			}
			if (op === "delete") {
				tables[table] = tables[table].filter((r) => !rows.includes(r));
				writes.push({ table, op, rows: rows.length });
				return answer(rows);
			}
			const count = wantCount ? rows.length : null;
			for (const column of [...orders].reverse()) {
				rows = [...rows].sort((a, b) => ((a[column] as number) < (b[column] as number) ? -1 : (a[column] as number) > (b[column] as number) ? 1 : 0));
			}
			if (window) rows = rows.slice(window[0], window[1] + 1);
			return { data: rows.map((r) => ({ ...r })), error: null, count };
		};
		const b: Record<string, unknown> = {};
		const keep = (t: (r: Rec) => boolean) => {
			tests.push(t);
			return b;
		};
		const order = (x: unknown, y: unknown) => (x === y ? 0 : (x as number) < (y as number) ? -1 : 1);
		Object.assign(b, {
			select: (_columns?: string, o?: { count?: string }) => {
				wantCount = Boolean(o?.count);
				if (op !== "select") returning = true;
				return b;
			},
			insert: (rows: Rec | Rec[]) => {
				op = "insert";
				added = Array.isArray(rows) ? rows : [rows];
				return b;
			},
			upsert: (rows: Rec | Rec[], o?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
				op = "upsert";
				added = Array.isArray(rows) ? rows : [rows];
				conflict = (o?.onConflict ?? "")
					.split(",")
					.map((c) => c.trim())
					.filter(Boolean);
				ignoreDuplicates = o?.ignoreDuplicates === true;
				return b;
			},
			lt: (c: string, v: unknown) => keep((r) => r[c] != null && order(r[c], v) < 0),
			lte: (c: string, v: unknown) => keep((r) => r[c] != null && order(r[c], v) <= 0),
			gt: (c: string, v: unknown) => keep((r) => r[c] != null && order(r[c], v) > 0),
			gte: (c: string, v: unknown) => keep((r) => r[c] != null && order(r[c], v) >= 0),
			update: (p: Rec) => {
				op = "update";
				patch = p;
				return b;
			},
			delete: () => {
				op = "delete";
				return b;
			},
			eq: (c: string, v: unknown) => keep((r) => r[c] === v),
			neq: (c: string, v: unknown) => keep((r) => r[c] !== v),
			in: (c: string, v: unknown[]) => keep((r) => v.includes(r[c])),
			is: (c: string, v: unknown) => keep((r) => (r[c] ?? null) === v),
			not: (c: string, _is: string, v: unknown) => keep((r) => (r[c] ?? null) !== v),
			match: (m: Rec) => keep((r) => Object.entries(m).every(([c, v]) => r[c] === v)),
			order: (c: string) => {
				orders.push(c);
				return b;
			},
			range: (a: number, z: number) => {
				window = [a, z];
				return b;
			},
			limit: (n: number) => {
				window = [0, n - 1];
				return b;
			},
			maybeSingle: () => Promise.resolve({ ...run(), data: (run().data as Rec[] | null)?.[0] ?? null }),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
		});
		return b;
	};
	return { client: { from } as unknown, tables, writes };
}
