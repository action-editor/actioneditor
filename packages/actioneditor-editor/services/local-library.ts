"use client";

/**
 * Sets and library objects kept in this browser: a
 * guest's always (and so the Claude artifact's and the desktop app's bundled copy's), and a
 * signed-in person's when they choose "Keep on this computer". Same shape as an account's
 * (stores/sets-store.ts `SetPublic`, stores/objects-store.ts `ObjectPublic`), so the panels show
 * both alike; their photos and models are blobs in the media store, named `local://<id>`, as guest
 * avatars' are (services/local-avatars.ts). A set kept here has no buyer tour link and no sharing:
 * both are pages our server serves.
 *
 * {@link libraryFetch} answers the set and object routes here for those, by the same rules
 * (lib/sets/graph.ts), so the panels call one function either way.
 */

import { localMediaIdOf, localMediaUrl } from "@/lib/editor/session";
import {
	addDoorPortal,
	addElevator,
	addRoom,
	addStairwell,
	canStartGenerate,
	cuboidBakeSpec,
	deleteRoom,
	markRoomGenerating,
	mergeFilledPhotos,
	SetGraphError,
	updateRoom,
} from "@/lib/sets/graph";
import { filedModel, mergeObjectMedia, splitObjectMedia } from "@/lib/object/models";
import { parseSetGraph, withLocalSetMedia } from "@/lib/sets/parse";
import { isRoomKind, isSetWall, type SetGraph, type SetPhoto, type Vec3 } from "@/lib/sets/types";
import { getEditorHost } from "@/packages/editor-host";
import type { ObjectPublic } from "../stores/objects-store";
import type { SetPublic } from "../stores/sets-store";
import { deleteMediaBlob, loadMediaBlob, saveMediaBlob } from "./media-storage";

export const LOCAL_SET_PREFIX = "lset_";
export const LOCAL_OBJECT_PREFIX = "lobject_";
/** The media store's project id for set and object files. Never a template id. */
export const LIBRARY_MEDIA_PROJECT = "local-library";

export function isLocalSetId(id: unknown): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_SET_PREFIX);
}
export function isLocalObjectId(id: unknown): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_OBJECT_PREFIX);
}

const DB_NAME = "ec-local-library";
type StoreName = "sets" | "objects";
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => {
			for (const name of ["sets", "objects"]) {
				if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: "id" });
			}
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => {
			dbPromise = null;
			reject(req.error ?? new Error("Could not open the library on this computer"));
		};
	});
	return dbPromise;
}

function run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				const tx = db.transaction(store, mode);
				const req = fn(tx.objectStore(store));
				tx.oncomplete = () => resolve(req.result);
				tx.onerror = () => reject(tx.error ?? req.error ?? new Error("Library store error"));
				tx.onabort = () => reject(tx.error ?? new Error("Library store aborted"));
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

// ── Files ────────────────────────────────────────────────────────────────────

