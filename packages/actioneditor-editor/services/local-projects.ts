/**
 * Templates that live only in this browser. A guest on actioneditor.com saves
 * here; a signed-in account sees the same rows under "On this device" so a
 * project made before signing up is never lost.
 *
 * The ShotStack edit goes into IndexedDB (`openreel-local-projects`). The media
 * it references is already in `openreel-db` (`importMedia` writes every blob
 * there, keyed by the project id), so a saved edit names those blobs with
 * `local://<mediaId>` srcs and the host puts the blobs back on open. A small
 * index in localStorage keeps the list fast and survives an IndexedDB that
 * refuses to open. Nothing here talks to a server.
 */

import type { MediaMetadata } from "@actioneditor/core";
import {
	GUEST_PROJECTS_KEY,
	isLocalTemplateId,
	LOCAL_TEMPLATE_PREFIX,
	localMediaIdOf,
	localMediaUrl,
} from "@/lib/editor/session";
import { loadMediaBlob, loadMediaRecord, saveMediaBlob } from "./media-storage";

const DB_NAME = "openreel-local-projects";
const DB_VERSION = 1;
const STORE = "templates";

export interface LocalTemplateRow {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	createdAt: number;
	updatedAt: number;
	/** Set once the row was copied into an account; the local copy stays. */
	savedToAccountId?: string | null;
	/**
	 * A guest's library media that no clip used when the project was saved,
	 * which the edit does not name (services/guest-library-keep.ts). Kept
	 * beside the edit, not in it, so a hand-off to an account uploads what the
	 * clips use and nothing more.
	 */
	library?: LocalLibraryEntry[];
	/**
	 * The name and kind of each media item the edit names by `local://` src.
	 * The edit names a file only by its src, so without this an open named
	 * every such item by its blob id (services/local-media-names.ts).
	 */
	media?: LocalLibraryEntry[];
}

/** One media item a saved project holds by blob: the blob in `openreel-db` it is kept under, and what it is called. */
export interface LocalLibraryEntry {
	blobId: string;
	name: string;
	/** "model": a 3D model file (glb, gltf, vrm), which a 3D object draws. */
	type: "video" | "audio" | "image" | "model";
}

export interface LocalTemplateSummary {
	id: string;
	name: string;
	updatedAt: number;
	savedToAccountId?: string | null;
}

export function newLocalTemplateId(): string {
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `${LOCAL_TEMPLATE_PREFIX}${rand}`;
}

let dbPromise: Promise<IDBDatabase> | null = null;

/** Rejects when the database cannot be opened, and the next call tries again. */
function openDb(): Promise<IDBDatabase> {
	dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(STORE)) {
				const store = db.createObjectStore(STORE, { keyPath: "id" });
				store.createIndex("updatedAt", "updatedAt", { unique: false });
			}
		};
		request.onsuccess = () => {
			const db = request.result;
			// Closed by the browser, or for a newer version of the site in another tab: opened again when needed.
			const closed = () => {
				db.close();
				dbPromise = null;
			};
			db.onclose = closed;
			db.onversionchange = closed;
			resolve(db);
		};
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error("another tab holds the projects"));
	}).catch((err) => {
		dbPromise = null;
		throw err;
	});
	return dbPromise;
}

/**
 * One transaction on the projects, to its end: only then is a write kept (a
 * full disk is told there). Null where there is no such store at all (a
 * server, a test).
 */
async function transact<T>(
	mode: IDBTransactionMode,
	op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
	if (typeof indexedDB === "undefined") return null;
	const db = await openDb();
	return new Promise<T>((resolve, reject) => {
		const tx = db.transaction(STORE, mode);
		const request = op(tx.objectStore(STORE));
		tx.oncomplete = () => resolve(request.result);
		tx.onabort = () => reject(tx.error ?? request.error);
	});
}

/** What is there. Null when it cannot be read. */
function read<T>(op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
	return transact("readonly", op).catch(() => null);
}

/**
 * Put what `next` makes of a row in its place, in one transaction: nobody
 * else's write comes in between. Null leaves it as it is. Throws when it could
 * not be kept: until 2027-01 that was passed over, and a project said to be
 * saved was not.
 */
