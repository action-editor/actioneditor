/**
 * Livestream playlists that live only in this browser: IndexedDB
 * (`openreel-local-livestreams`) in place of /api/livestream-playlists. The
 * rules for a row and a change are in lib/livestream/local-playlist.ts; this
 * file reads and writes the rows, tells the other windows of this browser when
 * one changed (the player window is one of them), and turns an item's
 * on-this-computer src into something a media element can play.
 *
 * Nothing here talks to a server.
 */

import {
	isLocalLivestreamId,
	LOCAL_LIVESTREAM_PREFIX,
	LOCAL_LIVESTREAMS_CHANGED_EVENT,
	localMediaIdOf,
	localSourceIdOf,
} from "@/lib/editor/session";
import {
	groupLookupFromPipelines,
	type LocalGroupLookup,
	type LocalLivestreamRow,
	newLocalLivestreamRow,
	normalizeLocalLivestreamRow,
	patchLocalLivestream,
	tickLocalLivestream,
} from "@/lib/livestream/local-playlist";
import { nextLivestreamName } from "@/lib/livestream/settings";
import { listLocalPipelines } from "./local-pipelines";
import { localSourceUrl } from "./local-sources";
import { loadMediaBlob } from "./media-storage";

const DB_NAME = "openreel-local-livestreams";
const DB_VERSION = 1;
const STORE = "playlists";
/** Other windows of this browser hear a change here; this window hears the window event. */
const CHANNEL = "ec-local-livestreams";

export function newLocalLivestreamId(): string {
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `${LOCAL_LIVESTREAM_PREFIX}${rand}`;
}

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

let channel: BroadcastChannel | null | undefined;

function getChannel(): BroadcastChannel | null {
	if (channel !== undefined) return channel;
	try {
		channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
	} catch {
		channel = null;
	}
	return channel;
}

function announce(id: string): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent(LOCAL_LIVESTREAMS_CHANGED_EVENT, { detail: { id } }));
	try {
		getChannel()?.postMessage({ id });
	} catch {
		/* a closed channel: the next poll picks the change up */
	}
}

/** Hear every change to a local playlist, made in this window or another one. Returns the unsubscribe. */
export function subscribeLocalLivestreams(listener: (id: string | null) => void): () => void {
	if (typeof window === "undefined") return () => {};
	const onWindow = (e: Event) => listener(((e as CustomEvent).detail as { id?: string } | undefined)?.id ?? null);
	const onChannel = (e: MessageEvent) => listener((e.data as { id?: string } | null)?.id ?? null);
	window.addEventListener(LOCAL_LIVESTREAMS_CHANGED_EVENT, onWindow);
	const ch = getChannel();
	ch?.addEventListener("message", onChannel);
	return () => {
		window.removeEventListener(LOCAL_LIVESTREAMS_CHANGED_EVENT, onWindow);
		ch?.removeEventListener("message", onChannel);
	};
}

/** Oldest first, the order the rail shows them. */
export async function listLocalLivestreams(): Promise<LocalLivestreamRow[]> {
	const raw = (await run<unknown[]>("readonly", (s) => s.getAll())) ?? [];
	return raw
		.map(normalizeLocalLivestreamRow)
		.filter((r): r is LocalLivestreamRow => r !== null)
		.sort((a, b) => a.createdAt - b.createdAt);
}

export async function readLocalLivestream(id: string): Promise<LocalLivestreamRow | null> {
	if (!isLocalLivestreamId(id)) return null;
	return normalizeLocalLivestreamRow(await run<unknown>("readonly", (s) => s.get(id)));
}

async function writeRow(row: LocalLivestreamRow): Promise<boolean> {
	return (await run("readwrite", (s) => s.put(row))) !== null;
}

/** A new playlist named Livestream 1, 2, …, or null when this browser would not save it. */
export async function createLocalLivestream(): Promise<LocalLivestreamRow | null> {
	const existing = await listLocalLivestreams();
	const row = newLocalLivestreamRow(newLocalLivestreamId(), nextLivestreamName(existing.map((r) => r.name)));
	if (!(await writeRow(row))) return null;
	announce(row.id);
	return row;
}

