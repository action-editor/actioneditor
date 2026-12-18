/**
 * Director conversations kept in this browser, for a guest and for the Claude
 * artifact (which runs as one): IndexedDB `openreel-local-director-chats`.
 * The same shape an account keeps in `ai_director_chats`
 * (lib/ai-director/hub-chats.ts); nothing here goes to the server.
 */

import {
	type DirectorChat,
	type DirectorChatMessage,
	type DirectorChatState,
	type DirectorChatSummary,
	readDirectorChatMessages,
	readDirectorChatState,
} from "@/lib/ai-director/hub-chats";

const DB_NAME = "openreel-local-director-chats";
const DB_VERSION = 1;
const STORE = "chats";
/** The newest this many are kept; older ones are removed on save. */
const MAX_CHATS = 100;

interface LocalDirectorChatRow {
	id: string;
	title: string;
	messages: DirectorChatMessage[];
	state: DirectorChatState;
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
			if (!db.objectStoreNames.contains(STORE)) {
				db.createObjectStore(STORE, { keyPath: "id" }).createIndex("updatedAt", "updatedAt");
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
		request.onblocked = () => resolve(null);
	});
	return dbPromise;
}

function run<T>(
	mode: IDBTransactionMode,
	op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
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
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `ldchat_${rand}`;
}

async function allRows(): Promise<LocalDirectorChatRow[]> {
	const rows = (await run<LocalDirectorChatRow[]>("readonly", (s) => s.getAll())) ?? [];
	return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Newest first. */
export async function listLocalDirectorChats(): Promise<DirectorChatSummary[]> {
	return (await allRows()).map((row) => ({
		id: row.id,
		title: row.title,
		updatedAt: new Date(row.updatedAt).toISOString(),
	}));
}

export async function loadLocalDirectorChat(id: string): Promise<DirectorChat | null> {
	const row = await run<LocalDirectorChatRow | undefined>("readonly", (s) => s.get(id));
	if (!row) return null;
	const state = readDirectorChatState(row.state);
	if (!state) return null;
	return {
		id: row.id,
		title: row.title,
		updatedAt: new Date(row.updatedAt).toISOString(),
		messages: readDirectorChatMessages(row.messages),
		state,
	};
}

/** Create (no id) or replace the chat; returns its id, or null when this browser cannot keep it. */
export async function saveLocalDirectorChat(chat: {
	id: string | null;
	title: string;
	messages: DirectorChatMessage[];
	state: DirectorChatState;
}): Promise<string | null> {
	const now = Date.now();
	const existing = chat.id
		? await run<LocalDirectorChatRow | undefined>("readonly", (s) => s.get(chat.id as string))
		: null;
	const row: LocalDirectorChatRow = {
		id: chat.id ?? newId(),
		title: chat.title,
		messages: chat.messages,
		state: chat.state,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	};
	const ok = await run("readwrite", (s) => s.put(row));
	if (ok === null) return null;
	if (!existing) {
		const rows = await allRows();
		for (const old of rows.slice(MAX_CHATS)) {
			await run("readwrite", (s) => s.delete(old.id));
		}
	}
	return row.id;
}

export async function deleteLocalDirectorChat(id: string): Promise<void> {
	await run("readwrite", (s) => s.delete(id));
}
