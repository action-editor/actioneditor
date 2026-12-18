/**
 * Cloned voices kept in this browser. An account's clones are rows on the
 * server with hosted sample audio; a guest's are rows in IndexedDB
 * (`openreel-local-voices`) with the audio blobs beside them. Chatterbox, which
 * does the cloning, runs in the tab either way and only needs a URL it can
 * fetch, so every blob gets a `blob:` URL for the life of the page.
 *
 * Browser-safe; nothing here talks to a server.
 */

import type { ClonedVoice } from "../stores/cloned-voices-store";

const DB_NAME = "openreel-local-voices";
const DB_VERSION = 1;
const STORE = "voices";

export interface LocalVoiceRow {
	/** The row id, also the `ClonedVoice.id` and `.uuid`. */
	uuid: string;
	name: string;
	language: string;
	gender: string | null;
	exaggeration: number;
	referenceBlob: Blob;
	sampleBlobs: Blob[];
	previewBlob: Blob | null;
	createdAt: number;
	updatedAt: number;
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
			if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "uuid" });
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

function newId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * `blob:` URLs handed out this page, and the blobs behind them, so a URL the
 * UI passes back (a sample it added, a reference it rebuilt) resolves to bytes.
 */
const urlToBlob = new Map<string, Blob>();
const blobToUrl = new WeakMap<Blob, string>();

/** A `blob:` URL for the blob, made once per page. */
export function localVoiceBlobUrl(blob: Blob): string {
	const have = blobToUrl.get(blob);
	if (have) return have;
	const url = URL.createObjectURL(blob);
	blobToUrl.set(blob, url);
	urlToBlob.set(url, blob);
	return url;
}

/** Keep a blob a clone was made from; the URL stands in for it until it is saved. */
export function keepLocalVoiceBlob(blob: Blob): string {
	return localVoiceBlobUrl(blob);
}

/** The blob behind a URL this page handed out, else the bytes at the URL. */
export async function localVoiceBlobFor(url: string): Promise<Blob> {
	const kept = urlToBlob.get(url);
	if (kept) return kept;
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Could not read ${url}`);
	return res.blob();
}

function toClonedVoice(row: LocalVoiceRow): ClonedVoice {
	return {
		id: row.uuid,
		uuid: row.uuid,
		name: row.name,
		language: row.language,
		gender: row.gender,
		referenceAudioUrl: localVoiceBlobUrl(row.referenceBlob),
		sampleUrls: row.sampleBlobs.map(localVoiceBlobUrl),
		previewUrl: row.previewBlob ? localVoiceBlobUrl(row.previewBlob) : null,
		exaggeration: row.exaggeration,
		shared: false,
		role: "owner",
		engine: "chatterbox",
	};
}

/** Newest first. */
export async function listLocalVoices(): Promise<ClonedVoice[]> {
	const rows = (await run<LocalVoiceRow[]>("readonly", (s) => s.getAll())) ?? [];
	return rows.sort((a, b) => b.createdAt - a.createdAt).map(toClonedVoice);
}

export async function readLocalVoice(uuid: string): Promise<ClonedVoice | null> {
	const row = await run<LocalVoiceRow | undefined>("readonly", (s) => s.get(uuid));
	return row ? toClonedVoice(row) : null;
}

/** Save a clone made in this tab. The URLs are the ones `keepLocalVoiceBlob` handed out. */
export async function createLocalVoice(input: {
	name: string;
	referenceAudioUrl: string;
	sampleUrls: string[];
	previewUrl?: string | null;
	exaggeration?: number;
	language?: string;
	gender?: string | null;
}): Promise<ClonedVoice> {
	const now = Date.now();
	const row: LocalVoiceRow = {
		uuid: newId(),
		name: input.name.trim() || "My voice",
		language: input.language ?? "en",
		gender: input.gender ?? null,
		exaggeration: typeof input.exaggeration === "number" ? input.exaggeration : 0.5,
		referenceBlob: await localVoiceBlobFor(input.referenceAudioUrl),
		sampleBlobs: await Promise.all(input.sampleUrls.map(localVoiceBlobFor)),
		previewBlob: input.previewUrl ? await localVoiceBlobFor(input.previewUrl) : null,
		createdAt: now,
		updatedAt: now,
	};
	await run("readwrite", (s) => s.put(row));
	return toClonedVoice(row);
}

/** Change a clone: new samples or reference (as URLs), a preview, the name, the exaggeration. */
export async function patchLocalVoice(
	uuid: string,
	patch: {
		name?: string;
		exaggeration?: number;
		referenceAudioUrl?: string;
		sampleUrls?: string[];
		previewUrl?: string | null;
		language?: string;
		gender?: string | null;
	},
): Promise<ClonedVoice | null> {
	const row = await run<LocalVoiceRow | undefined>("readonly", (s) => s.get(uuid));
	if (!row) return null;
	const next: LocalVoiceRow = {
		...row,
		name: typeof patch.name === "string" && patch.name.trim() ? patch.name.trim() : row.name,
		exaggeration: typeof patch.exaggeration === "number" ? patch.exaggeration : row.exaggeration,
		language: patch.language ?? row.language,
		gender: patch.gender === undefined ? row.gender : patch.gender,
		referenceBlob: patch.referenceAudioUrl ? await localVoiceBlobFor(patch.referenceAudioUrl) : row.referenceBlob,
		sampleBlobs: patch.sampleUrls ? await Promise.all(patch.sampleUrls.map(localVoiceBlobFor)) : row.sampleBlobs,
		previewBlob:
			patch.previewUrl === undefined
				? row.previewBlob
				: patch.previewUrl
					? await localVoiceBlobFor(patch.previewUrl)
					: null,
		updatedAt: Date.now(),
	};
	await run("readwrite", (s) => s.put(next));
	return toClonedVoice(next);
}

export async function deleteLocalVoice(uuid: string): Promise<void> {
	await run("readwrite", (s) => s.delete(uuid));
}