/** Keeps a photo, video or model of a set or object in this browser; its `local://` address. */
export async function saveLibraryMedia(blob: Blob): Promise<string> {
	const id = newId("lib_");
	await saveMediaBlob(LIBRARY_MEDIA_PROJECT, id, blob, {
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

/** A `local://` file's bytes, or null when it is not in this browser. */
export async function loadLibraryMedia(url: string): Promise<Blob | null> {
	const id = localMediaIdOf(url);
	return id ? loadMediaBlob(id).catch(() => null) : null;
}

function mediaIdsIn(value: unknown, out: Set<string> = new Set()): Set<string> {
	if (typeof value === "string") {
		const id = localMediaIdOf(value);
		if (id) out.add(id);
	} else if (Array.isArray(value)) {
		for (const v of value) mediaIdsIn(v, out);
	} else if (value && typeof value === "object") {
		for (const v of Object.values(value)) mediaIdsIn(v, out);
	}
	return out;
}

async function freeMediaNoLongerNamed(before: unknown, after: unknown): Promise<void> {
	const keep = mediaIdsIn(after);
	for (const id of mediaIdsIn(before)) {
		if (!keep.has(id)) await deleteMediaBlob(id).catch(() => undefined);
	}
}

// ── Sets ─────────────────────────────────────────────────────────────────────

export async function listLocalSets(): Promise<SetPublic[]> {
	const rows = await run<SetPublic[]>("sets", "readonly", (s) => s.getAll());
	return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function getLocalSet(id: string): Promise<SetPublic | null> {
	return (await run<SetPublic | undefined>("sets", "readonly", (s) => s.get(id))) ?? null;
}

async function putSet(before: SetPublic | null, row: SetPublic): Promise<SetPublic> {
	await run("sets", "readwrite", (s) => s.put(row));
	if (before) await freeMediaNoLongerNamed(before, row);
	return row;
}

function cleanGraph(rooms: unknown, placements: unknown): SetGraph {
	return withLocalSetMedia(() => parseSetGraph(rooms, placements));
}

function withGraph(set: SetPublic, graph: SetGraph, extra: Partial<SetPublic> = {}): SetPublic {
	const clean = cleanGraph(graph.rooms, graph.placements);
	return { ...set, ...extra, rooms: clean.rooms, placements: clean.placements, updatedAt: new Date().toISOString() };
}

function localUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const url = raw.trim();
	return /^local:\/\/[A-Za-z0-9_-]+$/.test(url) || /^https:\/\//.test(url) ? url : null;
}

async function createLocalSet(body: Record<string, unknown>): Promise<SetPublic> {
	const name = typeof body.name === "string" ? body.name.trim() : "";
	if (!name) throw new LocalLibraryError("name is required", 400);
	const graph = cleanGraph(body.rooms, body.placements);
	const now = new Date().toISOString();
	return putSet(null, {
		id: newId(LOCAL_SET_PREFIX),
		name,
		coverUrl: localUrl(body.coverUrl),
		rooms: graph.rooms,
		placements: graph.placements,
		walkerAvatarId: typeof body.walkerAvatarId === "string" ? body.walkerAvatarId.trim() || null : null,
		startRoomId: typeof body.startRoomId === "string" ? body.startRoomId : (graph.rooms[0]?.id ?? null),
		tourEnabled: false,
		generatingRoomIds: [],
		shared: false,
		role: "owner",
		createdAt: now,
		updatedAt: now,
	});
}

async function patchLocalSet(set: SetPublic, body: Record<string, unknown>): Promise<SetPublic> {
	const extra: Partial<SetPublic> = {};
	if (typeof body.name === "string" && body.name.trim()) extra.name = body.name.trim();
	if (typeof body.coverUrl === "string" || body.coverUrl === null) extra.coverUrl = localUrl(body.coverUrl);
	if (typeof body.walkerAvatarId === "string" || body.walkerAvatarId === null) {
		extra.walkerAvatarId = typeof body.walkerAvatarId === "string" ? body.walkerAvatarId.trim() || null : null;
	}
	if (typeof body.startRoomId === "string" || body.startRoomId === null) {
		extra.startRoomId = typeof body.startRoomId === "string" ? body.startRoomId : null;
	}
	if (body.tourEnabled === true) throw new LocalLibraryError("A set kept on this computer has no buyer tour: the tour is a page our site serves.", 400);
	const graph = {
		rooms: body.rooms !== undefined ? body.rooms : set.rooms,
		placements: body.placements !== undefined ? body.placements : set.placements,
	} as SetGraph;
	return putSet(set, withGraph(set, graph, extra));
}

function vec3Patch(raw: unknown): Partial<Vec3> | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	const next: Partial<Vec3> = {};
	if (typeof o.x === "number" && Number.isFinite(o.x)) next.x = o.x;
	if (typeof o.y === "number" && Number.isFinite(o.y)) next.y = o.y;
	if (typeof o.z === "number" && Number.isFinite(o.z)) next.z = o.z;
	return next.x !== undefined || next.y !== undefined || next.z !== undefined ? next : undefined;
}

/** The rooms route's POST, PATCH and DELETE (app/api/sets/[setId]/rooms/route.ts), on a set kept here. */
async function roomsOp(set: SetPublic, method: string, body: Record<string, unknown>, roomIdParam: string | null): Promise<SetPublic> {
	const graph: SetGraph = { rooms: set.rooms, placements: set.placements };
	const next = withLocalSetMedia((): SetGraph => {
		if (method === "DELETE") {
			if (!roomIdParam) throw new LocalLibraryError("roomId is required", 400);
			return deleteRoom(graph, roomIdParam);
		}
		if (method === "PATCH") {
			const roomId = typeof body.roomId === "string" ? body.roomId : "";
			if (!roomId) throw new LocalLibraryError("roomId is required", 400);
			return updateRoom(graph, roomId, {
				name: typeof body.name === "string" ? body.name : undefined,
				storey: typeof body.storey === "number" ? body.storey : undefined,
				photos: Array.isArray(body.photos) ? (body.photos as never) : undefined,
				script: typeof body.script === "string" ? body.script : undefined,
				voiceId: typeof body.voiceId === "string" ? body.voiceId : undefined,
				sizeMeters: vec3Patch(body.sizeMeters),
			});
		}
		const op = typeof body.op === "string" ? body.op : "add";
		const fromRoomId = typeof body.fromRoomId === "string" ? body.fromRoomId : graph.rooms[0]?.id;
		const wall = isSetWall(body.wall) ? body.wall : undefined;
		if (op !== "add" && !fromRoomId) throw new LocalLibraryError("fromRoomId is required", 400);
		if (op === "door") {
			return addDoorPortal(graph, fromRoomId as string, {
				wall,
				u: typeof body.u === "number" ? body.u : undefined,
				v: typeof body.v === "number" ? body.v : undefined,
				name: typeof body.name === "string" ? body.name : undefined,
			}).graph;
		}
		if (op === "stairs") {
			return addStairwell(graph, fromRoomId as string, { wall, upStoreys: typeof body.upStoreys === "number" ? body.upStoreys : undefined }).graph;
		}
		if (op === "elevator") {
			return addElevator(graph, fromRoomId as string, {
				wall,
				storeys: Array.isArray(body.storeys) ? body.storeys.filter((n): n is number => typeof n === "number") : undefined,
			}).graph;
		}
		return addRoom(graph, {
			name: typeof body.name === "string" ? body.name : undefined,
			kind: isRoomKind(body.kind) ? body.kind : undefined,
			storey: typeof body.storey === "number" ? body.storey : undefined,
		}).graph;
	});
	return putSet(set, withGraph(set, next));
}

export const LOCAL_ROOM_NEEDS_HF =
	"A room kept on this computer is built on your Hugging Face: set Settings → Where work runs → Set rooms in 3D to My Hugging Face (connected in Settings → My GPU) and bake it again.";

/** The room route's tab steps (app/api/sets/[setId]/generate-room/route.ts), on a set kept here. */
async function roomGenerate(set: SetPublic, body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const roomId = typeof body.roomId === "string" ? body.roomId : "";
	const room = set.rooms.find((r) => r.id === roomId);
	if (!room) throw new LocalLibraryError("Room not found", 404);
	if (body.op === "tab") {
		if (!canStartGenerate(set.generatingRoomIds, roomId)) throw new LocalLibraryError("That room is already generating", 409);
		await putSet(set, { ...set, generatingRoomIds: markRoomGenerating(set.generatingRoomIds, roomId, true) });
		return { ok: true, status: "tab", room: withLocalSetMedia(() => cuboidBakeSpec(room)) };
	}
	if (body.op === "release") {
		await putSet(set, { ...set, generatingRoomIds: markRoomGenerating(set.generatingRoomIds, roomId, false) });
		return { ok: true };
	}
	if (body.op === "attach") {
		const glbUrl = typeof body.glbUrl === "string" ? body.glbUrl : "";
		if (!localMediaIdOf(glbUrl)) throw new LocalLibraryError("A set kept on this computer keeps its model on this computer.", 400);
		const photos = withLocalSetMedia(() => mergeFilledPhotos(room.photos, body.photos, body.startedWith)) as SetPhoto[];
		const rooms = set.rooms.map((r) => (r.id === roomId ? { ...r, glbUrl, photos } : r));
		const saved = await putSet(
			set,
			withGraph(set, { rooms, placements: set.placements }, { generatingRoomIds: markRoomGenerating(set.generatingRoomIds, roomId, false) }),
		);
		return { ok: true, glbUrl, usedBlender: true, set: saved };
	}
	throw new LocalLibraryError(LOCAL_ROOM_NEEDS_HF, 409);
}

// ── Objects ──────────────────────────────────────────────────────────────────

export async function listLocalObjects(): Promise<ObjectPublic[]> {
	const rows = await run<ObjectPublic[]>("objects", "readonly", (s) => s.getAll());
	return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function getLocalObject(id: string): Promise<ObjectPublic | null> {
	return (await run<ObjectPublic | undefined>("objects", "readonly", (s) => s.get(id))) ?? null;
}

async function putObject(before: ObjectPublic | null, row: ObjectPublic): Promise<ObjectPublic> {
	await run("objects", "readwrite", (s) => s.put(row));
	if (before) await freeMediaNoLongerNamed(before, row);
	return row;
}

function mediaList<T extends { url: string }>(raw: unknown): T[] {
	if (!Array.isArray(raw)) return [];
	const out: T[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const url = localUrl((item as { url?: unknown }).url);
		if (!url) continue;
		const o = item as Record<string, unknown>;
		out.push({
			url,
			...(typeof o.name === "string" ? { name: o.name } : {}),
			...(o.kind === "photo" || o.kind === "glb_frame" || o.kind === "model" ? { kind: o.kind } : {}),
		} as unknown as T);
	}
	return out;
}

function textOr(raw: unknown, fallback: string | null): string | null {
	if (typeof raw === "string") return raw.trim() || null;
	return raw === null ? null : fallback;
}

function objectFields(body: Record<string, unknown>, before: ObjectPublic | null): Omit<ObjectPublic, "id" | "createdAt" | "updatedAt" | "shared" | "role"> {
	const price = body.price === undefined ? (before?.price ?? null) : Number(body.price);
	return {
		name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : (before?.name ?? ""),
		photos: body.photos !== undefined ? mediaList(body.photos) : (before?.photos ?? []),
		videos: body.videos !== undefined ? mediaList(body.videos) : (before?.videos ?? []),
		modelUrl: body.modelUrl !== undefined ? localUrl(body.modelUrl) : (before?.modelUrl ?? null),
		generationPrompts: Array.isArray(body.generationPrompts)
			? body.generationPrompts.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
			: (before?.generationPrompts ?? []),
		platformName: textOr(body.platformName, before?.platformName ?? null),
		platformUrl: textOr(body.platformUrl, before?.platformUrl ?? null),
		price: price !== null && Number.isFinite(price) && price >= 0 ? price : null,
		salesDescription: textOr(body.salesDescription, before?.salesDescription ?? null),
	};
}

async function saveLocalObject(body: Record<string, unknown>, before: ObjectPublic | null): Promise<ObjectPublic> {
	const fields = objectFields(body, before);
	if (!fields.name) throw new LocalLibraryError("name is required", 400);
	const now = new Date().toISOString();
	return putObject(before, {
		id: before?.id ?? newId(LOCAL_OBJECT_PREFIX),
		...fields,
		shared: false,
		role: "owner",
		createdAt: before?.createdAt ?? now,
		updatedAt: now,
	});
}

/** The bake route's tab steps (app/api/objects/bake/route.ts), on an object kept here. */
async function objectBake(body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const objectId = typeof body.objectId === "string" ? body.objectId : "";
	const object = objectId ? await getLocalObject(objectId) : null;
	if (!object) throw new LocalLibraryError("Object not found", 404);
	if (body.op === "tab") {
		const sourceUrl = typeof body.sourceUrl === "string" && body.sourceUrl ? body.sourceUrl : object.modelUrl;
		if (!sourceUrl) throw new LocalLibraryError("This object has no 3D model to edit", 400);
		const asked = Array.isArray(body.ops) ? body.ops.filter((o): o is string => typeof o === "string") : [];
		const ops = asked.length ? asked : body.mode === "edit" ? ["reexport"] : ["recenter", "unitScale"];
		return { ok: true, objectId, name: object.name, sourceUrl, ops };
	}
	if (body.op === "attach") {
		const glbUrl = typeof body.glbUrl === "string" ? body.glbUrl : "";
		if (!localMediaIdOf(glbUrl)) throw new LocalLibraryError("An object kept on this computer keeps its model on this computer.", 400);
		// As on an account (objectPatchWithGeneratedMesh): the object's model stays, the baked one is added after it.
		const split = splitObjectMedia(object.photos, object.modelUrl);
		const models = split.models.some((m) => m.url === glbUrl) ? split.models : [...split.models, { url: glbUrl, name: "Generated mesh", kind: "model" as const }];
		const merged = mergeObjectMedia(split.stills, models);
		await putObject(object, { ...object, photos: merged.photos as ObjectPublic["photos"], modelUrl: merged.modelUrl, updatedAt: new Date().toISOString() });
		return { ok: true, objectId, glbUrl, ...filedModel(objectId, glbUrl, merged.modelUrl) };
	}
	throw new LocalLibraryError("op is one of: tab, attach", 400);
}

/**
 * The product model route's tab steps (app/api/objects/generate-mesh/route.ts), on an object kept
 * here: the model is made on the person's own Hugging Face (services/hf-studio-mesh.ts).
 */
async function objectMesh(body: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (body.op === "attach") return objectBake(body);
	const image = typeof body.imageUrl === "string" ? body.imageUrl.trim() : "";
	if (!image) throw new LocalLibraryError("imageUrl is required", 400);
	const objectId = typeof body.objectId === "string" ? body.objectId : "";
	const photo = { url: image, name: typeof body.photoName === "string" && body.photoName.trim() ? body.photoName.trim() : "Photo", kind: "photo" as const };
	let object = objectId ? await getLocalObject(objectId) : null;
	if (objectId && !object) throw new LocalLibraryError("Object not found", 404);
	if (!object) {
		const name = typeof body.name === "string" ? body.name.trim() : "";
		if (!name) throw new LocalLibraryError("Choose an object to save the 3D model to, or name a new one", 400);
		const stills = Array.isArray(body.photos) ? (body.photos as Array<{ url?: unknown }>).filter((p) => typeof p?.url === "string") : [];
		object = await saveLocalObject({ name, photos: stills.some((p) => p.url === image) ? stills : [photo, ...stills] }, null);
	} else if (!object.photos.some((p) => p.url === image)) {
		object = await putObject(object, { ...object, photos: [...object.photos, photo] as ObjectPublic["photos"], updatedAt: new Date().toISOString() });
	}
	return { ok: true, objectId: object.id, name: object.name, image, clearGlass: body.clearGlass === true };
}

// ── The routes ───────────────────────────────────────────────────────────────

export class LocalLibraryError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function bodyOf(init?: RequestInit): Record<string, unknown> {
	if (typeof init?.body !== "string") return {};
	try {
		const parsed = JSON.parse(init.body);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/** Whether this page has an account: without one, every set and object is kept here. */
function hasAccount(): boolean {
	try {
		return getEditorHost().libraries.account;
	} catch {
		return false;
	}
}

/**
 * `fetch` for the set and object routes. A guest's calls, and calls about a set or object kept here
 * (or a new one asked to be, `keepLocal: true`), are answered in this browser; anything else goes
 * to our server. An account's list is the server's with this browser's after it.
 */
export async function libraryFetch(input: string, init?: RequestInit, opts: { localOnly?: boolean } = {}): Promise<Response> {
	const url = new URL(input, "http://local");
	const method = (init?.method ?? "GET").toUpperCase();
	const parts = url.pathname.split("/").filter(Boolean); // ["api", "sets" | "objects", id?, sub?]
	const kind = parts[1];
	if (parts[0] !== "api" || (kind !== "sets" && kind !== "objects")) {
		if (opts.localOnly) return json({ error: "Not a set or object route" }, 404);
		return fetch(input, init);
	}
	// Local only: answered as for a guest, so nothing here reaches our server.
	const account = !opts.localOnly && hasAccount();
	const body = bodyOf(init);
	const id = parts[2] ? decodeURIComponent(parts[2]) : "";
	try {
		if (kind === "sets") {
			if (!id) {
				if (method === "GET") {
					const local = await listLocalSets();
					if (!account) return json({ sets: local, count: local.length });
					const res = await fetch(input, init);
					const server = (await res.json().catch(() => ({}))) as { sets?: SetPublic[]; error?: string };
					if (!res.ok) return json(server, res.status);
					const sets = [...(server.sets ?? []), ...local];
					return json({ sets, count: sets.length });
				}
				if (method === "POST" && (!account || body.keepLocal === true)) return json({ ok: true, set: await createLocalSet(body) });
				return fetch(input, init);
			}
			if (!isLocalSetId(id)) {
				if (!account) throw new LocalLibraryError("Set not found", 404);
				return fetch(input, init);
			}
			const set = await getLocalSet(id);
			if (!set) throw new LocalLibraryError("Set not found", 404);
			const sub = parts[3];
			if (!sub) {
				if (method === "GET") return json({ set });
				if (method === "PATCH") return json({ ok: true, set: await patchLocalSet(set, body) });
				if (method === "DELETE") {
					await run("sets", "readwrite", (s) => s.delete(id));
					await freeMediaNoLongerNamed(set, null);
					return json({ ok: true });
				}
			}
			if (sub === "rooms") return json({ ok: true, set: await roomsOp(set, method, body, url.searchParams.get("roomId")) });
			if (sub === "generate-room" && method === "POST") return json(await roomGenerate(set, body));
			throw new LocalLibraryError("A set kept on this computer has no tour or sharing: those are pages our site serves.", 400);
		}
		// objects
		if (id === "bake") {
			if (isLocalObjectId(body.objectId) || !account) return json(await objectBake(body));
			return fetch(input, init);
		}
		if (id === "generate-mesh") {
			// A model the tab makes on the person's own Hugging Face, for an object kept here.
			const tabStep = method === "POST" && (body.op === "tab" || body.op === "attach");
			if (tabStep && (!account || isLocalObjectId(body.objectId) || body.keepLocal === true)) return json(await objectMesh(body));
			if (!account) {
				// No TRELLIS or image edit on our server for a guest: the panel hides what needs them.
				return method === "GET"
					? json({ trellisReady: false, imageEditReady: false })
					: json({ error: "Connect Hugging Face in Settings → My GPU to make a 3D model from photos here, or sign in." }, 403);
			}
			return fetch(input, init);
		}
		if (!id) {
			if (method === "GET") {
				const local = await listLocalObjects();
				if (!account) return json({ objects: local, count: local.length });
				const res = await fetch(input, init);
				const server = (await res.json().catch(() => ({}))) as { objects?: ObjectPublic[]; error?: string };
				if (!res.ok) return json(server, res.status);
				const objects = [...(server.objects ?? []), ...local];
				return json({ objects, count: objects.length });
			}
			if (method === "POST" && (!account || body.keepLocal === true)) return json({ ok: true, object: await saveLocalObject(body, null) });
			return fetch(input, init);
		}
		if (!isLocalObjectId(id)) {
			if (!account) throw new LocalLibraryError("Object not found", 404);
			return fetch(input, init);
		}
		const object = await getLocalObject(id);
		if (!object) throw new LocalLibraryError("Object not found", 404);
		if (parts[3]) throw new LocalLibraryError("An object kept on this computer has no sharing: that is a page our site serves.", 400);
		if (method === "GET") return json({ object });
		if (method === "PATCH") return json({ ok: true, object: await saveLocalObject(body, object) });
		if (method === "DELETE") {
			await run("objects", "readwrite", (s) => s.delete(id));
			await freeMediaNoLongerNamed(object, null);
			return json({ ok: true });
		}
		throw new LocalLibraryError("Not found", 404);
	} catch (e) {
		const status = e instanceof LocalLibraryError ? e.status : e instanceof SetGraphError ? e.status : 500;
		return json({ error: e instanceof Error ? e.message : "Failed" }, status);
	}
}

/**
 * A set or object route (`sets`, `sets/<id>/rooms`, `objects/bake`…) answered only in this browser:
 * never our server, whoever is signed in. The guest's tools use it (lib/ai-director/guest-tools.ts).
 */
export function localLibraryRoute(route: string, method = "GET", body?: Record<string, unknown>): Promise<Response> {
	const init: RequestInit = { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) };
	return libraryFetch(`/api/${route.replace(/^\/+/, "")}`, init, { localOnly: true });
}

/**
 * Keeps a file a set or object editor added: in this browser for one kept here (or any of a
 * guest's), else through the ordinary upload. Its address.
 */
export async function keepLibraryFile(
	blob: Blob,
	opts: { local: boolean; filename: string; contentType?: string; /** Storage ledger tag, as uploadToAppStorage. */ kind?: string },
): Promise<string> {
	if (opts.local || !hasAccount()) return saveLibraryMedia(blob);
	const { uploadToAppStorage } = await import("@/lib/storage/app-upload");
	const { url } = await uploadToAppStorage({ blob, filename: opts.filename, contentType: opts.contentType || blob.type, kind: opts.kind ?? "upload" });
	if (!url) throw new Error("The file was saved without an address. Try again.");
	return url;
}
