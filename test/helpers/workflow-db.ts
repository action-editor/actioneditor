/**
 * What the tests of a scope's own HighLevel workflow machines share: tables in memory that answer the way the
 * database does (copies, at most 1,000 rows a read, fields inside a JSON column), and an account at Clore in memory.
 */
import type { CloreOrder } from "../../lib/fleet/providers/clore";

export type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;

export interface Query {
	table: string;
	op: "select" | "insert" | "update" | "delete";
	patch?: Row;
}

export interface DbHooks {
	/** Runs before each query; may change the tables. */
	before?: (q: Query) => void | Promise<void>;
	/** The message of a failed query; nothing for one that works. */
	fail?: (q: Query) => string | null | undefined | false;
}

const READ_ROWS = 1000;

/** A value matched whole against a LIKE pattern: % is anything, also in the middle. */
export function isLike(value: unknown, pattern: string): boolean {
	const parts = pattern.split("%").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	return value != null && new RegExp(`^${parts.join(".*")}$`, "s").test(String(value));
}

export function workflowDb(tables: Tables, hooks: DbHooks = {}) {
	const get = (row: Row, column: string): unknown => {
		const path = column.split(/->>?/);
		// A row from before named keys is the scope's default connection.
		if (path.length === 1) return column === "key_id" ? (row[column] ?? "") : (row[column] ?? null);
		return path.reduce<unknown>((at, name) => (at as Row | null | undefined)?.[name], row) ?? null;
	};
	const from = (table: string) => {
		const filters: Array<(r: Row) => boolean> = [];
		const sorts: Array<{ by: string; up: boolean }> = [];
		const query: Query = { table, op: "select" };
		let most = READ_ROWS;
		let answers = false;
		const matching = () => {
			const found = (tables[table] ??= []).filter((r) => filters.every((f) => f(r)));
			const order = (a: Row, b: Row) => sorts.reduce((so, s) => so || String(get(a, s.by)).localeCompare(String(get(b, s.by))) * (s.up ? 1 : -1), 0);
			return [...found].sort(order).slice(0, most);
		};
		const run = async (): Promise<{ data: Row[] | null; error: { message: string } | null }> => {
			await hooks.before?.(query);
			const problem = hooks.fail?.(query);
			if (problem) return { data: null, error: { message: problem } };
			if (query.op === "insert") {
				(tables[table] ??= []).push(structuredClone(query.patch as Row));
				return { data: null, error: null };
			}
			const hit = matching();
			if (query.op === "delete") tables[table] = (tables[table] ?? []).filter((r) => !hit.includes(r));
			if (query.op === "update") for (const r of hit) Object.assign(r, structuredClone(query.patch));
			return { data: query.op === "select" || answers ? hit.map((r) => structuredClone(r)) : null, error: null };
		};
		const write = (op: Query["op"], patch?: Row) => {
			Object.assign(query, { op, patch });
			return q;
		};
		const where = (keep: (r: Row) => boolean) => {
			filters.push(keep);
			return q;
		};
		const q = {
			select: () => ((answers = true), q),
			insert: (p: Row) => write("insert", p),
			update: (p: Row) => write("update", p),
			delete: () => write("delete"),
			eq: (c: string, v: unknown) => where((r) => get(r, c) === v),
			neq: (c: string, v: unknown) => where((r) => get(r, c) !== v),
			gte: (c: string, v: string) => where((r) => String(get(r, c) ?? "") >= v),
			is: (c: string, v: unknown) => where((r) => get(r, c) === v),
			in: (c: string, vs: readonly unknown[]) => where((r) => vs.includes(get(r, c))),
			not: (c: string, op: string, v: unknown) =>
				where(op === "in" ? (r) => !String(v).replace(/^\(|\)$/g, "").split(",").includes(String(get(r, c))) : (r) => get(r, c) !== v),
			like: (c: string, pattern: string) => where((r) => isLike(get(r, c), pattern)),
			order: (by: string, o?: { ascending?: boolean }) => (sorts.push({ by, up: o?.ascending !== false }), q),
			limit: (n: number) => ((most = Math.min(n, READ_ROWS)), q),
			maybeSingle: async () => {
				const { data, error } = await run();
				return { data: data?.[0] ?? null, error };
			},
			// biome-ignore lint/suspicious/noThenProperty: a query runs when it is awaited, as the real one does.
			then: (ok: (v: Awaited<ReturnType<typeof run>>) => unknown, no?: (e: unknown) => unknown) => run().then(ok, no),
		};
		return q;
	};
	return { from } as never;
}

