/**
 * IndexedDB held in memory, for unit tests of the modules that keep things in
 * this browser (packages/actioneditor-editor/services/local-sources.ts,
 * local-projects.ts, media-storage.ts through @actioneditor/core). Requests answer
 * on a later tick, transactions complete once their requests have and go one
 * after the other, key ranges and indexes read as IndexedDB reads them, and a
 * store named in failWrites refuses puts the way a full or refusing browser
 * store does: the put fails, and its transaction with it.
 *
 * Call installMemoryIndexedDb() before the first import of such a module.
 */

type Key = unknown;

function keyRank(k: Key): number {
	if (Array.isArray(k)) return 4;
	if (typeof k === "string") return 3;
	if (k instanceof Date) return 2;
	return 1;
}

/** IndexedDB's key order: numbers, dates, strings, then arrays element by element. */
function compareKeys(a: Key, b: Key): number {
	const byRank = keyRank(a) - keyRank(b);
	if (byRank) return byRank;
	if (Array.isArray(a) && Array.isArray(b)) {
		for (let i = 0; i < Math.min(a.length, b.length); i++) {
			const c = compareKeys(a[i], b[i]);
			if (c) return c;
		}
		return a.length - b.length;
	}
	const x = a as string | number;
	const y = b as string | number;
	return x < y ? -1 : x > y ? 1 : 0;
}

class MemoryKeyRange {
	constructor(
		readonly lower: Key,
		readonly upper: Key,
	) {}
	static bound(lower: Key, upper: Key) {
		return new MemoryKeyRange(lower, upper);
	}
	static only(key: Key) {
		return new MemoryKeyRange(key, key);
	}
	includes(key: Key) {
		return compareKeys(key, this.lower) >= 0 && compareKeys(key, this.upper) <= 0;
	}
}

interface MemoryStore {
	/** "database/store", for failWrites. */
	name: string;
	keyPath: string | string[] | null;
	rows: Map<string, { key: Key; value: unknown }>;
	indexes: Map<string, string>;
}

/** Stores ("database/store") whose puts fail, as a full or refusing browser store does. */
export const failWrites = new Set<string>();

type Issue = <T>(run: () => T) => Record<string, unknown>;

function storeApi(store: MemoryStore, issue: Issue) {
	const keyOf = (value: Record<string, unknown>, key?: Key): Key =>
		!store.keyPath ? key : Array.isArray(store.keyPath) ? store.keyPath.map((p) => value[p]) : value[store.keyPath];
	const matches = (query: unknown, key: Key) =>
		query === undefined || query === null
			? true
			: query instanceof MemoryKeyRange
				? query.includes(key)
				: compareKeys(query, key) === 0;
	const sorted = () => [...store.rows.values()].sort((a, b) => compareKeys(a.key, b.key));
	return {
		get: (key: Key) => issue(() => store.rows.get(JSON.stringify(key))?.value),
		put: (value: Record<string, unknown>, key?: Key) =>
			issue(() => {
				if (failWrites.has(store.name)) throw new DOMException("The write was refused", "QuotaExceededError");
				const k = keyOf(value, key);
				store.rows.set(JSON.stringify(k), { key: k, value });
				return k;
			}),
		delete: (query: unknown) =>
			issue(() => {
				for (const [canon, row] of [...store.rows]) if (matches(query, row.key)) store.rows.delete(canon);
			}),
		getAll: (query?: unknown) => issue(() => sorted().filter((r) => matches(query, r.key)).map((r) => r.value)),
		getAllKeys: (query?: unknown) => issue(() => sorted().filter((r) => matches(query, r.key)).map((r) => r.key)),
		count: (query?: unknown) => issue(() => sorted().filter((r) => matches(query, r.key)).length),
		createIndex: (name: string, keyPath: string) => {
			store.indexes.set(name, keyPath);
			return {};
		},
		index: (name: string) => ({
			getAll: (query?: unknown) =>
				issue(() =>
					sorted()
						.map((r) => r.value as Record<string, unknown>)
						.filter((v) => query === undefined || v[store.indexes.get(name) ?? ""] === query),
				),
		}),
	};
}

interface MemoryDb {
	version: number;
	stores: Map<string, MemoryStore>;
	/** Until the newest transaction is over. */
	last: Promise<void>;
}

function transaction(db: MemoryDb) {
	const { stores, last: before } = db;
	let pending = 0;
	let over = false;
	let end = () => {};
	db.last = new Promise((resolve) => {
		end = resolve;
	});
	const tx: Record<string, unknown> = { oncomplete: null, onabort: null, onerror: null, error: null };
	const finish = (how: "oncomplete" | "onabort") => {
		over = true;
		(tx[how] as (() => void) | null)?.();
		end();
	};
	/** On a later tick, and in its turn. */
	const soon = (run: () => void) => void before.then(() => setTimeout(() => !over && run(), 0));
	const settle = () => soon(() => pending === 0 && finish("oncomplete"));
	const issue: Issue = (run) => {
		pending += 1;
		const req: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
		soon(() => {
			let failed: unknown = null;
			try {
				req.result = run();
			} catch (err) {
				failed = err;
			}
			req.error = failed;
			((failed ? req.onerror : req.onsuccess) as (() => void) | null)?.();
			pending -= 1;
			if (failed && !over) {
				tx.error = failed;
				finish("onabort");
			}
			settle();
		});
		return req;
	};
	tx.objectStore = (name: string) => {
		const store = stores.get(name);
		if (!store) throw new Error(`no object store ${name}`);
		return storeApi(store, issue);
	};
	tx.abort = () => {
		if (!over) finish("onabort");
	};
	settle();
	return tx;
}

export function installMemoryIndexedDb(): void {
	const g = globalThis as Record<string, unknown>;
	const dbs = new Map<string, MemoryDb>();
	g.IDBKeyRange = MemoryKeyRange;
	g.indexedDB = {
		open(name: string, version?: number) {
			const req: Record<string, unknown> = { result: undefined, error: null, transaction: null };
			setTimeout(() => {
				let db = dbs.get(name);
				const oldVersion = db?.version ?? 0;
				if (!db) {
					db = { version: 0, stores: new Map(), last: Promise.resolve() };
					dbs.set(name, db);
				}
				const opened = db;
				const { stores } = db;
				req.result = {
					name,
					objectStoreNames: { contains: (n: string) => stores.has(n) },
					createObjectStore: (n: string, opts?: { keyPath?: string | string[] }) => {
						const store: MemoryStore = { name: `${name}/${n}`, keyPath: opts?.keyPath ?? null, rows: new Map(), indexes: new Map() };
						stores.set(n, store);
						return storeApi(store, () => ({}));
					},
					transaction: () => transaction(opened),
					close() {},
				};
				const wanted = version ?? Math.max(1, oldVersion);
				if (wanted > oldVersion) {
					db.version = wanted;
					(req.onupgradeneeded as ((e: unknown) => void) | undefined)?.({ target: req, oldVersion, newVersion: wanted });
				}
				(req.onsuccess as (() => void) | undefined)?.();
			}, 0);
			return req;
		},
	};
}

/** The loaders and stores narrate every step; the assertions are what matter here. */
export async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const kept = { log: console.log, info: console.info, warn: console.warn, error: console.error };
	console.log = console.info = console.warn = console.error = () => {};
	try {
		return await run();
	} finally {
		Object.assign(console, kept);
	}
}