async function change(
	id: string,
	next: (row: LocalTemplateRow | undefined) => LocalTemplateRow | null,
): Promise<LocalTemplateRow | null> {
	if (typeof indexedDB === "undefined") return next(undefined);
	let row: LocalTemplateRow | null = null;
	try {
		await transact<LocalTemplateRow | undefined>("readwrite", (store) => {
			const found = store.get(id);
			found.onsuccess = () => {
				row = next(found.result);
				if (row) store.put(row);
			};
			return found;
		});
	} catch (err) {
		const why = err instanceof Error && err.message ? err.message : String(err);
		throw new Error(`This browser could not keep the project: ${why}`);
	}
	return row;
}

/** The index names the row as it is now. */
function indexRow(row: LocalTemplateRow): void {
	upsertIndex({ id: row.id, name: row.name, updatedAt: row.updatedAt, savedToAccountId: row.savedToAccountId });
}

// ── The localStorage index ──────────────────────────────────────────────

function readIndex(): LocalTemplateSummary[] {
	if (typeof window === "undefined") return [];
	try {
		const raw = window.localStorage.getItem(GUEST_PROJECTS_KEY);
		const list = raw ? (JSON.parse(raw) as unknown) : [];
		if (!Array.isArray(list)) return [];
		return list.filter(
			(r): r is LocalTemplateSummary =>
				!!r && typeof r === "object" && isLocalTemplateId((r as LocalTemplateSummary).id),
		);
	} catch {
		return [];
	}
}

function writeIndex(list: LocalTemplateSummary[]): void {
	try {
		window.localStorage.setItem(GUEST_PROJECTS_KEY, JSON.stringify(list));
	} catch {
		/* private mode or full: the IndexedDB rows are still the truth */
	}
}

function upsertIndex(summary: LocalTemplateSummary): void {
	const rest = readIndex().filter((r) => r.id !== summary.id);
	writeIndex([summary, ...rest].sort((a, b) => b.updatedAt - a.updatedAt));
}

// ── Public API ──────────────────────────────────────────────────────────

/** Newest first. Reads the index, then reconciles with IndexedDB when it opens. */
export async function listLocalTemplates(): Promise<LocalTemplateSummary[]> {
	const fromIndex = readIndex();
	const rows = await read<LocalTemplateRow[]>((s) => s.getAll());
	if (!rows) return fromIndex;
	const merged = new Map<string, LocalTemplateSummary>();
	for (const r of rows) {
		merged.set(r.id, {
			id: r.id,
			name: r.name,
			updatedAt: r.updatedAt,
			savedToAccountId: r.savedToAccountId ?? null,
		});
	}
	for (const r of fromIndex) if (!merged.has(r.id)) merged.set(r.id, r);
	const list = [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt);
	writeIndex(list);
	return list;
}

export async function readLocalTemplate(id: string): Promise<LocalTemplateRow | null> {
	if (!isLocalTemplateId(id)) return null;
	return (await read<LocalTemplateRow | undefined>((s) => s.get(id))) ?? null;
}

/**
 * The template a person last saved themselves. Templates made in the
 * background (clips built from a pipeline) are newer, but are not the one
 * they were working on.
 */
const LAST_OWN_SAVE_KEY = "openreel-local-last-own-template";

/** The local template a guest's next visit opens: the one they last saved, else the newest. */
export async function latestLocalTemplate(): Promise<LocalTemplateRow | null> {
	try {
		const own = typeof localStorage !== "undefined" ? localStorage.getItem(LAST_OWN_SAVE_KEY) : null;
		const row = own ? await readLocalTemplate(own) : null;
		if (row) return row;
	} catch {
		/* private mode */
	}
	const [first] = await listLocalTemplates();
	return first ? readLocalTemplate(first.id) : null;
}