export async function deleteLocalLivestream(id: string): Promise<void> {
	await run("readwrite", (s) => s.delete(id));
	announce(id);
}

/** The template groups on the pipelines saved in this browser, read now. */
export async function localGroupLookup(): Promise<LocalGroupLookup> {
	return groupLookupFromPipelines(await listLocalPipelines().catch(() => []));
}

/**
 * Read a row, change it and write it back in one transaction, so two changes
 * made at the same moment (the drawer in one window, the player moving on in
 * another) both land. `change` returns the new row, or throws to refuse.
 */
function updateRow(
	id: string,
	change: (row: LocalLivestreamRow) => LocalLivestreamRow,
): Promise<LocalLivestreamRow> {
	return openDb().then(
		(db) =>
			new Promise<LocalLivestreamRow>((resolve, reject) => {
				if (!db) {
					reject(new Error("This browser did not save the change."));
					return;
				}
				let next: LocalLivestreamRow | null = null;
				let refused: Error | null = null;
				try {
					const tx = db.transaction(STORE, "readwrite");
					const store = tx.objectStore(STORE);
					const get = store.get(id);
					get.onsuccess = () => {
						const row = normalizeLocalLivestreamRow(get.result);
						if (!row) {
							refused = new Error("This playlist is no longer in this browser.");
							return;
						}
						try {
							next = change(row);
							store.put(next);
						} catch (err) {
							refused = err instanceof Error ? err : new Error(String(err));
						}
					};
					tx.oncomplete = () => {
						if (refused) reject(refused);
						else if (next) resolve(next);
						else reject(new Error("This browser did not save the change."));
					};
					tx.onabort = () => reject(refused ?? new Error("This browser did not save the change."));
					tx.onerror = () => reject(refused ?? new Error("This browser did not save the change."));
				} catch {
					reject(new Error("This browser did not save the change."));
				}
			}),
	);
}

/**
 * Apply one change (the PATCH body the account drawer sends) and save it.
 * Throws an Error with a message for the person when the change is refused or
 * the playlist is gone.
 */
export async function patchLocalLivestreamRow(
	id: string,
	body: Record<string, unknown>,
	lookup?: LocalGroupLookup,
): Promise<LocalLivestreamRow> {
	if (!isLocalLivestreamId(id)) throw new Error("This playlist is no longer in this browser.");
	const groups = lookup ?? (await localGroupLookup());
	const next = await updateRow(id, (row) => patchLocalLivestream(row, body, groups));
	announce(id);
	return next;
}

/**
 * The player's restart clock: run it and save the row when something was due.
 * Quiet unless the player was restarted, which the drawer shows.
 */
export async function tickLocalLivestreamRow(id: string): Promise<LocalLivestreamRow | null> {
	const row = await readLocalLivestream(id);
	if (!row) return null;
	if (tickLocalLivestream(row) === row) return row;
	try {
		const next = await updateRow(id, (held) => tickLocalLivestream(held));
		if (next.settings.sessionEpoch !== row.settings.sessionEpoch) announce(id);
		return next;
	} catch {
		return row;
	}
}

const blobUrls = new Map<string, string>();

/**
 * A src a media element can play, for an item's stored src: a `blob:` URL for
 * a file on this computer or a local template's blob (made once per page and
 * reused), the src itself for anything else. Null when the file is gone, or
 * the browser no longer lets this page read it.
 */
export async function resolveLocalPlayableUrl(src: string | null | undefined): Promise<string | null> {
	if (!src) return null;
	const sourceId = localSourceIdOf(src);
	if (sourceId) return localSourceUrl(sourceId).catch(() => null);
	const mediaId = localMediaIdOf(src);
	if (!mediaId) return src;
	const have = blobUrls.get(mediaId);
	if (have) return have;
	const blob = await loadMediaBlob(mediaId).catch(() => null);
	if (!blob) return null;
	const url = URL.createObjectURL(blob);
	blobUrls.set(mediaId, url);
	return url;
}
