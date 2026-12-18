/**
 * A guest's saved graphic kinds live in this browser: IndexedDB under the
 * key "ec.guest.graphics", with localStorage as the fallback when IndexedDB
 * is unavailable (private windows, blocked site data). Both reads fail soft
 * to an empty list.
 */

import type { UserGraphicKind } from "./panel-model";

export const GUEST_GRAPHICS_KEY = "ec.guest.graphics";
const DB_NAME = "ec-guest";
const STORE = "kv";

function openDb(): Promise<IDBDatabase | null> {
	return new Promise((resolve) => {
		try {
			if (typeof indexedDB === "undefined") return resolve(null);
			const req = indexedDB.open(DB_NAME, 1);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => resolve(null);
			req.onblocked = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
}

function idbGet(key: string): Promise<unknown> {
	return openDb().then(
		(db) =>
			new Promise((resolve) => {
				if (!db) return resolve(undefined);
				try {
					const tx = db.transaction(STORE, "readonly");
					const req = tx.objectStore(STORE).get(key);
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => resolve(undefined);
				} catch {
					resolve(undefined);
				}
			}),
	);
}

function idbSet(key: string, value: unknown): Promise<boolean> {
	return openDb().then(
		(db) =>
			new Promise((resolve) => {
				if (!db) return resolve(false);
				try {
					const tx = db.transaction(STORE, "readwrite");
					tx.objectStore(STORE).put(value, key);
					tx.oncomplete = () => resolve(true);
					tx.onerror = () => resolve(false);
					tx.onabort = () => resolve(false);
				} catch {
					resolve(false);
				}
			}),
	);
}

function localGet(key: string): unknown {
	try {
		const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(key);
		return raw ? JSON.parse(raw) : undefined;
	} catch {
		return undefined;
	}
}

function localSet(key: string, value: unknown): boolean {
	try {
		if (typeof localStorage === "undefined") return false;
		localStorage.setItem(key, JSON.stringify(value));
		return true;
	} catch {
		return false;
	}
}

/** Validate what came out of storage: only well-formed kinds survive. */
export function coerceGuestKinds(raw: unknown): UserGraphicKind[] {
	if (!Array.isArray(raw)) return [];
	const out: UserGraphicKind[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const k = item as Record<string, unknown>;
		if (typeof k.slug !== "string" || !k.slug) continue;
		out.push({
			slug: k.slug,
			name: typeof k.name === "string" && k.name ? k.name : k.slug,
			description: typeof k.description === "string" ? k.description : undefined,
			slots: Array.isArray(k.slots) ? (k.slots as UserGraphicKind["slots"]) : undefined,
			mine: true,
		});
	}
	return out;
}

/** The kinds this browser saved; IndexedDB first, localStorage when that is empty or unavailable. */
export async function loadGuestGraphicKinds(): Promise<UserGraphicKind[]> {
	const fromDb = coerceGuestKinds(await idbGet(GUEST_GRAPHICS_KEY));
	if (fromDb.length > 0) return fromDb;
	return coerceGuestKinds(localGet(GUEST_GRAPHICS_KEY));
}

/** Replace the browser's saved kinds (both stores, so either read finds them). */
export async function saveGuestGraphicKinds(kinds: UserGraphicKind[]): Promise<boolean> {
	const plain = kinds.map((k) => ({ ...k, mine: true }));
	const inDb = await idbSet(GUEST_GRAPHICS_KEY, plain);
	const inLocal = localSet(GUEST_GRAPHICS_KEY, plain);
	return inDb || inLocal;
}

/** Add one kind (replacing a same-slug entry). */
export async function addGuestGraphicKind(kind: UserGraphicKind): Promise<boolean> {
	const current = await loadGuestGraphicKinds();
	const next = [...current.filter((k) => k.slug !== kind.slug), { ...kind, mine: true }];
	return saveGuestGraphicKinds(next);
}
