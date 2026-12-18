"use client";

/**
 * Account Data in and out of this browser: the export reads the databases of
 * each chosen group (./catalog.ts) into one file (./file-format.ts), the
 * import writes a file's rows back.
 *
 * Three rules keep the owners of these databases working:
 * - Never create a database by looking. `indexedDB.open(name)` makes an empty
 *   one when there is none, and the owner's own open would then find it at
 *   version 1 with no stores and never run its upgrade. `openExisting` aborts
 *   that first upgrade, which leaves no database behind.
 * - Never change a version. The import writes into the database as it is; a
 *   store this browser's copy does not have is skipped and reported. Only a
 *   database that is not here at all is made, at the file's version with the
 *   file's stores, which is what its owner would have made.
 * - Let go at once. Every connection here closes when it is done, and on
 *   `versionchange`, so an owner's upgrade is never blocked.
 *
 * Signed in, the export also carries the account's data on our server
 * (./server-data.ts), and the import can write it back to the signed-in
 * account when the person ticks it.
 *
 * The import merges: a row with the same key is replaced, nothing is deleted.
 * The open editor's stores read their databases once, so the page reloads
 * afterwards (the dialog offers it).
 */

import {
	ACCOUNT_DATA_CATEGORIES,
	type AccountDataCategory,
	type AccountDataCategoryId,
	type BrowserDatabaseSpec,
	exportableLocalStorageKey,
	importedLocalStorageValue,
	keyInSpec,
} from "./catalog";
import {
	ACCOUNT_DATA_FORMAT,
	type AccountDataManifest,
	type BinaryReader,
	BinaryWriter,
	decodeValue,
	type Encoded,
	type EncodeOptions,
	emptyLeftOut,
	encodeValue,
	type ExportedDatabase,
	type ExportedStore,
	type FileHandleLike,
	readAccountDataFile,
	writeAccountDataFile,
} from "./file-format";
import {
	exportServerData,
	importableServerRecords,
	importServerData,
	ServerImportSignedOutError,
	type ServerImportReport,
} from "./server-data";

/** The export's steps: each group read, the account's server data, then the zip's checksums as a percentage. */
export type Progress = (
	step:
		| { category: AccountDataCategoryId; database?: string }
		| { server: string; done: number; total: number }
		| { packed: number },
) => void;
export type ImportProgress = (step: { category: AccountDataCategoryId; database?: string } | { server: string }) => void;

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function done(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
	});
}

function letGoOnVersionChange(db: IDBDatabase): IDBDatabase {
	db.onversionchange = () => db.close();
	return db;
}

/** The database when it is in this browser, or null; never makes one. */
export function openExisting(name: string): Promise<IDBDatabase | null> {
	return new Promise((resolve) => {
		if (typeof indexedDB === "undefined") {
			resolve(null);
			return;
		}
		let req: IDBOpenDBRequest;
		try {
			req = indexedDB.open(name);
		} catch {
			resolve(null);
			return;
		}
		let fresh = false;
		req.onupgradeneeded = () => {
			// Not here: an upgrade from version 0. Aborting it leaves no database.
			fresh = true;
			req.transaction?.abort();
		};
		req.onsuccess = () => {
			if (fresh) {
				req.result.close();
				resolve(null);
				return;
			}
			resolve(letGoOnVersionChange(req.result));
		};
		req.onerror = (event) => {
			event.preventDefault();
			resolve(null);
		};
	});
}

function storeNames(db: IDBDatabase, spec: BrowserDatabaseSpec): string[] {
	const all = Array.from(db.objectStoreNames);
	return spec.stores ? all.filter((s) => spec.stores?.includes(s)) : all;
}

interface RawRow {
	key: IDBValidKey;
	value: unknown;
}

