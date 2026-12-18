/**
 * "Save as my graphic": the clips a person selected become a user kind
 * (lib/template/components/user-kinds.ts). A signed-in account stores it
 * through the `template_component_put` server tool; a guest keeps it in this
 * browser in IndexedDB under `GUEST_GRAPHICS_STORE_KEY`, with localStorage as
 * the fallback when IndexedDB is unavailable (private windows, blocked site
 * data).
 */

import { getEditorHost } from "@/packages/editor-host";
import {
	GUEST_GRAPHICS_STORE_KEY,
	inferUserKind,
	type UserGraphicKind,
	type UserKindClipInput,
} from "@/lib/template/components/user-kinds";
import { getClipMotion } from "./apply-motion";

// ─── guest store ─────────────────────────────────────────────────────────────

const STORE = "kinds";

function openGuestDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		if (typeof indexedDB === "undefined") {
			reject(new Error("IndexedDB unavailable"));
			return;
		}
		const req = indexedDB.open(GUEST_GRAPHICS_STORE_KEY, 1);
		req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
		req.onsuccess = () => resolve(req.result);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "slug" });
		};
	});
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
	});
}

function readLocal(): UserGraphicKind[] {
	try {
		const raw = localStorage.getItem(GUEST_GRAPHICS_STORE_KEY);
		const parsed = raw ? (JSON.parse(raw) as unknown) : [];
		return Array.isArray(parsed) ? (parsed as UserGraphicKind[]) : [];
	} catch {
		return [];
	}
}

function writeLocal(kinds: UserGraphicKind[]): void {
	try {
		localStorage.setItem(GUEST_GRAPHICS_STORE_KEY, JSON.stringify(kinds));
	} catch {}
}

export async function listGuestGraphicKinds(): Promise<UserGraphicKind[]> {
	try {
		const db = await openGuestDb();
		const rows = await idbRequest(db.transaction(STORE, "readonly").objectStore(STORE).getAll());
		db.close();
		return (rows as UserGraphicKind[]).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
	} catch {
		return readLocal();
	}
}

export async function putGuestGraphicKind(kind: UserGraphicKind): Promise<void> {
	try {
		const db = await openGuestDb();
		await idbRequest(db.transaction(STORE, "readwrite").objectStore(STORE).put(kind));
		db.close();
	} catch {
		const rest = readLocal().filter((k) => k.slug !== kind.slug);
		writeLocal([kind, ...rest]);
	}
}

export async function deleteGuestGraphicKind(slug: string): Promise<void> {
	try {
		const db = await openGuestDb();
		await idbRequest(db.transaction(STORE, "readwrite").objectStore(STORE).delete(slug));
		db.close();
	} catch {
		writeLocal(readLocal().filter((k) => k.slug !== slug));
	}
}

// ─── reading the selection ───────────────────────────────────────────────────

const TRACK_KIND: Record<string, string> = {
	video: "video",
	image: "image",
	audio: "sound",
	graphics: "graphic",
	presenter: "video",
	scene3d: "graphic",
	object3d: "graphic",
	background: "image",
};

/** Describe the selected clips the way `inferUserKind` wants them. */
export async function describeClipsForKind(clipIds: string[]): Promise<UserKindClipInput[]> {
	const { useProjectStore } = await import("../../stores/project-store");
	const state = useProjectStore.getState();
	const project = state.project;
	const wanted = new Set(clipIds);
	const out: UserKindClipInput[] = [];
	const motionOf = (id: string) => {
		try {
			return getClipMotion(id);
		} catch {
			return null;
		}
	};
	for (const track of project.timeline.tracks) {
		for (const clip of track.clips ?? []) {
			if (!wanted.has(clip.id)) continue;
			const item = project.mediaLibrary?.items?.find((m) => m.id === clip.mediaId);
			out.push({
				id: clip.id,
				kind: TRACK_KIND[track.type] ?? "media",
				...(item?.originalUrl ? { src: item.originalUrl } : {}),
				motion: motionOf(clip.id),
				duration: clip.duration,
				offsetSec: clip.startTime,
			});
			wanted.delete(clip.id);
		}
	}
	if (wanted.size) {
		let textClips: Array<{ id: string; text: string; startTime: number; duration: number }> = [];
		try {
			textClips = state.getAllTextClips();
		} catch {
			textClips = project.textClips ?? [];
		}
		for (const clip of textClips) {
			if (!wanted.has(clip.id)) continue;
			out.push({
				id: clip.id,
				kind: "text",
				text: clip.text,
				motion: motionOf(clip.id),
				duration: clip.duration,
				offsetSec: clip.startTime,
			});
			wanted.delete(clip.id);
		}
	}
	if (wanted.size) throw new Error(`Clip(s) not found: ${[...wanted].join(", ")}`);
	return out;
}

function shortId(): string {
	try {
		return crypto.randomUUID().replace(/-/g, "").slice(0, 10);
	} catch {
		return Math.random().toString(36).slice(2, 12);
	}
}

/** Build the kind from the selection and store it where this session keeps its graphics. */
export async function saveUserGraphicKind(opts: {
	clipIds: string[];
	name: string;
	description?: string;
	preview?: string;
}): Promise<{ slug: string; kind: UserGraphicKind; where: "account" | "browser" }> {
	const clips = await describeClipsForKind(opts.clipIds);
	const kind = inferUserKind({
		clips,
		name: opts.name,
		id: shortId(),
		...(opts.description ? { description: opts.description } : {}),
		...(opts.preview ? { preview: opts.preview } : {}),
	});
	if (!getEditorHost().storage.account) {
		await putGuestGraphicKind(kind);
		return { slug: kind.slug, kind, where: "browser" };
	}
	const res = await fetch("/api/mcp/invoke", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ tool: "template_component_put", args: { kind } }),
	});
	const body = (await res.json().catch(() => null)) as { error?: string; result?: { kind?: UserGraphicKind } } | null;
	if (!res.ok) throw new Error(body?.error || `Saving the graphic failed (${res.status})`);
	return { slug: kind.slug, kind: body?.result?.kind ?? kind, where: "account" };
}
