/**
 * Research (Following and Saved) kept in this browser: IndexedDB
 * (`openreel-local-research`) in place of /api/following and
 * /api/inspiration/libraries, for someone with no account (and for an editor
 * with no account routes). The rules and the row shapes are in
 * lib/inspiration/local-research.ts. After sign-up the Research panel offers to
 * copy them to the account.
 *
 * Nothing here talks to a server.
 */

import {
	LOCAL_RESEARCH_CHANGED_EVENT,
	type LocalFollowingRow,
	type LocalListRow,
	type Made,
} from "@/lib/inspiration/local-research";

const DB_NAME = "openreel-local-research";
const DB_VERSION = 1;
const FOLLOWING = "following";
const LISTS = "lists";
type StoreName = typeof FOLLOWING | typeof LISTS;

const SAVE_FAILED = "This browser could not save it. Check that site storage is allowed.";

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve) => {
		if (typeof indexedDB === "undefined") {
			resolve(null);
			return;
		}
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.open(DB_NAME, DB_VERSION);
		} catch {
			resolve(null);
			return;
		}
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(FOLLOWING)) db.createObjectStore(FOLLOWING, { keyPath: "id" });
			if (!db.objectStoreNames.contains(LISTS)) db.createObjectStore(LISTS, { keyPath: "id" });
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
		request.onblocked = () => resolve(null);
	});
	return dbPromise;
}

function run<T>(
	store: StoreName,
	mode: IDBTransactionMode,
	op: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
	return openDb().then(
		(db) =>
			new Promise<T | null>((resolve) => {
				if (!db) {
					resolve(null);
					return;
				}
				try {
					const tx = db.transaction(store, mode);
					const req = op(tx.objectStore(store));
					req.onsuccess = () => resolve(req.result as T);
					req.onerror = () => resolve(null);
				} catch {
					resolve(null);
				}
			}),
	);
}

function announce(): void {
	if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCAL_RESEARCH_CHANGED_EVENT));
}

async function put<T extends { id: string }>(store: StoreName, row: T): Promise<Made<T>> {
	const key = await run<IDBValidKey>(store, "readwrite", (s) => s.put(row));
	if (key === null) return { ok: false, error: SAVE_FAILED };
	announce();
	return { ok: true, row };
}

/** Newest first, the order the account's Following shows them. */
export async function listLocalFollowing(): Promise<LocalFollowingRow[]> {
	const rows = (await run<LocalFollowingRow[]>(FOLLOWING, "readonly", (s) => s.getAll())) ?? [];
	return rows.sort((a, b) => b.createdAt - a.createdAt);
}

export async function readLocalFollowing(id: string): Promise<LocalFollowingRow | null> {
	return (await run<LocalFollowingRow | undefined>(FOLLOWING, "readonly", (s) => s.get(id))) ?? null;
}

export function saveLocalFollowing(row: LocalFollowingRow): Promise<Made<LocalFollowingRow>> {
	return put(FOLLOWING, row);
}

export async function deleteLocalFollowing(id: string): Promise<void> {
	await run(FOLLOWING, "readwrite", (s) => s.delete(id));
	announce();
}

/** Most recently changed first, the order the account's lists come in. */
export async function listLocalLists(): Promise<LocalListRow[]> {
	const rows = (await run<LocalListRow[]>(LISTS, "readonly", (s) => s.getAll())) ?? [];
	return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function readLocalList(id: string): Promise<LocalListRow | null> {
	return (await run<LocalListRow | undefined>(LISTS, "readonly", (s) => s.get(id))) ?? null;
}

export function saveLocalList(row: LocalListRow): Promise<Made<LocalListRow>> {
	return put(LISTS, row);
}

/** Note that a person was copied to the account. The copy here stays. */
export async function markLocalFollowingSaved(id: string, accountId: string): Promise<void> {
	const row = await readLocalFollowing(id);
	if (row) await put(FOLLOWING, { ...row, savedToAccountId: accountId });
}

/** Note that a list was copied to the account. The copy here stays. */
export async function markLocalListSaved(id: string, accountId: string): Promise<void> {
	const row = await readLocalList(id);
	if (row) await put(LISTS, { ...row, savedToAccountId: accountId });
}