/** A store's shape and its rows (the spec's key prefixes only). */
async function readStore(db: IDBDatabase, name: string, spec: BrowserDatabaseSpec): Promise<{ shape: Omit<ExportedStore, "records">; rows: RawRow[] }> {
	const tx = db.transaction(name, "readonly");
	const store = tx.objectStore(name);
	const indexes = Array.from(store.indexNames).map((indexName) => {
		const index = store.index(indexName);
		return { name: indexName, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
	});
	const shape = { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes };
	const rows: RawRow[] = [];
	await new Promise<void>((resolve, reject) => {
		const cursorReq = store.openCursor();
		cursorReq.onsuccess = () => {
			const cursor = cursorReq.result;
			if (!cursor) {
				resolve();
				return;
			}
			if (keyInSpec(spec, cursor.primaryKey)) rows.push({ key: cursor.primaryKey, value: cursor.value });
			cursor.continue();
		};
		cursorReq.onerror = () => reject(cursorReq.error);
	});
	return { shape, rows };
}

async function countStore(db: IDBDatabase, name: string, spec: BrowserDatabaseSpec): Promise<number> {
	const store = db.transaction(name, "readonly").objectStore(name);
	if (!spec.keyPrefixes) return request(store.count());
	const keys = await request(store.getAllKeys());
	return keys.filter((k) => keyInSpec(spec, k)).length;
}

function preferenceKeys(): string[] {
	if (typeof localStorage === "undefined") return [];
	const keys: string[] = [];
	for (let i = 0; i < localStorage.length; i++) {
		const key = localStorage.key(i);
		if (key && exportableLocalStorageKey(key)) keys.push(key);
	}
	return keys.sort();
}

/** How many rows each group holds in this browser (0 when it has none). */
export async function countAccountData(): Promise<Record<AccountDataCategoryId, number>> {
	const counts = {} as Record<AccountDataCategoryId, number>;
	for (const category of ACCOUNT_DATA_CATEGORIES) {
		let n = category.localStorage ? preferenceKeys().length : 0;
		for (const spec of category.databases) {
			const db = await openExisting(spec.name);
			if (!db) continue;
			try {
				for (const store of storeNames(db, spec)) n += await countStore(db, store, spec).catch(() => 0);
			} finally {
				db.close();
			}
		}
		counts[category.id] = n;
	}
	return counts;
}

/** A file on disk the browser already lets this page read; never asks. */
async function readHandleQuietly(handle: FileHandleLike): Promise<Blob | null> {
	try {
		const h = handle as FileHandleLike & {
			queryPermission?: (o: { mode: "read" }) => Promise<PermissionState>;
		};
		if (h.queryPermission && (await h.queryPermission({ mode: "read" })) !== "granted") return null;
		return await h.getFile();
	} catch {
		return null;
	}
}

export interface ExportChoice {
	categories: AccountDataCategoryId[];
	includeVideo: boolean;
	/** Add the signed-in account's data on our server. */
	includeServer?: boolean;
}

export async function exportAccountData(
	choice: ExportChoice,
	onProgress?: Progress,
): Promise<{ file: Blob; manifest: AccountDataManifest }> {
	const binaries = new BinaryWriter();
	const leftOut = emptyLeftOut();
	const opts: EncodeOptions = { includeVideo: choice.includeVideo, readHandle: readHandleQuietly };
	const databases: ExportedDatabase[] = [];
	const local: Record<string, string> = {};
	const chosen = ACCOUNT_DATA_CATEGORIES.filter((c) => choice.categories.includes(c.id));

	for (const category of chosen) {
		onProgress?.({ category: category.id });
		if (category.localStorage) {
			for (const key of preferenceKeys()) {
				const value = localStorage.getItem(key);
				if (value !== null) local[key] = value;
			}
		}
		for (const spec of category.databases) {
			onProgress?.({ category: category.id, database: spec.name });
			const db = await openExisting(spec.name);
			if (!db) continue;
			const exported: ExportedDatabase = { name: spec.name, version: db.version, category: category.id, stores: [] };
			try {
				for (const storeName of storeNames(db, spec)) {
					const { shape, rows } = await readStore(db, storeName, spec);
					const inline = shape.keyPath !== null;
					const records: ExportedStore["records"] = [];
					for (const row of rows) {
						const v = await encodeValue(row.value, binaries, opts, leftOut);
						records.push(inline ? { v } : { k: await encodeValue(row.key, binaries, opts, leftOut), v });
					}
					exported.stores.push({ ...shape, records });
				}
			} finally {
				db.close();
			}
			databases.push(exported);
		}
	}

	let server: AccountDataManifest["server"] | null = null;
	if (choice.includeServer) {
		onProgress?.({ server: "", done: 0, total: 0 });
		server = await exportServerData(binaries, (p) => onProgress?.({ server: p.label, done: p.done, total: p.total }));
	}

	const manifest: AccountDataManifest = {
		format: ACCOUNT_DATA_FORMAT,
		version: 1,
		exportedAt: new Date().toISOString(),
		includesVideo: choice.includeVideo,
		categories: chosen.map((c) => c.id),
		databases,
		localStorage: local,
		binaries: binaries.refs,
		leftOut,
		...(server ? { server } : {}),
	};
	onProgress?.({ packed: 0 });
	let shown = 0;
	const file = await writeAccountDataFile(manifest, binaries, (done, total) => {
		const packed = total ? Math.floor((done / total) * 100) : 100;
		if (packed !== shown) onProgress?.({ packed: (shown = packed) });
	});
	return { file, manifest };
}

/** What an Account Data file holds, for the import window. */
export interface AccountDataPreview {
	manifest: AccountDataManifest;
	binary: BinaryReader;
	counts: Partial<Record<AccountDataCategoryId, number>>;
	/** Records from an account on our server that Import can write back to the signed-in account. */
	serverRecords: number;
}

export async function previewAccountData(file: Blob): Promise<AccountDataPreview> {
	const { manifest, binary } = await readAccountDataFile(file);
	const counts: Partial<Record<AccountDataCategoryId, number>> = {};
	const known = new Set<string>(ACCOUNT_DATA_CATEGORIES.map((c) => c.id));
	for (const id of manifest.categories) if (known.has(id)) counts[id as AccountDataCategoryId] = 0;
	for (const db of manifest.databases) {
		if (!known.has(db.category)) continue;
		const id = db.category as AccountDataCategoryId;
		counts[id] = (counts[id] ?? 0) + db.stores.reduce((n, s) => n + s.records.length, 0);
	}
	if (manifest.categories.includes("preferences")) {
		counts.preferences = Object.keys(manifest.localStorage ?? {}).filter(exportableLocalStorageKey).length;
	}
	return { manifest, binary, counts, serverRecords: importableServerRecords(manifest.server) };
}

/** Open the database, or make it with the file's stores when it is not here. */
function openForImport(exported: ExportedDatabase): Promise<IDBDatabase | null> {
	return openExisting(exported.name).then(
		(existing) =>
			existing ??
			new Promise<IDBDatabase | null>((resolve) => {
				let req: IDBOpenDBRequest;
				try {
					req = indexedDB.open(exported.name, Math.max(1, exported.version));
				} catch {
					resolve(null);
					return;
				}
				req.onupgradeneeded = () => {
					const db = req.result;
					for (const store of exported.stores) {
						if (db.objectStoreNames.contains(store.name)) continue;
						const made = db.createObjectStore(store.name, {
							keyPath: store.keyPath ?? undefined,
							autoIncrement: store.autoIncrement,
						});
						for (const index of store.indexes) {
							made.createIndex(index.name, index.keyPath, { unique: index.unique, multiEntry: index.multiEntry });
						}
					}
				};
				req.onsuccess = () => resolve(letGoOnVersionChange(req.result));
				req.onerror = (event) => {
					event.preventDefault();
					resolve(null);
				};
			}),
	);
}

export interface ImportReport {
	/** Rows (and preferences) written, by group. */
	imported: Partial<Record<AccountDataCategoryId, number>>;
	/** Rows this browser refused. */
	failed: number;
	/** "database / store" this browser's copy of the editor does not have. */
	skippedStores: string[];
	/** The server records written back to the account, when that was asked. */
	server?: ServerImportReport;
	/** Why the server records were not written: nobody signed in, or the server failed. */
	serverError?: "signedOut" | "failed";
}

/** Rows written per transaction: a few hundred at most, so no one transaction holds a library. */
const BATCH = 200;

export async function importAccountData(
	preview: AccountDataPreview,
	categories: AccountDataCategoryId[],
	onProgress?: ImportProgress,
	opts: { server?: boolean } = {},
): Promise<ImportReport> {
	const { manifest, binary } = preview;
	const report: ImportReport = { imported: {}, failed: 0, skippedStores: [] };
	const add = (id: AccountDataCategoryId, n: number) => {
		report.imported[id] = (report.imported[id] ?? 0) + n;
	};

	for (const exported of manifest.databases) {
		const id = exported.category as AccountDataCategoryId;
		if (!categories.includes(id)) continue;
		onProgress?.({ category: id, database: exported.name });
		const db = await openForImport(exported);
		if (!db) {
			report.failed += exported.stores.reduce((n, s) => n + s.records.length, 0);
			continue;
		}
		try {
			for (const store of exported.stores) {
				if (!db.objectStoreNames.contains(store.name)) {
					report.skippedStores.push(`${exported.name} / ${store.name}`);
					continue;
				}
				const inline = db.transaction(store.name, "readonly").objectStore(store.name).keyPath !== null;
				for (let start = 0; start < store.records.length; start += BATCH) {
					const batch = store.records.slice(start, start + BATCH);
					// Decode first: reading bytes back is async, and a transaction closes when it waits.
					const rows: { key?: IDBValidKey; value: unknown }[] = [];
					for (const record of batch) {
						try {
							rows.push({
								key: record.k === undefined ? undefined : ((await decodeValue(record.k as Encoded, binary)) as IDBValidKey),
								value: await decodeValue(record.v, binary),
							});
						} catch {
							report.failed++;
						}
					}
					const written = await writeRows(db, store.name, inline, rows);
					add(id, written);
					report.failed += rows.length - written;
				}
			}
		} finally {
			db.close();
		}
	}

	if (categories.includes("preferences") && typeof localStorage !== "undefined") {
		let n = 0;
		for (const [key, value] of Object.entries(manifest.localStorage ?? {})) {
			if (!exportableLocalStorageKey(key) || typeof value !== "string") continue;
			try {
				// The template list merges with this browser's instead of replacing it (catalog.ts).
				localStorage.setItem(key, importedLocalStorageValue(key, localStorage.getItem(key), value));
				n++;
			} catch {
				report.failed++;
			}
		}
		add("preferences", n);
	}

	if (opts.server && manifest.server && preview.serverRecords > 0) {
		try {
			report.server = await importServerData(manifest.server, binary, (section) => onProgress?.({ server: section }));
		} catch (err) {
			console.error("[AccountData] writing the server records failed:", err);
			report.serverError = err instanceof ServerImportSignedOutError ? "signedOut" : "failed";
		}
	}
	return report;
}

/** Put the rows in one transaction; on a refusal, one at a time so the good ones still land. */
async function writeRows(db: IDBDatabase, storeName: string, inline: boolean, rows: { key?: IDBValidKey; value: unknown }[]): Promise<number> {
	if (rows.length === 0) return 0;
	const put = (store: IDBObjectStore, row: { key?: IDBValidKey; value: unknown }) =>
		inline || row.key === undefined ? store.put(row.value) : store.put(row.value, row.key);
	try {
		const tx = db.transaction(storeName, "readwrite");
		const store = tx.objectStore(storeName);
		for (const row of rows) put(store, row);
		await done(tx);
		return rows.length;
	} catch {
		let written = 0;
		for (const row of rows) {
			try {
				const tx = db.transaction(storeName, "readwrite");
				put(tx.objectStore(storeName), row);
				await done(tx);
				written++;
			} catch {
				// Counted as failed by the caller.
			}
		}
		return written;
	}
}

export function categoriesWithData(counts: Partial<Record<AccountDataCategoryId, number>>): AccountDataCategory[] {
	return ACCOUNT_DATA_CATEGORIES.filter((c) => (counts[c.id] ?? 0) > 0);
}
