/**
 * What was changed in the editor and is not saved yet, kept in this browser.
 *
 * The editor saves a few seconds after each change, and when its page is left
 * (services/auto-save.ts). That leaves what no save reaches: a page that
 * closes, reloads or breaks before the save is through, a save that keeps
 * failing (no connection, signed out), a template that is not saved by itself
 * (a built-in, somebody else's). Until 2027-01 whatever was changed since the
 * last save was gone then, up to a minute of work.
 *
 * So a copy of the edit, as a save would write it, waits here until a save has
 * it all, and is offered when the project is opened again
 * (use-unsaved-copy.ts beside editor-host.tsx). One copy for each opening of a
 * project. An opening holds a Web Lock while it lasts: a copy whose opening
 * still goes on is that tab's own business, and nobody else is asked about it.
 *
 * A file that is only in this browser is named in the copy by the blob it is
 * kept under (`local://`), and the sweep of unused blobs leaves those alone
 * (stores/project-store/helpers.ts). Nothing here talks to a server.
 */

import { type HeldLock, browserLocks, hold } from "@/lib/browser-ai/shared-models/locks";
import { isLocalTemplateId } from "@/lib/editor/session";
import { blobIdsInText } from "./local-projects";

const DB_NAME = "openreel-unsaved";
const DB_VERSION = 1;
const STORE = "copies";
const LOCK_PREFIX = "actioneditor:unsaved:";
/** A copy nobody came back for. */
const KEPT_FOR_MS = 30 * 24 * 60 * 60_000;

/** The saved project as the tab had it when it copied what it changed. */
export interface SavedBase {
	/** The row's `updated_at`. */
	version: string;
	/** Fingerprint of the row's edit (lib/template/sync.ts). */
	print: string;
	/** The undo steps the tab had from the row (`historyBaseFor`). */
	history: string[] | null;
}

/** A save on its way: what it writes, and the auto-save hash of the project it was made from. */
export interface SentSave {
	/** Print of its edit but for the undo steps (`contentFingerprint`), which the route adds to. */
	content: string;
	/** "" when the save leaves something out (a file not uploaded yet), so that it never counts as having it all. */
	hash: string;
}

export interface UnsavedCopy {
	id: string;
	/** The template that was open. */
	projectId: string;
	name: string;
	/** By this computer's clock. */
	savedAt: number;
	/** The opening of the project it was made in. */
	opening: string;
	/** Whose changes, for an account's template; null for a project of this device. */
	userId: string | null;
	/** The edit's JSON. */
	edit: string;
	/** Auto-save's hash of the project it was made from. */
	hash: string;
	/** The blobs of this browser the edit names. */
	blobs: string[];
	base: SavedBase | null;
	sent: SentSave | null;
}

// ── The database ────────────────────────────────────────────────────────

let db: IDBDatabase | null = null;
let connecting: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
	connecting ??= new Promise((resolve) => {
		const failed = () => {
			connecting = null;
			resolve(null);
		};
		try {
			const request = indexedDB.open(DB_NAME, DB_VERSION);
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains(STORE)) {
					request.result.createObjectStore(STORE, { keyPath: "id" });
				}
			};
			request.onsuccess = () => {
				db = request.result;
				// Closed by the browser, or for a newer version of the site in another tab: opened again when needed.
				const closed = () => {
					db?.close();
					db = null;
					connecting = null;
				};
				db.onclose = closed;
				db.onversionchange = closed;
				resolve(db);
			};
			request.onerror = failed;
			request.onblocked = failed;
		} catch {
			// No IndexedDB here (a sandboxed frame, a private window that refuses it).
			failed();
		}
	});
	return connecting;
}

/** Ask the store for something on the open connection, in this step. Null when it could not be asked. */
function ask<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): IDBRequest<T> | null {
	if (!db) return null;
	try {
		const tx = db.transaction(STORE, mode);
		const request = op(tx.objectStore(STORE));
		// Sent off now: a page that closes does not live to see its transaction end by itself.
		if (mode === "readwrite") tx.commit?.();
		return request;
	} catch {
		return null;
	}
}

async function run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
	await openDb();
	return new Promise((resolve) => {
		const request = ask(mode, op);
		if (!request) {
			resolve(null);
			return;
		}
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
	});
}

/** Every copy, the forgotten ones taken out. Null when they cannot be read. */
async function allCopies(): Promise<UnsavedCopy[] | null> {
	if (typeof indexedDB === "undefined") return [];
	const rows = await run<UnsavedCopy[]>("readonly", (s) => s.getAll());
	if (!rows) return null;
	const expired = new Set(rows.filter((row) => Date.now() - row.savedAt > KEPT_FOR_MS));
	for (const row of expired) void deleteUnsavedCopy(row.id);
	return rows.filter((row) => !expired.has(row));
}

// ── Making one ──────────────────────────────────────────────────────────

/** The copy of one opening of a project. */
export interface OpenCopy {
	readonly opening: string;
	/** Whether a copy can be written in this step. Connects again when the browser has closed the database. */
	ready(): boolean;
	/** The hash the copy stands at; null while there is none. */
	hash(): string | null;
	/** The blobs the copy names. */
	blobs(): readonly string[];
	/** Write the copy in this step: the page may be closing. False when it could not. */
	write(made: { name: string; edit: unknown; hash: string; base: SavedBase | null }): boolean;
	/** A save of the project over `base` goes out. Should it arrive after this page is gone, the next opening knows it by this. */
	sending(save: SentSave, base: SavedBase | null): void;
	/** The saved project has it all: there is nothing left to offer. */
	done(): void;
	/** The project is not open here any more. Its copy stays, for the next opening. */
	close(): void;
}

