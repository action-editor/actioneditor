/**
 * "This computer" in Sources: files a person adds from their own disk, kept in
 * this browser and never uploaded. A picked file keeps its File System Access
 * handle, so the bytes are read on demand and survive a reload; a dropped file
 * (no handle) is copied into IndexedDB after a headroom check. A folder added
 * with `showDirectoryPicker` is walked once and every media file in it gets a
 * handle; the folder handle is kept so the walk can be repeated.
 *
 * Browser-safe; nothing here talks to a server. Guests and accounts share it.
 *
 * A file's vision vectors (faces, appearance, the CLIP looks) are not on its
 * record: they are packed in the `vectors` store (services/local-vectors.ts)
 * and read on demand with `fileVectors` or `localVisionWithVectors`, so
 * listing the files never reads them. Version 1 kept them on the records;
 * opening a version 1 database marks every file, and the marked files move
 * one at a time after the open (`moveVectors`). A file not moved yet reads
 * as before, with its vectors on its rows.
 *
 * A guest's library media that no clip uses is kept here too
 * (services/guest-library-keep.ts): such a file holds no bytes of its own but
 * names the editor's blob in `openreel-db` (`mediaBlobId`), so keeping it
 * copies nothing, and removing it frees that blob once nothing else uses it.
 * A file put on the timeline of a project saved on this device
 * (services/local-source-timeline.ts) becomes such a file too: its stored
 * bytes move into `openreel-db`, a file on disk is copied there once, and the
 * record names that blob from then on.
 */

import { checkHeadroom, readDiskHeadroom } from "@actioneditor/core";
import type { SavedCards } from "@/lib/cards/tab-run";
import { desktopBridge } from "@/lib/desktop/bridge";
import type { MomentRow, MomentsStatus } from "@/lib/source/vision/moments";
import { loadMediaBlob } from "./media-storage";
import {
	blockOf,
	LOCAL_VECTOR_KINDS,
	type LocalVectorBlock,
	type LocalVectorKind,
	type LocalVectorRefs,
	loadVisionVectors,
	type StoreVisionOptions,
	storeVision,
	VectorCache,
} from "./local-vectors";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import { officeKindOf } from "@/lib/doc-parse/kinds";

const DB_NAME = "openreel-local-sources";
/** 2: the vectors moved off the records into VECTORS. */
const DB_VERSION = 2;
const STORE = "files";
/** One packed block per file and kind, keyed [fileId, kind] (services/local-vectors.ts). */
const VECTORS = "vectors";
/** The files whose vectors are still on their record, by id: what is left of the move from version 1. */
const MOVES = "vector-moves";
/** Blocks read lately, kept for the next search. */
const VECTOR_CACHE_BYTES = 32 * 1024 * 1024;

/** The source id the Sources tab lists these under. */
export const LOCAL_SOURCE_ID = "__local__";
export const LOCAL_SOURCE_LABEL = "This computer";

export interface LocalSourceRecord {
	id: string;
	name: string;
	size: number;
	type: string;
	addedAt: number;
	lastModified?: number;
	/** The file on disk, when the browser gave us a handle. */
	handle?: FileSystemFileHandle;
	/** The bytes, when there was no handle to keep. */
	blob?: Blob;
	/**
	 * The editor's media blob in `openreel-db` this file is (a guest's library
	 * item no clip used, services/guest-library-keep.ts). The bytes are read
	 * from there; the record holds none.
	 */
	mediaBlobId?: string;
	/**
	 * A file the desktop app holds in its library folder (media it saved from
	 * an RSS feed or a website): the app's link id. The bytes are read from the
	 * app on demand; outside the app the file cannot be read.
	 */
	desktopLinkId?: string;
	/** The folder this came from, for "Add folder" walks. */
	folder?: string;
	/** A transcript made in this browser (words with timings), if any. */
	transcript?: Record<string, unknown> | null;
	/**
	 * The words a transcription still running in this browser has so far, so
	 * the preview shows them as they come. Never read as a finished transcript;
	 * cleared when the transcript is saved.
	 */
	transcriptPartial?: LocalTranscriptPartial | null;
	/** The person's own word edits over that transcript (what accounts keep in transcript_edits). */
	transcriptEdits?: LocalTranscriptWord[] | null;
	/** Clip ideas found in this browser from that transcript, if any. */
	clipIdeas?: unknown[] | null;
	/** Media library items made from this file (ids in `openreel-db`), so captions can reuse the transcript. */
	mediaIds?: string[];
	/** What the vision models in this browser saw in the file, if it was indexed here. */
	vision?: LocalVisionIndex | null;
	/** Who is talking, found in this browser from the sound alone (services/local-speakers.ts; the Claude artifact). */
	speakers?: LocalSpeakers | null;
	/** The file's speech cards as a model in this browser left them: checked cuts, summaries, roles, topics, links. */
	cards?: SavedCards | null;
}

export interface LocalTranscriptPartial {
	words: unknown[];
	text?: string;
	model?: string;
	language?: string;
	/** The language the words were heard in, once Whisper named it: the rest is heard in it too. */
	languageHeard?: string;
	chunksDone: number;
	chunksTotal: number;
}

export interface LocalTranscriptWord {
	text: string;
	start: number;
	end: number;
}

/**
 * The vision index for one file, kept in this browser. The rows are the same
 * shapes the worker returns (`lib/source/vision/types.ts`); the labels and
 * cluster are worked out here from them (`services/local-vision.ts`).
 */