/** A connection as it is stored, its key sealed. */
export async function sealedConnection(provider: "clore" | "salad" | "huggingface", details: Record<string, string>, over: { company?: string; key?: string } & Row = {}): Promise<Row> {
	const { seal } = await import("../../lib/credentials/seal");
	const { company = "co1", key = `${provider}-key`, ...rest } = over;
	return {
		company_id: company,
		location_id: null,
		key_id: "",
		provider,
		status: "ok",
		updated_at: "2026-12-01T00:00:00.000Z",
		secret_sealed: seal("ghl-workflow-backends", `company:${company}:${provider}`, key),
		details,
		...rest,
	};
}

/**
 * An account at Clore with a market. `answer`: what create_order does. `made`: it rents the server and says so;
 * `unsaid`: it rents it and no answer comes; `lost`: no answer comes and nothing was rented; `refused`: it says no.
 */
export function cloreAccount(servers: Array<{ id: number; usdPerDay: number }> = [{ id: 11, usdPerDay: 1.2 }]) {
	const account = {
		orders: [] as CloreOrder[],
		cancelled: [] as number[],
		answer: "made" as "made" | "unsaid" | "lost" | "refused",
		/** Runs while an order is being made. */
		whileRenting: undefined as (() => Promise<unknown>) | undefined,
		listFails: false,
		cancelFails: false,
		live: () => account.orders.filter((o) => !o.expired).map((o) => Number(o.id)),
		client: {} as never,
	};
	let next = 500;
	const client = {
		marketplace: async () =>
			servers.map((s) => ({
				id: s.id,
				specs: { gpu: "1x NVIDIA GeForce RTX 3090", gpuram: 24, ram: 64, cpu: "16 core", disk: "NVMe disk 247.3GB", net: { down: 200, up: 50, cc: "US" } },
				reliability: 0.95,
				mrl: 168,
				cuda_version: "12.4",
				price: { usd: { on_demand_usd: s.usdPerDay } },
			})),
		wallets: async () => [],
		createOrder: async (o: { id: number; env?: Record<string, string> }) => {
			const { CloreApiError } = await import("../../lib/fleet/providers/clore");
			if (account.answer === "refused") throw new CloreApiError("Clore /create_order → not enough balance", 200, null, "/create_order", true);
			const order = { id: next++, server: o.id, env: o.env } as unknown as CloreOrder;
			if (account.answer !== "lost") account.orders.push(order);
			await account.whileRenting?.();
			if (account.answer !== "made") throw new Error("fetch failed");
			return order;
		},
		myOrders: async () => {
			if (account.listFails) throw new Error("Clore /my_orders → 502");
			return account.orders.map((o) => ({ ...o }));
		},
		cancelOrder: async (id: number) => {
			if (account.cancelFails) throw new Error("Clore /cancel_order → 500");
			account.cancelled.push(id);
			for (const o of account.orders) if (Number(o.id) === id) o.expired = true;
		},
	};
	account.client = client as never;
	return account;
}

/** Runs with a worker image set and no model mirror, so that no registry is asked. */
export async function withWorkerImage<T>(run: () => Promise<T>): Promise<T> {
	const names = ["CLORE_IMAGE", "HF_MIRROR_BASE", "FLEET_MAX_OFFER_USD_PER_HOUR"] as const;
	const before = names.map((name) => process.env[name]);
	process.env.CLORE_IMAGE = "ghcr.io/acme/box:latest";
	delete process.env.HF_MIRROR_BASE;
	delete process.env.FLEET_MAX_OFFER_USD_PER_HOUR;
	try {
		return await run();
	} finally {
		names.forEach((name, i) => {
			if (before[i] === undefined) delete process.env[name];
			else process.env[name] = before[i];
		});
	}
}

/** What is written to the log as a warning while `run` runs. */
export async function warningsOf(run: () => Promise<unknown>): Promise<string[]> {
	const said: string[] = [];
	const warn = console.warn;
	console.warn = (...args: unknown[]) => void said.push(args.join(" "));
	try {
		await run();
	} finally {
		console.warn = warn;
	}
	return said;
}
