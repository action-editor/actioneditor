"use client";

/**
 * A guest's avatars (and so the Claude artifact's, and the desktop app's
 * bundled copy's): kept in this browser, in the same shape as an account's
 * (stores/avatars-store.ts `AvatarPublic`), so the Avatars list shows both
 * alike. Their pictures and videos are blobs in the media store, named
 * `local://<id>`, filed under one project id of their own so no template's
 * cleanup or orphan sweep frees them (stores/project-store/helpers.ts and
 * services/guest-library-keep.ts ask about them).
 *
 * An avatar moves between browsers, the artifact and an account as a zip
 * (services/avatar-zip.ts).
 */

import { localMediaIdOf, localMediaUrl } from "@/lib/editor/session";
import type { AvatarMediaRef } from "@/lib/avatar/types";
import type { AvatarPublic } from "../stores/avatars-store";
import { deleteMediaBlob, loadProjectMedia, saveMediaBlob } from "./media-storage";

/** The media store's project id for avatar pictures and videos. Never a template id. */
export const AVATAR_MEDIA_PROJECT = "local-avatars";

/** Prefix of an avatar kept in this browser. */
export const LOCAL_AVATAR_PREFIX = "lavatar_";

export function isLocalAvatarId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_AVATAR_PREFIX);
}

const DB_NAME = "ec-local-avatars";
const STORE = "avatars";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => {
			if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => {
			dbPromise = null;
			reject(req.error ?? new Error("Could not open the avatars store"));
		};
	});
	return dbPromise;
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				const tx = db.transaction(STORE, mode);
				const req = fn(tx.objectStore(STORE));
				tx.oncomplete = () => resolve(req.result);
				tx.onerror = () => reject(tx.error ?? req.error ?? new Error("Avatars store error"));
				tx.onabort = () => reject(tx.error ?? new Error("Avatars store aborted"));
			}),
	);
}

function newId(prefix: string): string {
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `${prefix}${rand}`;
}

/** Newest first. */
export async function listLocalAvatars(): Promise<AvatarPublic[]> {
	const rows = await run<AvatarPublic[]>("readonly", (s) => s.getAll());
	return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Keep a picture or video of an avatar in this browser; its `local://` address. */
export async function saveAvatarMedia(blob: Blob): Promise<string> {
	const id = newId("avm_");
	await saveMediaBlob(AVATAR_MEDIA_PROJECT, id, blob, {
		duration: 0,
		width: 0,
		height: 0,
		frameRate: 0,
		codec: "",
		sampleRate: 0,
		channels: 0,
		fileSize: blob.size,
	});
	return localMediaUrl(id);
}

export type LocalAvatarInput = {
	name: string;
	subjectKind: "ai" | "human";
	bio?: string | null;
	interests?: string | null;
	generationPrompts?: string[];
	/** With their Looks library tags. */
	images: AvatarMediaRef[];
	clips: Array<{ url: string; name?: string | null; look?: Partial<AvatarMediaRef> | null }>;
};

/** Create (no `id`) or replace an avatar. Pictures or videos it no longer names are freed. */
export async function saveLocalAvatar(input: LocalAvatarInput, id?: string): Promise<AvatarPublic> {
	const now = new Date().toISOString();
	const before = id ? await run<AvatarPublic | undefined>("readonly", (s) => s.get(id)) : undefined;
	const row: AvatarPublic = {
		id: before?.id ?? newId(LOCAL_AVATAR_PREFIX),
		name: input.name.trim() || "Avatar",
		subjectKind: input.subjectKind,
		sourceImages: input.images.map((i) => ({ origin: "upload" as const, ...i })),
		generationPrompts: input.generationPrompts ?? before?.generationPrompts ?? [],
		platforms: [],
		voiceId: null,
		voiceSampleUrls: [],
		interests: input.interests ?? null,
		bio: input.bio ?? null,
		shared: false,
		role: "owner",
		clips: input.clips.map((c) => ({
			id: before?.clips.find((b) => b.url === c.url)?.id ?? newId("lclip_"),
			kind: "source",
			url: c.url,
			name: c.name ?? null,
			look: c.look ?? null,
			posts: [],
		})),
		createdAt: before?.createdAt ?? now,
		updatedAt: now,
	};
	await run("readwrite", (s) => s.put(row));
	if (before) await freeMediaNoLongerNamed(before, row);
	return row;
}

function mediaIdsOf(a: AvatarPublic): string[] {
	return [...a.sourceImages.map((i) => i.url), ...a.clips.map((c) => c.url)]
		.map((u) => localMediaIdOf(u))
		.filter((id): id is string => !!id);
}

async function freeMediaNoLongerNamed(before: AvatarPublic, after: AvatarPublic | null): Promise<void> {
	const keep = new Set(after ? mediaIdsOf(after) : []);
	for (const id of mediaIdsOf(before)) {
		if (!keep.has(id)) await deleteMediaBlob(id).catch(() => undefined);
	}
}

export async function deleteLocalAvatar(id: string): Promise<void> {
	const before = await run<AvatarPublic | undefined>("readonly", (s) => s.get(id));
	await run("readwrite", (s) => s.delete(id));
	if (before) await freeMediaNoLongerNamed(before, null);
}

/** Every avatar picture or video kept in this browser. Null when the store cannot be read: then none may be freed. */
export async function avatarMediaBlobIds(): Promise<string[] | null> {
	try {
		return (await loadProjectMedia(AVATAR_MEDIA_PROJECT)).map((r) => r.id);
	} catch {
		return null;
	}
}