/** Throws when this browser could not keep it. */
export async function writeLocalTemplate(opts: {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	savedToAccountId?: string | null;
	/** The library items no clip uses; left out, the row keeps the list it has. */
	library?: LocalLibraryEntry[];
	/** The names of the media the edit holds by blob (localMediaEntries); left out, the row keeps the list it has. */
	media?: LocalLibraryEntry[];
	/** Made in the background (a clip built from a pipeline): not the one the next visit opens. */
	background?: boolean;
}): Promise<LocalTemplateRow> {
	const row = (await change(opts.id, (existing) => {
		const now = Date.now();
		const library = opts.library ?? existing?.library;
		const media = opts.media ?? existing?.media;
		return {
			id: opts.id,
			name: opts.name || existing?.name || "Untitled template",
			edit: opts.edit,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
			savedToAccountId: opts.savedToAccountId ?? existing?.savedToAccountId ?? null,
			...(library ? { library } : {}),
			...(media ? { media } : {}),
		};
	})) as LocalTemplateRow;
	indexRow(row);
	if (!opts.background) {
		try {
			localStorage.setItem(LAST_OWN_SAVE_KEY, row.id);
		} catch {
			/* private mode */
		}
	}
	void requestPersistentStorage();
	return row;
}

/** Another name for the project as it is saved at this moment. Its work is as old as it was. */
export async function renameLocalTemplate(id: string, name: string): Promise<void> {
	const row = await change(id, (found) => (found ? { ...found, name } : null));
	if (row) indexRow(row);
}

export async function deleteLocalTemplate(id: string): Promise<void> {
	await transact("readwrite", (s) => s.delete(id));
	writeIndex(readIndex().filter((r) => r.id !== id));
	// What was changed in it and not saved goes with it: a guest's next visit
	// would open the project again to offer that.
	await (await import("./unsaved-copy")).forgetUnsavedCopies(id);
}

/** Copy a local template to a new local id (the media blobs are shared by reference). */
export async function cloneLocalTemplate(id: string, name?: string): Promise<LocalTemplateRow | null> {
	const row = await readLocalTemplate(id);
	if (!row) return null;
	return writeLocalTemplate({
		id: newLocalTemplateId(),
		name: name || `${row.name} (copy)`,
		edit: row.edit,
		library: row.library,
		media: row.media,
	});
}

// A model too: a 3D object's file, held by `local://` src on the object (lib/editor/engine-clips-reopen.ts).
const MEDIA_KINDS = new Set(["video", "audio", "image", "model"]);

/**
 * What a save lists beside the edit (`media` on its row): each media item
 * held by a `local://` src, once per blob, with its name and kind. An item
 * still named by its blob id (an open before this list, with nothing better
 * to go on) is left out: that is no name to keep.
 */
export function localMediaEntries(
	items: ReadonlyArray<{ name?: string | null; type?: string | null; originalUrl?: string | null }>,
): LocalLibraryEntry[] {
	const seen = new Set<string>();
	const out: LocalLibraryEntry[] = [];
	for (const item of items) {
		const blobId = localMediaIdOf(item.originalUrl ?? null);
		const name = typeof item.name === "string" ? item.name.trim() : "";
		if (!blobId || seen.has(blobId) || !name || name === blobId) continue;
		if (!MEDIA_KINDS.has(item.type ?? "")) continue;
		seen.add(blobId);
		out.push({ blobId, name, type: item.type as LocalLibraryEntry["type"] });
	}
	return out;
}

/** Every blob a `local://` src names in an edit, at any depth (a merge field's JSON included). */
export function blobIdsNamedIn(edit: unknown): string[] {
	return blobIdsInText(JSON.stringify(edit ?? null));
}

/** The same in an edit's JSON. */
export function blobIdsInText(text: string): string[] {
	const scheme = localMediaUrl("").replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	return [...text.matchAll(new RegExp(`${scheme}([A-Za-z0-9_-]+)`, "g"))].map((m) => m[1]);
}

/**
 * The blobs the clips of the projects saved on this device name, the open
 * one's last save included (a reload opens that). Null when the projects
 * cannot be read, which a caller about to free blobs takes as "any of them".
 */
export async function localTemplateBlobIds(): Promise<Set<string> | null> {
	const rows = await read<LocalTemplateRow[]>((s) => s.getAll());
	if (!rows) return null;
	return new Set(rows.flatMap((row) => blobIdsNamedIn(row.edit)));
}

/** Whether an edit names this blob by a `local://` src, at any depth (a merge field's JSON included). */
export function editNamesBlob(edit: unknown, blobId: string): boolean {
	return Boolean(blobId) && blobIdsNamedIn(edit).includes(blobId);
}