export interface LocalVisionIndex {
	status: "running" | "done" | "failed";
	updatedAt: number;
	durationSec?: number;
	error?: string;
	faces?: unknown[];
	appearance?: unknown[];
	objects?: unknown[];
	text?: unknown[];
	/**
	 * How far a run that has not finished got. The rows above are what it
	 * saved; the next run carries on after these times instead of starting
	 * the file again. Gone once the index is done.
	 */
	partial?: LocalIndexReach;
	/** Object labels seen often enough to describe the file. */
	labels?: string[];
	/** Files that share a face or look get the same id, so they sort together. */
	clusterId?: string | null;
	/** What each still looks like, as CLIP vectors, so words can be matched against frames. */
	clip?: LocalClipIndex | null;
	/**
	 * The blocks in the vectors store that the rows and the clip point into,
	 * by kind (services/local-vectors.ts). Absent from a record still in the
	 * version 1 form, whose vectors are on its rows.
	 */
	vectors?: LocalVectorRefs;
	/**
	 * What the picture model said each keyframe shows (the scene timeline's
	 * captions), the server's source_moments rows kept here, so a search finds
	 * "the shot on the beach" in words. Kept through a re-index: the next pass
	 * resumes from them.
	 */
	moments?: MomentRow[];
	/** Where that captions pass stands. It runs after the index, on a device that can hold the picture model. */
	momentsStatus?: MomentsStatus;
	/** The picture model that wrote `moments`. */
	momentsModel?: string | null;
	/** Why the captions pass failed or was skipped. */
	momentsError?: string;
}

/**
 * Who is talking in a file, from its sound alone: the voice separator's turns
 * (lib/source/vision/speaker-shots.ts SpeakerTurn), with no face matched to a voice.
 */
export interface LocalSpeakers {
	status: "running" | "done" | "failed";
	updatedAt: number;
	turns?: Array<{ voice: number; start: number; end: number }>;
	/** How many voices were heard. */
	voices?: number;
	error?: string;
}

/** The last still (seconds) whose rows are saved, as the tab's indexer counts them (lib/source/vision/shared/index-resume.ts). */
export interface LocalIndexReach {
	stills: number | null;
	text: number | null;
	counts: { faces: number; appearance: number; objects: number; text: number };
}

export interface LocalClipIndex {
	model: string;
	dim: number;
	/** The still's second in the file, one per vector. */
	times: number[];
	/**
	 * Unit-length vectors laid end to end, `dim` floats each. Not on a stored
	 * record: they are the file's `look` block, read with localVisionWithVectors.
	 */
	embeddings?: Float32Array;
}

/** A clip index with its vectors read. */
export type LocalLookIndex = LocalClipIndex & { embeddings: Float32Array };

export interface LocalSourceSummary {
	id: string;
	name: string;
	size: number;
	type: string;
	addedAt: number;
	folder?: string;
	hasTranscript: boolean;
	/** Vision index kept in this browser: "none" until it runs. */
	visionStatus: "none" | "running" | "done" | "failed";
}

// 3D models and Lottie animations too: each has a clip on the timeline (services/source-file-kind.ts).
const MEDIA_EXT =
	/\.(mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|aac|flac|ogg|png|jpe?g|gif|webp|bmp|svg|pdf|txt|md|markdown|srt|vtt|glb|gltf|vrm|json|lottie)$/i;

export function isLocalSourceFile(name: string, type?: string): boolean {
	const t = (type ?? "").toLowerCase();
	if (t.startsWith("video/") || t.startsWith("audio/") || t.startsWith("image/")) return true;
	// Spreadsheets, Word, PowerPoint and RTF: the pipeline reads them as documents.
	return MEDIA_EXT.test(name) || officeKindOf(name, type) !== null;
}

function newId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
/** The connection dbPromise holds, so a closed one is let go only once. */
let openConnection: IDBDatabase | null = null;
/** Another tab has version 1 open and has not let go of it, so this one cannot open the store yet. */
let blocked = false;
/** This page's pass over the files still to move, once the store is open. */
let moving: Promise<void> = Promise.resolve();

const vectorCache = new VectorCache(VECTOR_CACHE_BYTES);

/**
 * True while a tab that runs the code from before the vectors store keeps
 * this one from opening it: the files read as none until that tab is closed
 * or reloaded, and then every reader is told (subscribeLocalSources).
 */
export function localSourcesBlocked(): boolean {
	return blocked;
}

function letGo(db: IDBDatabase): void {
	if (openConnection !== db) return;
	openConnection = null;
	dbPromise = null;
}

/**
 * The store's two upgrades. 0 → 2 makes the three stores. 1 → 2 adds the
 * vectors and marks every file for the move: keys only, so a large library
 * never needs one transaction that holds all of its vectors. The files move
 * after the open, one transaction each (moveVectors).
 */
function upgrade(request: IDBOpenDBRequest, oldVersion: number): void {
	const db = request.result;
	if (!db.objectStoreNames.contains(STORE)) {
		const store = db.createObjectStore(STORE, { keyPath: "id" });
		store.createIndex("addedAt", "addedAt", { unique: false });
	}
	if (!db.objectStoreNames.contains(VECTORS)) db.createObjectStore(VECTORS, { keyPath: ["fileId", "kind"] });
	if (!db.objectStoreNames.contains(MOVES)) db.createObjectStore(MOVES);
	const tx = request.transaction;
	if (oldVersion === 1 && tx) {
		const keys = tx.objectStore(STORE).getAllKeys();
		keys.onsuccess = () => {
			const moves = tx.objectStore(MOVES);
			const at = Date.now();
			for (const key of keys.result) moves.put(at, key);
		};
	}
}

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
		request.onupgradeneeded = (event) => upgrade(request, event.oldVersion);
		request.onsuccess = () => {
			const db = request.result;
			openConnection = db;
			// A newer version opening in another tab: let go so it can upgrade.
			// The next read here opens again (and finds a version it cannot read).
			db.onversionchange = () => {
				db.close();
				letGo(db);
			};
			db.onclose = () => letGo(db);
			if (blocked) {
				// The tab that held version 1 let go: the readers that found nothing read again.
				blocked = false;
				dbPromise = Promise.resolve(db);
				resolve(db);
				emit();
				changed(null);
			} else {
				resolve(db);
			}
			moving = moveVectors(db);
		};
		request.onerror = () => resolve(null);
		// A tab on the code before the vectors store has version 1 open and no
		// versionchange handler, so the upgrade waits until it closes. Reads find
		// nothing meanwhile instead of hanging; the open goes on, and when it
		// succeeds the store is handed to every later read.
		request.onblocked = () => {
			blocked = true;
			console.warn("[local-sources] another tab has the files on this computer open with an older version; close or reload it");
			resolve(null);
		};
	});
	return dbPromise;
}

