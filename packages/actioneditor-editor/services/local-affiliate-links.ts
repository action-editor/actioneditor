/**
 * Affiliate links a guest keeps in this browser: IndexedDB
 * (`openreel-local-affiliate-links`) in place of /api/affiliate-links. The
 * checks and the row shape are in lib/affiliate-links/local-links.ts. The
 * Monetization dialog's Affiliate tab writes them, a pipeline's Call to action
 * offers them, and after sign-up the Affiliate tab offers to copy them to the
 * account.
 *
 * Nothing here talks to a server.
 */

import {
	type AffiliateLinkInput,
	isLocalAffiliateId,
	LOCAL_AFFILIATE_LINKS_CHANGED_EVENT,
	type LocalAffiliateLinkRow,
	localAffiliateRow,
} from "@/lib/affiliate-links/local-links";

const DB_NAME = "openreel-local-affiliate-links";
const DB_VERSION = 1;
const STORE = "links";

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
			if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
		request.onblocked = () => resolve(null);
	});
	return dbPromise;
}

function run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
	return openDb().then(
		(db) =>
			new Promise<T | null>((resolve) => {
				if (!db) {
					resolve(null);
					return;
				}
				try {
					const tx = db.transaction(STORE, mode);
					const req = op(tx.objectStore(STORE));
					req.onsuccess = () => resolve(req.result as T);
					req.onerror = () => resolve(null);
				} catch {
					resolve(null);
				}
			}),
	);
}

function announce(): void {
	if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCAL_AFFILIATE_LINKS_CHANGED_EVENT));
}

/** Oldest first, the order the account's list shows them. */
export async function listLocalAffiliateLinks(): Promise<LocalAffiliateLinkRow[]> {
	const rows = (await run<LocalAffiliateLinkRow[]>("readonly", (s) => s.getAll())) ?? [];
	return rows.sort((a, b) => a.createdAt - b.createdAt);
}

async function readLocalAffiliateLink(id: string): Promise<LocalAffiliateLinkRow | null> {
	if (!isLocalAffiliateId(id)) return null;
	return (await run<LocalAffiliateLinkRow | undefined>("readonly", (s) => s.get(id))) ?? null;
}

/** Add a link (`id` null) or change one. The checks and messages are the routes'. */
export async function saveLocalAffiliateLink(
	id: string | null,
	input: AffiliateLinkInput,
): Promise<{ ok: true; link: LocalAffiliateLinkRow } | { ok: false; error: string }> {
	const previous = id ? await readLocalAffiliateLink(id) : null;
	if (id && !previous) return { ok: false, error: "Not found" };
	const made = localAffiliateRow(input, previous);
	if (!made.ok) return made;
	const key = await run<IDBValidKey>("readwrite", (s) => s.put(made.row));
	if (key === null) return { ok: false, error: "This browser could not save it. Check that site storage is allowed." };
	announce();
	return { ok: true, link: made.row };
}

export async function deleteLocalAffiliateLink(id: string): Promise<void> {
	await run("readwrite", (s) => s.delete(id));
	announce();
}

/** Note that a link was copied to the account (`accountId` is the account's link id). The copy here stays. */
export async function markLocalAffiliateLinkSaved(id: string, accountId: string): Promise<void> {
	const row = await readLocalAffiliateLink(id);
	if (!row) return;
	await run("readwrite", (s) => s.put({ ...row, savedToAccountId: accountId }));
	announce();
}