function newOpeningId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Keep the unsaved changes of a project from here on, until `close()`. */
export function openUnsavedCopy(project: { id: string; userId: string | null }): OpenCopy {
	const openingId = newOpeningId();
	const userId = isLocalTemplateId(project.id) ? null : project.userId;
	let copy: UnsavedCopy | null = null;
	let sent: SentSave | null = null;
	let closed = false;
	const locks = browserLocks();
	const lock: Promise<HeldLock | null> = locks
		? hold(locks, `${LOCK_PREFIX}${openingId}`).catch(() => null)
		: Promise.resolve(null);
	void openDb();

	const put = (next: UnsavedCopy): boolean => {
		const request = ask("readwrite", (s) => s.put(next));
		if (!request) return false;
		request.onerror = () => console.warn("[unsaved-copy] the copy of the unsaved changes could not be kept:", request.error);
		copy = next;
		return true;
	};

	return {
		opening: openingId,
		ready() {
			if (!db) void openDb();
			return !closed && db !== null;
		},
		hash: () => copy?.hash ?? null,
		blobs: () => copy?.blobs ?? [],
		write({ name, edit, hash, base }) {
			if (closed) return false;
			const text = JSON.stringify(edit);
			return put({
				id: `${project.id}:${openingId}`,
				projectId: project.id,
				name,
				savedAt: Date.now(),
				opening: openingId,
				userId,
				edit: text,
				hash,
				blobs: [...new Set(blobIdsInText(text))],
				base,
				sent,
			});
		},
		sending(save, base) {
			sent = save;
			if (copy) put({ ...copy, base, sent });
		},
		done() {
			sent = null;
			if (!copy) return;
			const { id } = copy;
			copy = null;
			void deleteUnsavedCopy(id);
		},
		close() {
			closed = true;
			void lock.then((held) => held?.release());
		},
	};
}

// ── Finding one ─────────────────────────────────────────────────────────

/** The openings that still go on, in any tab. None where the browser has no Web Locks. */
async function openingsGoingOn(): Promise<Set<string>> {
	try {
		const { held = [] } = (await browserLocks()?.query()) ?? {};
		return new Set(
			held.flatMap(({ name }) => (name?.startsWith(LOCK_PREFIX) ? [name.slice(LOCK_PREFIX.length)] : [])),
		);
	} catch {
		return new Set();
	}
}

async function leftBehind(wanted: (copy: UnsavedCopy) => boolean): Promise<UnsavedCopy[]> {
	const copies = ((await allCopies()) ?? []).filter(wanted);
	if (copies.length === 0) return [];
	const goingOn = await openingsGoingOn();
	return copies.filter((copy) => !goingOn.has(copy.opening)).sort((a, b) => b.savedAt - a.savedAt);
}

/**
 * The copies of this project that their openings left behind, newest first.
 * Only the person's own: another account on this computer is not shown them.
 * `besides`: the caller's own opening.
 */
export function unsavedCopiesOf(
	projectId: string,
	opts: { userId?: string | null; besides?: string } = {},
): Promise<UnsavedCopy[]> {
	return leftBehind(
		(copy) =>
			copy.projectId === projectId &&
			copy.opening !== opts.besides &&
			(copy.userId === null || copy.userId === (opts.userId ?? null)),
	);
}

/** The newest left behind among the projects kept on this device: what a guest was last busy with, saved or not. */
export async function unsavedCopyOnThisDevice(): Promise<UnsavedCopy | null> {
	return (await leftBehind((copy) => isLocalTemplateId(copy.projectId)))[0] ?? null;
}

export async function deleteUnsavedCopy(id: string): Promise<void> {
	await run("readwrite", (s) => s.delete(id));
}

/** The project is deleted, and what was not saved of it with it. */
export async function forgetUnsavedCopies(projectId: string): Promise<void> {
	for (const copy of (await allCopies()) ?? []) {
		if (copy.projectId === projectId) await deleteUnsavedCopy(copy.id);
	}
}

/** The blobs the copies name, which a sweep must leave. Null when they cannot be read: then any blob may be one. */
export async function unsavedCopyBlobIds(): Promise<Set<string> | null> {
	const copies = await allCopies();
	return copies && new Set(copies.flatMap((copy) => copy.blobs));
}

// ── What to do with it ──────────────────────────────────────────────────

/** The project as it is saved now. */
export interface SavedNow {
	/** Fingerprint of its edit. */
	print: string;
	/** The same without the undo steps (`contentFingerprint`). "" when it is not known. */
	content: string;
	/** When, for a project of this device: by the clock the copies are dated with. */
	at?: number;
}

/**
 * - `saved`: the saved project has all of it. Nothing to offer.
 * - `offer`: the project still is what the changes were made on.
 * - `moved-on`: it was saved again since, here in another tab or elsewhere.
 */
export function decideOnUnsavedCopy(
	copy: Pick<UnsavedCopy, "savedAt" | "hash" | "base" | "sent">,
	/** Print of the copy's edit but for its undo steps. */
	content: string,
	/** Null for a project that was never saved. */
	saved: SavedNow | null,
): "saved" | "offer" | "moved-on" {
	if (!saved) return "offer";
	if (saved.content) {
		if (saved.content === content) return "saved";
		// A save was on its way when the page went, and it arrived.
		if (saved.content === copy.sent?.content) return copy.sent.hash === copy.hash ? "saved" : "offer";
	}
	if (copy.base) return saved.print === copy.base.print ? "offer" : "moved-on";
	return saved.at !== undefined && saved.at > copy.savedAt ? "moved-on" : "offer";
}