function run<T>(
	mode: IDBTransactionMode,
	op: (store: IDBObjectStore) => IDBRequest<T>,
	storeName: string = STORE,
): Promise<T | null> {
	return openDb().then(
		(db) =>
			new Promise<T | null>((resolve) => {
				if (!db) {
					resolve(null);
					return;
				}
				try {
					const tx = db.transaction(storeName, mode);
					const req = op(tx.objectStore(storeName));
					req.onsuccess = () => resolve(req.result as T);
					req.onerror = () => resolve(null);
				} catch {
					resolve(null);
				}
			}),
	);
}

/** Change a file's record, written back whole by `writeRecord`. Undefined writes nothing. */
type RecordChange = (record: LocalSourceRecord) => LocalSourceRecord | undefined;

/**
 * Read a file's record, change it and write it back in one transaction over
 * the record, its vectors and its move mark, so a write in between is never
 * lost and rows never point into another write's block. A changed vision goes
 * through storeVision: vectors on its rows are packed into the vectors store,
 * rows that already point into a block keep it, and kinds left without
 * vectors lose their block. A vision the change did not touch is written as
 * it is. `move` packs it even then (the move from version 1). Resolves to the
 * record as stored, or null when nothing was written.
 */
function writeRecordIn(
	db: IDBDatabase,
	id: string,
	change: RecordChange,
	opts: StoreVisionOptions & { move?: boolean } = {},
): Promise<LocalSourceRecord | null> {
	return new Promise((resolve) => {
		let tx: IDBTransaction;
		try {
			tx = db.transaction([STORE, VECTORS, MOVES], "readwrite");
		} catch {
			resolve(null);
			return;
		}
		let written: LocalSourceRecord | null = null;
		tx.oncomplete = () => {
			if (written) vectorCache.dropFile(id);
			resolve(written);
		};
		tx.onabort = () => resolve(null);
		const files = tx.objectStore(STORE);
		const vectors = tx.objectStore(VECTORS);
		const moves = tx.objectStore(MOVES);
		const fail = (err: unknown) => {
			console.warn("[local-sources] a write was not saved:", err);
			try {
				tx.abort();
			} catch {
				/* already over */
			}
		};
		const read = files.get(id);
		read.onsuccess = () => {
			try {
				const record = read.result as LocalSourceRecord | undefined;
				if (!record) {
					// Removed: nothing is left to move either.
					moves.delete(id);
					return;
				}
				const next = change(record);
				if (!next) return;
				if (next.vision === record.vision && !opts.move) {
					files.put(next);
					written = next;
					return;
				}
				const current = record.vision?.vectors ?? null;
				const finish = (blocks: Partial<Record<LocalVectorKind, Float32Array>> | null): void => {
					const plan = storeVision(next.vision, current, blocks, opts);
					if (!plan.ok) {
						if ("needs" in plan && !blocks) {
							readBlocksIn(vectors, id, plan.needs, current, (got) => {
								try {
									finish(got);
								} catch (err) {
									fail(err);
								}
							});
							return;
						}
						console.warn("[local-sources] a vision read before its vectors were written again was not saved over them:", id);
						return;
					}
					for (const block of plan.put) vectors.put({ ...block, fileId: id });
					for (const kind of plan.drop) vectors.delete([id, kind]);
					const stored: LocalSourceRecord = plan.vision === next.vision ? next : { ...next, vision: plan.vision };
					files.put(stored);
					moves.delete(id);
					written = stored;
				};
				finish(null);
			} catch (err) {
				fail(err);
			}
		};
	});
}

/** The floats of a file's current blocks of `kinds`, inside a write's transaction. A block that is not whole is left out. */
function readBlocksIn(
	store: IDBObjectStore,
	id: string,
	kinds: readonly LocalVectorKind[],
	current: LocalVectorRefs | null,
	done: (blocks: Partial<Record<LocalVectorKind, Float32Array>>) => void,
): void {
	const out: Partial<Record<LocalVectorKind, Float32Array>> = {};
	let left = kinds.length;
	if (!left) {
		done(out);
		return;
	}
	for (const kind of kinds) {
		const get = store.get([id, kind]);
		get.onsuccess = () => {
			const block = blockOf(get.result);
			if (block && block.stamp === current?.[kind]?.stamp) out[kind] = block.vectors;
			left -= 1;
			if (left === 0) done(out);
		};
	}
}

function writeRecord(id: string, change: RecordChange, opts: StoreVisionOptions = {}): Promise<LocalSourceRecord | null> {
	return openDb().then(async (db) => {
		const stored = db ? await writeRecordIn(db, id, change, opts) : null;
		if (stored) changed([id]);
		return stored;
	});
}