/**
 * Whether a project saved on this device has a clip on this blob. Null when
 * the projects cannot be read, which a caller about to free the blob takes as yes.
 */
export async function localTemplatesNameBlob(blobId: string): Promise<boolean | null> {
	const rows = await read<LocalTemplateRow[]>((s) => s.getAll());
	if (!rows) return null;
	return rows.some((row) => editNamesBlob(row.edit, blobId));
}

let persistAsked = false;

/** Ask the browser to keep IndexedDB through storage pressure. Asked once. */
async function requestPersistentStorage(): Promise<void> {
	if (persistAsked) return;
	persistAsked = true;
	try {
		if (typeof navigator === "undefined" || !navigator.storage?.persist) return;
		if (await navigator.storage.persisted()) return;
		await navigator.storage.persist();
	} catch {
		/* not granted: the data still lives until the browser evicts it */
	}
}

// ── Media that only exists in this browser ──────────────────────────────

interface MediaItemLike {
	id: string;
	blob?: Blob | null;
	originalUrl?: string;
	metadata: MediaMetadata;
}

/** A file this tab holds by its bytes alone: no address that outlives the page. */
export function heldOnlyByBlob(item: { blob?: Blob | null; originalUrl?: string | null }): boolean {
	const url = item.originalUrl ?? "";
	return !!item.blob && (!url || url.startsWith("blob:") || url.startsWith("data:"));
}

/**
 * Give every blob-only media item a `local://` src so the saved edit can find
 * its blob again, and make sure that blob is in `openreel-db` under this
 * project. Returns the items to write back into the project store.
 */
export async function assignLocalMediaUrls<T extends MediaItemLike>(
	projectId: string,
	items: readonly T[],
): Promise<{ items: T[]; changed: boolean }> {
	let changed = false;
	const out: T[] = [];
	for (const item of items) {
		if (!heldOnlyByBlob(item) || !item.blob) {
			out.push(item);
			continue;
		}
		try {
			if (!(await loadMediaBlob(item.id))) {
				await saveMediaBlob(projectId, item.id, item.blob, item.metadata);
			}
		} catch (err) {
			console.warn("[local-projects] could not keep media blob", item.id, err);
		}
		out.push({ ...item, originalUrl: localMediaUrl(item.id) });
		changed = true;
	}
	return { items: out, changed };
}

/**
 * Put the blobs back on media items whose src is `local://<id>`. Items whose
 * blob is gone stay as they are; the editor shows them as placeholders.
 *
 * The file's own facts come back with it. A saved edit names the file and
 * where it sits on the timeline, not how long the file is, so an item rebuilt
 * from one has a length and size of 0 and no codec (the library tile shows no
 * length). The record saved beside the blob has what the import measured.
 */
export async function attachLocalMediaBlobs<T extends MediaItemLike & { isPlaceholder?: boolean }>(
	items: readonly T[],
): Promise<T[]> {
	return Promise.all(
		items.map(async (item) => {
			const id = localMediaIdOf(item.originalUrl);
			if (!id || item.blob) return item;
			const record = await loadMediaRecord(id).catch(() => null);
			if (!record?.blob) return item;
			return {
				...item,
				blob: record.blob,
				isPlaceholder: false,
				metadata: restoredMetadata(item.metadata, record.metadata),
			};
		}),
	);
}

/** What the edit says about a file, with the gaps (a length or size of 0, no codec) filled from its saved record. */
export function restoredMetadata(fromEdit: MediaMetadata, saved: MediaMetadata | null | undefined): MediaMetadata {
	if (!saved) return fromEdit;
	const out = { ...fromEdit } as Record<string, unknown>;
	for (const [key, value] of Object.entries(saved)) {
		const have = out[key];
		const missing = have === undefined || have === null || have === 0 || have === "";
		if (missing && value !== undefined && value !== null) out[key] = value;
	}
	return out as unknown as MediaMetadata;
}

/** The blob ids a project's `local://` srcs name, so a sweep never frees them. */
export function localMediaIdsIn(items: readonly { originalUrl?: string }[]): string[] {
	const out: string[] = [];
	for (const item of items) {
		const id = localMediaIdOf(item.originalUrl);
		if (id) out.push(id);
	}
	return out;
}