/** Files still to move from version 1, one transaction each; a failure stops the pass, and the next open carries on from it. */
async function moveVectors(db: IDBDatabase): Promise<void> {
	let ids: IDBValidKey[];
	try {
		ids = await new Promise<IDBValidKey[]>((resolve, reject) => {
			const req = db.transaction(MOVES, "readonly").objectStore(MOVES).getAllKeys();
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	} catch {
		return;
	}
	for (const key of ids) {
		if (typeof key !== "string") continue;
		const moved = await writeRecordIn(db, key, (record) => record, { move: true });
		if (!moved) {
			// Removed meanwhile, or the write failed: either way its mark is the truth.
			const left = await new Promise<boolean>((resolve) => {
				try {
					const req = db.transaction(MOVES, "readonly").objectStore(MOVES).count(key);
					req.onsuccess = () => resolve(req.result > 0);
					req.onerror = () => resolve(true);
				} catch {
					resolve(true);
				}
			});
			if (left) {
				console.warn("[local-sources] moving a file's vectors stopped; the next load carries on:", key);
				return;
			}
		}
		// Let the page breathe between files.
		await new Promise((r) => setTimeout(r, 0));
	}
}

/** Resolves once this page's move of the files still in the version 1 form is over (tests wait on it). */
export async function whenLocalVectorsMoved(): Promise<void> {
	await openDb();
	await moving;
}

const listeners = new Set<() => void>();

function emit(): void {
	for (const l of listeners) l();
}

/** Re-run after files are added or removed. */
export function subscribeLocalSources(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** The files whose records were written, added or removed; null when any of them may have changed. */
export type LocalSourceChangeListener = (ids: readonly string[] | null) => void;

const changeListeners = new Set<LocalSourceChangeListener>();

function changed(ids: readonly string[] | null): void {
	if (ids && ids.length === 0) return;
	for (const l of changeListeners) {
		try {
			l(ids);
		} catch (err) {
			console.warn("[local-sources] a change listener failed:", err);
		}
	}
}

/**
 * Told, by id, after a file's record is written or the file is added or
 * removed, quiet writes included (what a model wrote on its cards, word
 * edits), which subscribeLocalSources does not tell. Null: any file may have
 * changed (the store became readable). Only this page's writes are told.
 */
export function subscribeLocalSourceChanges(listener: LocalSourceChangeListener): () => void {
	changeListeners.add(listener);
	return () => {
		changeListeners.delete(listener);
	};
}

/** Every file's id, without reading the records. Null when the store cannot be read. */
export async function listLocalSourceIds(): Promise<string[] | null> {
	const keys = await run<IDBValidKey[]>("readonly", (s) => s.getAllKeys());
	return keys ? keys.filter((k): k is string => typeof k === "string") : null;
}

function summarize(r: LocalSourceRecord): LocalSourceSummary {
	return {
		id: r.id,
		name: r.name,
		size: r.size,
		type: r.type,
		addedAt: r.addedAt,
		folder: r.folder,
		hasTranscript: !!r.transcript,
		visionStatus: r.vision?.status ?? "none",
	};
}

/** Newest first. */
export async function listLocalSources(): Promise<LocalSourceSummary[]> {
	const rows = (await run<LocalSourceRecord[]>("readonly", (s) => s.getAll())) ?? [];
	return rows.sort((a, b) => b.addedAt - a.addedAt).map(summarize);
}

/** The file's record as stored: a vision's rows point into the vectors store (`vec`) and carry no vectors. */
export async function readLocalSource(id: string): Promise<LocalSourceRecord | null> {
	return (await run<LocalSourceRecord | undefined>("readonly", (s) => s.get(id))) ?? null;
}

/**
 * One kind of a file's vectors, as floats. Null when it has none (or they
 * are still on its record). `stamp`, the one the caller's rows point into,
 * lets a block read lately answer without reading the store again.
 */
export async function fileVectors(fileId: string, kind: LocalVectorKind, stamp?: string): Promise<LocalVectorBlock | null> {
	if (stamp) {
		const hit = vectorCache.get(fileId, kind, stamp);
		if (hit) return hit;
	}
	const block = blockOf(await run<unknown>("readonly", (s) => s.get([fileId, kind]), VECTORS));
	if (block) vectorCache.set(fileId, kind, block);
	return block;
}

/**
 * A vision with the vectors of `kinds` back on its rows and clip, read from
 * the vectors store now, as version 1 kept them. A vision still in that form
 * comes back as it is. Null when the file is gone.
 */
export function localVisionWithVectors(
	fileId: string,
	vision: LocalVisionIndex | null | undefined,
	kinds: readonly LocalVectorKind[] = LOCAL_VECTOR_KINDS,
): Promise<LocalVisionIndex | null> {
	return loadVisionVectors(fileId, vision, kinds, {
		fileVectors,
		readVision: async (id) => (await readLocalSource(id))?.vision ?? null,
	});
}

/** The file's record with the vectors of `kinds` on its vision (an export, a resumed index). */
export async function readLocalSourceWithVectors(
	id: string,
	kinds: readonly LocalVectorKind[] = LOCAL_VECTOR_KINDS,
): Promise<LocalSourceRecord | null> {
	const row = await readLocalSource(id);
	if (!row?.vision) return row;
	const vision = await localVisionWithVectors(id, row.vision, kinds);
	return vision ? { ...row, vision } : null;
}

/** Copy dropped or picked files (no handle) into this browser. */
export async function addLocalFiles(
	files: readonly File[],
): Promise<{ added: LocalSourceSummary[]; skipped: string[] }> {
	const added: LocalSourceSummary[] = [];
	const skipped: string[] = [];
	for (const file of files) {
		if (!isLocalSourceFile(file.name, file.type)) {
			skipped.push(`${file.name}: not a media or text file`);
			continue;
		}
		const room = checkHeadroom({
			requiredBytes: file.size,
			headroom: await readDiskHeadroom(),
			operation: `add ${file.name}`,
		});
		if (!room.ok) {
			skipped.push(`${file.name}: ${room.message}`);
			continue;
		}
		const row: LocalSourceRecord = {
			id: newId(),
			name: file.name,
			size: file.size,
			type: file.type,
			addedAt: Date.now(),
			lastModified: file.lastModified,
			blob: file,
		};
		if ((await run("readwrite", (s) => s.put(row))) === null) {
			skipped.push(`${file.name}: ${notSaved()}`);
			continue;
		}
		added.push(summarize(row));
	}
	if (added.length) emit();
	changed(added.map((a) => a.id));
	return { added, skipped };
}

/**
 * List a file the desktop app saved into its library folder. Nothing is
 * copied into the browser. The same link twice is one file.
 */
export async function addLocalDesktopFile(file: {
	linkId: string;
	name: string;
	size: number;
	type: string;
	folder?: string;
}): Promise<LocalSourceSummary | null> {
	const rows = (await run<LocalSourceRecord[]>("readonly", (s) => s.getAll())) ?? [];
	const have = rows.find((r) => r.desktopLinkId === file.linkId);
	if (have) return summarize(have);
	const row: LocalSourceRecord = {
		id: newId(),
		name: file.name,
		size: file.size,
		type: file.type,
		addedAt: Date.now(),
		desktopLinkId: file.linkId,
		folder: file.folder,
	};
	if ((await run("readwrite", (s) => s.put(row))) === null) return null;
	emit();
	changed([row.id]);
	return summarize(row);
}

/** Why a file was not kept, for the person: an older tab holding the store, or the browser refusing the write. */
function notSaved(): string {
	return blocked
		? "another tab has the files on this computer open with an older version of the editor; close or reload it, then add the file again"
		: "this browser did not save it";
}

/** Keep handles to files picked with `showOpenFilePicker`: nothing is copied. */
export async function addLocalHandles(
	handles: readonly FileSystemFileHandle[],
	folder?: string,
): Promise<LocalSourceSummary[]> {
	const added: LocalSourceSummary[] = [];
	for (const handle of handles) {
		let file: File;
		try {
			file = await handle.getFile();
		} catch {
			continue;
		}
		if (!isLocalSourceFile(file.name, file.type)) continue;
		const row: LocalSourceRecord = {
			id: newId(),
			name: file.name,
			size: file.size,
			type: file.type,
			addedAt: Date.now(),
			lastModified: file.lastModified,
			handle,
			folder,
		};
		if ((await run("readwrite", (s) => s.put(row))) === null) {
			console.warn(`[local-sources] ${file.name} was not added: ${notSaved()}`);
			continue;
		}
		added.push(summarize(row));
	}
	if (added.length) emit();
	changed(added.map((a) => a.id));
	return added;
}

/** Walk one folder (not its subfolders) and keep a handle to every media file. */
export async function addLocalDirectory(dir: FileSystemDirectoryHandle): Promise<LocalSourceSummary[]> {
	const handles: FileSystemFileHandle[] = [];
	const entries = (dir as unknown as { values: () => AsyncIterableIterator<FileSystemHandle> }).values();
	for await (const entry of entries) {
		if (entry.kind === "file") handles.push(entry as FileSystemFileHandle);
	}
	return addLocalHandles(handles, dir.name);
}

type PermissionHandle = FileSystemFileHandle & {
	queryPermission?: (o: { mode: string }) => Promise<string>;
	requestPermission?: (o: { mode: string }) => Promise<string>;
};

/**
 * The file's bytes: from its handle (asking permission after a reload), the
 * desktop app's library, the editor's media blob it is made of, or the stored copy.
 */
export async function getLocalFile(id: string): Promise<File | null> {
	const row = await readLocalSource(id);
	if (!row) return null;
	if (row.handle) {
		const handle = row.handle as PermissionHandle;
		try {
			let permission = await handle.queryPermission?.({ mode: "read" });
			if (permission !== "granted") permission = await handle.requestPermission?.({ mode: "read" });
			if (permission && permission !== "granted") return null;
			return await handle.getFile();
		} catch {
			return null;
		}
	}
	if (row.desktopLinkId) {
		try {
			const link = await desktopBridge()?.library?.linked(row.desktopLinkId);
			if (!link || link.missing) return null;
			const res = await fetch(link.url);
			if (!res.ok) return null;
			return new File([await res.blob()], row.name, { type: row.type, lastModified: link.modifiedAt });
		} catch {
			return null;
		}
	}
	if (row.mediaBlobId) {
		const blob = await loadMediaBlob(row.mediaBlobId).catch(() => null);
		if (!blob) return null;
		return new File([blob], row.name, { type: row.type || blob.type, lastModified: row.lastModified });
	}
	if (row.blob) {
		return row.blob instanceof File
			? row.blob
			: new File([row.blob], row.name, { type: row.type, lastModified: row.lastModified });
	}
	return null;
}

const objectUrls = new Map<string, string>();

/** A `blob:` URL for the file, made once per page and reused. Null when the file is gone. */
export async function localSourceUrl(id: string): Promise<string | null> {
	const have = objectUrls.get(id);
	if (have) return have;
	const file = await getLocalFile(id);
	if (!file) return null;
	const url = URL.createObjectURL(file);
	objectUrls.set(id, url);
	return url;
}

/**
 * Remove the file, its vectors and its move mark, in one transaction. A file
 * that is an editor media blob frees that blob too, unless a clip or the open
 * project still uses it (services/guest-library-keep.ts).
 */
export async function deleteLocalSource(id: string): Promise<void> {
	const removed = await readLocalSource(id);
	let deleted = false;
	const db = await openDb();
	if (db) {
		await new Promise<void>((resolve) => {
			try {
				const tx = db.transaction([STORE, VECTORS, MOVES], "readwrite");
				tx.oncomplete = () => {
					deleted = true;
					resolve();
				};
				tx.onabort = () => resolve();
				tx.objectStore(STORE).delete(id);
				// Every [id, kind]: an array key sorts after every string, so [id, []] closes the range.
				tx.objectStore(VECTORS).delete(IDBKeyRange.bound([id], [id, []]));
				tx.objectStore(MOVES).delete(id);
			} catch {
				resolve();
			}
		});
	}
	vectorCache.dropFile(id);
	const url = objectUrls.get(id);
	if (url) {
		URL.revokeObjectURL(url);
		objectUrls.delete(id);
	}
	if (deleted && removed) {
		try {
			const { releaseLocalSourceFile } = await import("./guest-library-keep");
			await releaseLocalSourceFile(linkOf(removed));
		} catch (err) {
			console.warn("[local-sources] the bytes of a removed file were not freed:", err);
		}
	}
	emit();
	changed([id]);
}

/** What a library item is matched against (services/guest-library-keep.ts). */
export interface LocalSourceLink {
	id: string;
	name: string;
	size: number;
	/** The file's MIME type, as it was added. */
	type?: string;
	/** Library items made from this file. */
	mediaIds: string[];
	/** The editor media blob the file is, if it is one. */
	mediaBlobId: string | null;
}

function linkOf(r: LocalSourceRecord): LocalSourceLink {
	return {
		id: r.id,
		name: r.name,
		size: r.size,
		type: r.type,
		mediaIds: r.mediaIds ?? [],
		mediaBlobId: r.mediaBlobId ?? null,
	};
}

/** Every file's name, size and links to library media. Null when the store cannot be read. */
export async function listLocalSourceLinks(): Promise<LocalSourceLink[] | null> {
	const rows = await run<LocalSourceRecord[]>("readonly", (s) => s.getAll());
	return rows ? rows.map(linkOf) : null;
}

/**
 * The editor media blobs (ids in `openreel-db`) files here are, which the
 * editor must never free while the file is here. Null when the store cannot
 * be read, which a caller about to free blobs takes as "any of them".
 */
export async function localSourceMediaBlobIds(): Promise<Set<string> | null> {
	const links = await listLocalSourceLinks();
	if (!links) return null;
	return new Set(links.flatMap((link) => (link.mediaBlobId ? [link.mediaBlobId] : [])));
}

/**
 * Keep media the editor already holds in `openreel-db` as a file here. The
 * record names that blob and holds no bytes, so nothing is copied and no room
 * is needed. Null when it was not written (`localSourcesBlocked` says whether
 * an older tab is why).
 */
export async function addLocalMediaBlob(file: {
	mediaBlobId: string;
	name: string;
	size: number;
	type: string;
	lastModified?: number;
	/** The library items it is, so a transcript made here is reused for them. */
	mediaIds?: readonly string[];
}): Promise<LocalSourceSummary | null> {
	const row: LocalSourceRecord = {
		id: newId(),
		name: file.name,
		size: file.size,
		type: file.type,
		addedAt: Date.now(),
		...(file.lastModified ? { lastModified: file.lastModified } : {}),
		mediaBlobId: file.mediaBlobId,
		...(file.mediaIds?.length ? { mediaIds: Array.from(new Set(file.mediaIds)) } : {}),
	};
	if ((await run("readwrite", (s) => s.put(row))) === null) return null;
	emit();
	changed([row.id]);
	return summarize(row);
}

export async function setLocalSourceTranscript(
	id: string,
	transcript: Record<string, unknown> | null,
): Promise<void> {
	if (!(await writeRecord(id, (row) => ({ ...row, transcript, transcriptPartial: null })))) return;
	emit();
}

/** Words so far from a transcription running in this browser; null when it stops. */
export async function setLocalSourceTranscriptPartial(id: string, transcriptPartial: LocalTranscriptPartial | null): Promise<void> {
	if (!(await writeRecord(id, (row) => ({ ...row, transcriptPartial })))) return;
	emit();
}

export async function setLocalSourceClipIdeas(id: string, clipIdeas: unknown[] | null): Promise<void> {
	await writeRecord(id, (row) => ({ ...row, clipIdeas }));
}

/** The person's word edits over the transcript; null reverts to the transcript as heard. */
export async function setLocalSourceTranscriptEdits(
	id: string,
	transcriptEdits: LocalTranscriptWord[] | null,
): Promise<void> {
	await writeRecord(id, (row) => ({ ...row, transcriptEdits }));
}

/**
 * The transcript's words as `{text, start, end}` in file seconds, edits first.
 * Transcripts are stored as the transcriber returns them (`words` with `text`
 * or `word`), so this is the one place that shape is read.
 */
export function localTranscriptWords(row: Pick<LocalSourceRecord, "transcript" | "transcriptEdits"> | null): LocalTranscriptWord[] {
	if (!row) return [];
	if (Array.isArray(row.transcriptEdits) && row.transcriptEdits.length) {
		return row.transcriptEdits.filter((w) => w && typeof w.text === "string");
	}
	const raw = (row.transcript as { words?: unknown } | null | undefined)?.words;
	if (!Array.isArray(raw)) return [];
	const out: LocalTranscriptWord[] = [];
	for (const item of raw) {
		const w = (item ?? {}) as { text?: unknown; word?: unknown; start?: unknown; end?: unknown };
		const text = typeof w.text === "string" ? w.text : typeof w.word === "string" ? w.word : "";
		if (!text.trim() || typeof w.start !== "number" || typeof w.end !== "number") continue;
		out.push({ text, start: w.start, end: w.end });
	}
	return out;
}

/** Plain text of the transcript, edits first. */
export function localTranscriptText(row: Pick<LocalSourceRecord, "transcript" | "transcriptEdits"> | null): string {
	const words = localTranscriptWords(row);
	if (words.length) return joinCaptionWords(words.map((w) => w.text)).replace(/\s+/g, " ");
	const text = (row?.transcript as { text?: unknown } | null | undefined)?.text;
	return typeof text === "string" ? text.trim() : "";
}

/** Remember that a library item was made from this file, so its transcript is reused. */
export async function linkLocalSourceMedia(sourceId: string, mediaId: string): Promise<void> {
	if (!mediaId) return;
	await writeRecord(sourceId, (row) =>
		row.mediaIds?.includes(mediaId) ? undefined : { ...row, mediaIds: Array.from(new Set([...(row.mediaIds ?? []), mediaId])) },
	);
}

/**
 * The file is the editor's media blob `mediaBlobId` from now on: a project
 * stored its bytes there (services/local-source-timeline.ts), and the file
 * reads them from there. `dropBytes` takes the record's own copy away, so a
 * file added without a handle keeps one copy. False when nothing was written.
 */
export async function setLocalSourceMediaBlob(
	id: string,
	mediaBlobId: string,
	opts: { dropBytes?: boolean } = {},
): Promise<boolean> {
	const written = await writeRecord(id, (row) => {
		const next: LocalSourceRecord = {
			...row,
			mediaBlobId,
			mediaIds: Array.from(new Set([...(row.mediaIds ?? []), mediaBlobId])),
		};
		if (opts.dropBytes) delete next.blob;
		return next;
	});
	if (!written) return false;
	// A `blob:` URL made before keeps playing the bytes it was made on (a
	// preview may be showing it); the record no longer holds them.
	emit();
	return true;
}

/**
 * The file a library item was made from, if it came from This computer: by
 * the link made when it was added, else the same name and size (the one file
 * dropped on the timeline and added to Sources).
 */
export async function findLocalSourceForMedia(
	mediaId: string | null | undefined,
	hint?: { name?: string | null; size?: number | null },
): Promise<LocalSourceRecord | null> {
	const rows = (await run<LocalSourceRecord[]>("readonly", (s) => s.getAll())) ?? [];
	if (mediaId) {
		const linked = rows.find((r) => r.mediaIds?.includes(mediaId));
		if (linked) return linked;
	}
	const name = hint?.name?.trim();
	if (!name) return null;
	const same = rows.filter((r) => r.name === name && (!hint?.size || !r.size || r.size === hint.size));
	if (same.length !== 1) return null;
	return same[0];
}

/**
 * Put a vision index on the file. Vectors on its rows and clip go into the
 * vectors store; rows that point into it (a vision read with
 * readLocalSource) keep their blocks, unless those were written again since,
 * in which case nothing is written. Prefer updateLocalSourceVision for a
 * change to the vision there is.
 */
export async function setLocalSourceVision(id: string, vision: LocalVisionIndex | null): Promise<void> {
	if (!(await writeRecord(id, (row) => ({ ...row, vision })))) return;
	emit();
}

/**
 * Change the file's vision in one transaction: `change` gets it as stored
 * now and returns the next one (undefined: leave it). It runs inside the
 * transaction, so it must not wait on anything. `models` names the model of
 * the vectors written now. Resolves to the vision as stored, or undefined
 * when nothing was written.
 */
export async function updateLocalSourceVision(
	id: string,
	change: (vision: LocalVisionIndex | null) => LocalVisionIndex | null | undefined,
	opts: { models?: StoreVisionOptions["models"] } = {},
): Promise<LocalVisionIndex | null | undefined> {
	const stored = await writeRecord(
		id,
		(row) => {
			const vision = change(row.vision ?? null);
			return vision === undefined ? undefined : { ...row, vision };
		},
		opts,
	);
	if (!stored) return undefined;
	emit();
	return stored.vision ?? null;
}

/** What a model wrote on the file's cards. Quiet: the file list does not change. */
export async function setLocalSourceCards(id: string, cards: SavedCards | null): Promise<void> {
	await writeRecord(id, (row) => ({ ...row, cards }));
}

/** Who is talking in a file (services/local-speakers.ts). Shown at once: the file's preview reads it. */
export async function setLocalSourceSpeakers(id: string, speakers: LocalSpeakers | null): Promise<void> {
	await writeRecord(id, (row) => ({ ...row, speakers }));
	emit();
}

/** What a data import (services/local-source-bundle.ts) may put on a file. */
export type LocalSourceData = Pick<LocalSourceRecord, "transcript" | "transcriptEdits" | "clipIdeas" | "vision" | "cards">;

/**
 * Lay imported data over a file in one write. Only the keys present are
 * replaced; the rest of the record (its bytes, its library links) stays. An
 * imported vision's vectors go into the vectors store, as a bundle's `.f32`
 * bytes.
 */
export async function patchLocalSourceData(id: string, patch: Partial<LocalSourceData>): Promise<boolean> {
	if (!(await writeRecord(id, (row) => ({ ...row, ...patch })))) return false;
	emit();
	return true;
}

/** Every file with its vision index as stored (no vectors), for status and grouping without a server. */
export async function listLocalSourceVision(): Promise<Array<{ id: string; name: string; vision: LocalVisionIndex | null }>> {
	const rows = (await run<LocalSourceRecord[]>("readonly", (s) => s.getAll())) ?? [];
	return rows.map((r) => ({ id: r.id, name: r.name, vision: r.vision ?? null }));
}

/** Whether this browser can hand us a file handle (Chromium) rather than a copy. */
export function canPickLocalHandles(): boolean {
	try {
		return typeof window !== "undefined" && "showOpenFilePicker" in window && window.self === window.top;
	} catch {
		return false;
	}
}

export function canPickLocalDirectory(): boolean {
	try {
		return typeof window !== "undefined" && "showDirectoryPicker" in window && window.self === window.top;
	} catch {
		return false;
	}
}

/** Open the file picker; returns the files added, or null when the picker was cancelled. */
export async function pickLocalFiles(): Promise<LocalSourceSummary[] | null> {
	const w = window as Window & {
		showOpenFilePicker?: (o?: { multiple?: boolean }) => Promise<FileSystemFileHandle[]>;
	};
	if (!w.showOpenFilePicker) return null;
	try {
		const handles = await w.showOpenFilePicker({ multiple: true });
		return addLocalHandles(handles);
	} catch (err) {
		if ((err as Error).name === "AbortError") return null;
		throw err;
	}
}

/** Open the folder picker; returns the files added, or null when cancelled. */
export async function pickLocalDirectory(): Promise<LocalSourceSummary[] | null> {
	const w = window as Window & {
		showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
	};
	if (!w.showDirectoryPicker) return null;
	try {
		const dir = await w.showDirectoryPicker();
		return addLocalDirectory(dir);
	} catch (err) {
		if ((err as Error).name === "AbortError") return null;
		throw err;
	}
}

// ─── Card meaning vectors (lib/cards/meaning.ts) ────────────────────────────

/** The key part of a file's card meaning block in the vectors store, beside its vision kinds. */
export const CARD_MEANING_KIND = "cards-meaning";

/** A file's card meaning vectors as the vectors store keeps them, keyed [fileId, CARD_MEANING_KIND]. */
export interface LocalCardMeaningRecord {
	fileId: string;
	kind: typeof CARD_MEANING_KIND;
	model: string;
	dim: number;
	count: number;
	rows: import("@/lib/cards/meaning").MeaningRow[];
	/** `count` vectors of `dim` floats laid end to end, little-endian float32. */
	bytes: Uint8Array;
	updatedAt: number;
}

function cardMeaningOf(raw: unknown): LocalCardMeaningRecord | null {
	const r = raw as Partial<LocalCardMeaningRecord> | null;
	if (!r || r.kind !== CARD_MEANING_KIND || typeof r.fileId !== "string" || typeof r.model !== "string") return null;
	const dim = Number(r.dim);
	if (!Array.isArray(r.rows) || !(r.bytes instanceof Uint8Array) || !(dim > 0) || r.bytes.byteLength < r.rows.length * dim * 4) return null;
	return { fileId: r.fileId, kind: CARD_MEANING_KIND, model: r.model, dim, count: r.rows.length, rows: r.rows, bytes: r.bytes, updatedAt: Number(r.updatedAt) || 0 };
}

/** A file's card meaning vectors, or null when it has none. */
export async function readLocalCardMeaning(fileId: string): Promise<LocalCardMeaningRecord | null> {
	return cardMeaningOf(await run<unknown>("readonly", (s) => s.get([fileId, CARD_MEANING_KIND]), VECTORS));
}

/** Keep a file's card meaning vectors, or remove them with null. Quiet: the file list does not change. */
export async function writeLocalCardMeaning(fileId: string, block: Omit<LocalCardMeaningRecord, "fileId" | "kind" | "count" | "updatedAt"> | null): Promise<boolean> {
	if (!block) {
		await run("readwrite", (s) => s.delete([fileId, CARD_MEANING_KIND]), VECTORS);
		return true;
	}
	const record: LocalCardMeaningRecord = { fileId, kind: CARD_MEANING_KIND, model: block.model, dim: block.dim, count: block.rows.length, rows: block.rows, bytes: block.bytes, updatedAt: Date.now() };
	return (await run("readwrite", (s) => s.put(record), VECTORS)) !== null;
}

/**
 * The card meaning blocks kept under a key that is not a file on This
 * computer: an account's files, on an install with no search store
 * (./account-card-meaning.ts). `prefix` is the start of their keys.
 */
export async function listKeyedCardMeaning(prefix: string): Promise<LocalCardMeaningRecord[]> {
	// Keys are [fileId, kind]: every key from [prefix] up to the last string that starts with it.
	const range = IDBKeyRange.bound([prefix], [`${prefix}\uffff`, "\uffff"]);
	const keys = (await run<IDBValidKey[]>("readonly", (s) => s.getAllKeys(range), VECTORS)) ?? [];
	const out: LocalCardMeaningRecord[] = [];
	for (const key of keys) {
		if (!Array.isArray(key) || key[1] !== CARD_MEANING_KIND || typeof key[0] !== "string") continue;
		const block = await readLocalCardMeaning(key[0]);
		if (block) out.push(block);
	}
	return out;
}

/** Every file's card meaning vectors on this computer, for a search across them. */
export async function listLocalCardMeaning(): Promise<LocalCardMeaningRecord[]> {
	const ids = (await listLocalSourceIds()) ?? [];
	const out: LocalCardMeaningRecord[] = [];
	for (const id of ids) {
		const block = await readLocalCardMeaning(id);
		if (block) out.push(block);
	}
	return out;
}
