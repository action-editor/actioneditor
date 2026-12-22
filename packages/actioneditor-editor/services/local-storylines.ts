"use client";

/**
 * A guest's Storyline, kept in this browser (2026-12-11). The Storyline panel
 * (editor/PipelineAiContentSection.tsx) talks to the server through a handful
 * of routes; `storylineFetch` answers the same routes here, from IndexedDB,
 * when there is no account (`getEditorHost().libraries.account` false), so the
 * panel is the same for both.
 *
 * A scene is prepared here the way lib/ai-content/run.ts prepares one (its
 * stills from the same helpers in lib/ai-content/chain.ts) and handed back as
 * `{ status: "tab", tool, args }`, the shape the server gives a scene that runs
 * on the person's own compute. The panel runs it on their Run on choice (their
 * Hugging Face, GPU machine or this computer) and reports it with the `finish`
 * op, as it does for an account. Nothing reaches our server: there is no cloud
 * GPU for a guest.
 *
 * Stills, clips and last frames are blobs in the media store, named
 * `local://<id>`, filed under STORYLINE_MEDIA_PROJECT so no template's cleanup
 * frees them (stores/project-store/helpers.ts, services/guest-library-keep.ts).
 */

import {
	END_ONLY_STILL_MESSAGE,
	acceptBrowserStills,
	clampMotionPrompt,
	currentSegments,
	hopMotionKind,
	isHttpStillUrl,
	plainNarration,
	requestedHopStill,
	resolveFirstHopStill,
	resolveHopFrames,
	sceneSeed,
} from "@/lib/ai-content/chain";
import { parseSceneLines } from "@/lib/ai-content/storyboard";
import { isLocalPipelineId, localMediaIdOf, localMediaUrl } from "@/lib/editor/session";
import { clipDurationForLine } from "@/lib/speech/placement";
import { getEditorHost } from "@/packages/editor-host";
import { deleteMediaBlob, loadMediaBlob, loadMediaRecord, loadProjectMedia, saveMediaBlob } from "./media-storage";

/** The media store's project id for a guest's storyline stills and clips. Never a template id. */
export const STORYLINE_MEDIA_PROJECT = "local-storylines";

const DB_NAME = "ec-local-storylines";
const STORE = "storylines";

type Still = string | null;

type LocalScene = {
	id: string;
	sortOrder: number;
	motionPrompt: string;
	durationSec: number;
	lines: unknown[];
	/** Tri-state as on the server: null infers from a neighbour, "" was cleared, else the still. */
	startFrameUrl: Still;
	endFrameUrl: Still;
};

/** A take, in the server's row shape (ai_content_segments), so the panel reads both alike. */
type LocalSegment = {
	id: string;
	generation_id: string;
	sort_order: number;
	version: number;
	status: "running" | "done" | "failed";
	output_url: string | null;
	last_frame_url: string | null;
	start_frame_url: string | null;
	end_frame_url: string | null;
	duration_sec: number;
	motion_prompt: string;
	script: string | null;
	lines: unknown[];
	storyline_scene_id: string;
	job_id: null;
	created_at: string;
};

type LocalOutput = { id: string; kind: string; url: string | null; clipUrls: string[]; createdAt: string };

type LocalStoryline = {
	id: string;
	name: string;
	layout?: "alternate" | "shared_scene";
	selectedAvatars: Record<string, string>;
	selectedObjects: Record<string, string>;
	scenes: LocalScene[];
	generationId: string;
	segments: LocalSegment[];
	outputs: LocalOutput[];
	createdAt: string;
	updatedAt: string;
};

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
			reject(req.error ?? new Error("Could not open the storylines store"));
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
				tx.onerror = () => reject(tx.error ?? req.error ?? new Error("Storylines store error"));
				tx.onabort = () => reject(tx.error ?? new Error("Storylines store aborted"));
			}),
	);
}

const listRows = () => run<LocalStoryline[]>("readonly", (s) => s.getAll());
const getRow = (id: string) => run<LocalStoryline | undefined>("readonly", (s) => s.get(id));
const putRow = (row: LocalStoryline) => run("readwrite", (s) => s.put({ ...row, updatedAt: new Date().toISOString() }));

/** One change at a time: an autosave and a finished scene must not overwrite each other. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
	const next = queue.then(fn, fn);
	queue = next.catch(() => undefined);
	return next;
}

function newId(prefix: string): string {
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `${prefix}${rand}`;
}

/** A media address's bytes: a `local://` blob from the media store, anything else fetched. */
export async function blobOfMediaUrl(url: string): Promise<Blob> {
	const id = localMediaIdOf(url);
	if (id) {
		const blob = await loadMediaBlob(id);
		if (!blob) throw new Error("That picture is no longer in this browser.");
		return blob;
	}
	const res = await fetch(url, { credentials: "omit" });
	if (!res.ok) throw new Error(`Could not read ${url} (${res.status})`);
	return res.blob();
}

/**
 * Keep a made or picked file where this person's files go: an account's storage
 * (its https address), or for a guest this browser's media store (`local://`).
 */
export async function keepFile(blob: Blob, filename: string, contentType?: string): Promise<string> {
	const type = contentType || blob.type || "application/octet-stream";
	if (getEditorHost().storage.account) {
		const { uploadToAppStorage } = await import("@/lib/storage/app-upload");
		const { url } = await uploadToAppStorage({
			blob,
			filename,
			contentType: type,
			kind: type.startsWith("video/") ? "video" : "image",
		});
		if (!url) throw new Error("The upload returned no address.");
		return url;
	}
	const id = newId("lsm_");
	await saveMediaBlob(STORYLINE_MEDIA_PROJECT, id, blob, {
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

/** A `blob:` address (gone with the tab) kept as `local://`; any other address as it is. */
async function lasting(url: string | null | undefined): Promise<string | null> {
	const value = typeof url === "string" ? url.trim() : "";
	if (!value) return null;
	if (!value.startsWith("blob:")) return value;
	const blob = await blobOfMediaUrl(value);
	return keepFile(blob, `storyline-${Date.now()}`, blob.type);
}

async function lastingStill(still: unknown): Promise<Still> {
	if (still === "") return "";
	if (typeof still !== "string" || !still.trim()) return null;
	return lasting(still);
}

function mediaIdsOf(row: LocalStoryline): string[] {
	const urls = [
		...Object.values(row.selectedAvatars),
		...Object.values(row.selectedObjects),
		...row.scenes.flatMap((s) => [s.startFrameUrl, s.endFrameUrl]),
		...row.segments.flatMap((g) => [g.output_url, g.last_frame_url, g.start_frame_url, g.end_frame_url]),
	];
	return urls.map((u) => localMediaIdOf(u ?? "")).filter((id): id is string => Boolean(id));
}

/** Every blob filed for a guest's storylines, so a template's cleanup keeps it. Null when the store cannot be read. */
export async function storylineMediaBlobIds(): Promise<string[] | null> {
	try {
		return (await loadProjectMedia(STORYLINE_MEDIA_PROJECT)).map((r) => r.id);
	} catch {
		return null;
	}
}

function packOf(row: LocalStoryline) {
	const current = currentSegments(row.segments);
	return {
		storyline: {
			id: row.id,
			name: row.name,
			layout: row.layout,
			selectedAvatars: row.selectedAvatars,
			selectedObjects: row.selectedObjects,
			role: "owner" as const,
			shared: false,
		},
		role: "owner" as const,
		scenes: [...row.scenes]
			.sort((a, b) => a.sortOrder - b.sortOrder)
			.map((s) => {
				const take = current.find((g) => g.storyline_scene_id === s.id);
				return {
					...s,
					lastFrameUrl: take?.last_frame_url ?? null,
					outputUrl: take?.output_url ?? null,
					status: take?.status ?? null,
					version: take?.version,
					jobId: null,
					currentSegmentId: take?.id ?? null,
				};
			}),
		generationId: row.segments.length ? row.generationId : null,
		outputs: row.outputs,
	};
}

function newRow(body: Record<string, unknown>): LocalStoryline {
	const id = newId("lstory_");
	const now = new Date().toISOString();
	return {
		id,
		name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : "Untitled storyline",
		layout: body.layout === "alternate" || body.layout === "shared_scene" ? body.layout : undefined,
		selectedAvatars: stillMap(body.selectedAvatars),
		selectedObjects: stillMap(body.selectedObjects),
		scenes: [],
		generationId: `lgen_${id.slice("lstory_".length)}`,
		segments: [],
		outputs: [],
		createdAt: now,
		updatedAt: now,
	};
}

function stillMap(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object") return {};
	return Object.fromEntries(
		Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"),
	);
}

async function sceneFromPayload(raw: Record<string, unknown>, sortOrder: number, id?: string): Promise<LocalScene> {
	const lines = Array.isArray(raw.lines) ? raw.lines : [];
	const script = parseSceneLines(lines, typeof raw.script === "string" ? raw.script : undefined)[0]?.script;
	return {
		id: id ?? newId("lscene_"),
		sortOrder,
		motionPrompt: typeof raw.motionPrompt === "string" ? raw.motionPrompt : "",
		durationSec: clipDurationForLine(script, Number(raw.durationSec) || undefined),
		lines,
		startFrameUrl: await lastingStill(raw.startFrameUrl),
		endFrameUrl: await lastingStill(raw.endFrameUrl),
	};
}

/** The voice an avatar was given, if this browser has one for it. */
async function avatarVoice(avatarId: string | undefined): Promise<string | undefined> {
	if (!avatarId) return undefined;
	const { useAvatarsStore } = await import("../stores/avatars-store");
	return useAvatarsStore.getState().avatars.find((a) => a.id === avatarId)?.voiceId ?? undefined;
}

/**
 * A take at `sortOrder`, prepared as lib/ai-content/run.ts prepares one: its
 * still from the scene, the previous take's last frame or the avatar's still;
 * its end from the scene or the next one's start. Returned for the page to run.
 */
async function prepareTake(row: LocalStoryline, body: Record<string, unknown>, sortOrder: number) {
	const sceneIdIn = typeof body.storylineSceneId === "string" ? body.storylineSceneId.trim() : "";
	let scene = row.scenes.find((s) => s.id === sceneIdIn) ?? row.scenes.find((s) => s.sortOrder === sortOrder);
	if (!scene) {
		scene = await sceneFromPayload(body, sortOrder);
		row.scenes.push(scene);
	}
	if (Array.isArray(body.avatars)) {
		for (const a of body.avatars as Array<{ avatarId?: unknown; imageUrl?: unknown }>) {
			if (typeof a.avatarId === "string" && typeof a.imageUrl === "string") {
				row.selectedAvatars[a.avatarId] = (await lasting(a.imageUrl)) ?? a.imageUrl;
			}
		}
	}

	const lines = parseSceneLines(body.lines, typeof body.script === "string" ? body.script : undefined);
	const line = lines.find((l) => l.script?.trim());
	const script = plainNarration(line?.script ?? "");
	const speaker = line?.avatarId || (typeof body.speakerAvatarId === "string" ? body.speakerAvatarId : undefined);
	const voiceId = line?.voiceId?.trim() || (typeof body.voiceId === "string" ? body.voiceId.trim() : "") || (await avatarVoice(speaker));
	const durationSec = clipDurationForLine(script, Number(body.durationSec) || scene.durationSec || undefined);
	if (!String(body.motionPrompt ?? "").trim() && !script) throw new Error("Add a motion prompt for this scene.");

	const current = currentSegments(row.segments);
	const prev = current.filter((g) => g.sort_order < sortOrder).pop();
	const nextScene = [...row.scenes].sort((a, b) => a.sortOrder - b.sortOrder).find((s) => s.sortOrder > sortOrder);
	const startIn = typeof body.startFrameUrl === "string" ? await lastingStill(body.startFrameUrl) : undefined;
	const startImage = typeof body.startImageUrl === "string" ? await lastingStill(body.startImageUrl) : undefined;
	const endIn = typeof body.endFrameUrl === "string" ? await lastingStill(body.endFrameUrl) : undefined;

	let image: string | undefined;
	let endImage: string | undefined;
	if (!prev) {
		image = resolveFirstHopStill({ startFrameUrl: startIn, startImageUrl: startImage }).image ?? undefined;
		const end = requestedHopStill(endIn);
		endImage = end || (end === "" ? undefined : isHttpStillUrl(nextScene?.startFrameUrl) ? nextScene.startFrameUrl : undefined);
	} else {
		const chosen = requestedHopStill(startIn, startImage);
		if (chosen === undefined && !prev.output_url) throw new Error("Wait for the previous clip to finish first.");
		const frames = resolveHopFrames({
			customStart: chosen === "" ? "" : (chosen ?? prev.last_frame_url),
			customEnd: endIn === "" ? "" : endIn,
			previousOutputUrl: null,
			previousLastFrame: prev.last_frame_url,
			nextStartFrame: nextScene?.startFrameUrl ?? null,
		});
		image = frames.image;
		endImage = frames.endImage;
		if (chosen === undefined && !image) {
			throw new Error("The previous clip left no last frame to carry on from. Pick a start still for this scene.");
		}
	}
	if (hopMotionKind({ startUrl: image, endUrl: endImage }) === "end-only") throw new Error(END_ONLY_STILL_MESSAGE);

	const version = Math.max(0, ...row.segments.filter((g) => g.sort_order === sortOrder).map((g) => g.version)) + 1;
	const segment: LocalSegment = {
		id: newId("lseg_"),
		generation_id: row.generationId,
		sort_order: sortOrder,
		version,
		status: "running",
		output_url: null,
		last_frame_url: null,
		start_frame_url: image ?? null,
		end_frame_url: endImage ?? null,
		duration_sec: durationSec,
		motion_prompt: String(body.motionPrompt ?? ""),
		script: script || null,
		lines,
		storyline_scene_id: scene.id,
		job_id: null,
		created_at: new Date().toISOString(),
	};
	row.segments.push(segment);
	await putRow(row);

	const quality = typeof body.quality === "string" ? body.quality : undefined;
	const args: Record<string, unknown> = {
		motionPrompt: clampMotionPrompt(String(body.motionPrompt ?? "")),
		durationSec,
		backend: image ? "auto" : "t2v",
		fps: 16,
		framing: "auto",
		seed: sceneSeed(segment.id, version),
		...(image ? { image } : {}),
		...(script ? { script } : {}),
		...(voiceId ? { voiceId } : {}),
		...(endImage ? { endImage } : {}),
		...(quality ? { quality } : {}),
		add: false,
	};
	return {
		ok: true,
		status: "running" as const,
		generationId: row.generationId,
		segmentId: segment.id,
		storylineId: row.id,
		storylineSceneId: scene.id,
		sortOrder,
		jobId: null,
		result: { status: "tab" as const, tool: "editor_animate_scene", args },
	};
}

class LocalRouteError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

const ACCOUNT_ONLY = "This needs an account: sign up to share, pin or schedule a storyline.";

async function rowById(id: string): Promise<LocalStoryline> {
	const row = await getRow(id);
	if (!row) throw new LocalRouteError("Storyline not found", 404);
	return row;
}

async function rowByGeneration(generationId: string): Promise<LocalStoryline> {
	const row = (await listRows()).find((r) => r.generationId === generationId);
	if (!row) throw new LocalRouteError("Generation not found", 404);
	return row;
}

async function deleteRow(id: string) {
	const row = await rowById(id);
	await run("readwrite", (s) => s.delete(id));
	// Free what only this storyline named, and only blobs it made (an avatar's still stays).
	const others = new Set((await listRows()).flatMap(mediaIdsOf));
	for (const blobId of new Set(mediaIdsOf(row))) {
		if (others.has(blobId)) continue;
		const record = await loadMediaRecord(blobId).catch(() => null);
		if (record?.projectId === STORYLINE_MEDIA_PROJECT) await deleteMediaBlob(blobId).catch(() => undefined);
	}
	return { ok: true };
}

async function route(method: string, path: string, body: Record<string, unknown>): Promise<unknown> {
	const parts = path.replace(/^\/api\//, "").split("/").filter(Boolean).map(decodeURIComponent);
	if (parts[0] === "storylines") {
		const [, id, sub] = parts;
		if (!id) {
			if (method === "GET") {
				const rows = (await listRows()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
				return {
					storylines: rows.map((r) => ({ id: r.id, name: r.name, role: "owner", shared: false })),
					pinnedStorylineId: null,
				};
			}
			if (method === "POST") {
				const row = newRow(body);
				await putRow(row);
				return packOf(row);
			}
		} else if (!sub) {
			if (method === "GET") return packOf(await rowById(id));
			if (method === "DELETE") return deleteRow(id);
			if (method === "PATCH") {
				if (body.op) throw new LocalRouteError(ACCOUNT_ONLY);
				const row = await rowById(id);
				if (typeof body.name === "string") row.name = body.name.trim() || row.name;
				if (body.layout === "alternate" || body.layout === "shared_scene") row.layout = body.layout;
				if (body.selectedAvatars) row.selectedAvatars = stillMap(body.selectedAvatars);
				if (body.selectedObjects) row.selectedObjects = stillMap(body.selectedObjects);
				await putRow(row);
				return packOf(row);
			}
		} else if (sub === "scenes" && method === "PUT") {
			const row = await rowById(id);
			const incoming = Array.isArray(body.scenes) ? (body.scenes as Record<string, unknown>[]) : [];
			const scenes: LocalScene[] = [];
			for (const [index, raw] of incoming.entries()) {
				const known = typeof raw.id === "string" && row.scenes.some((s) => s.id === raw.id) ? (raw.id as string) : undefined;
				scenes.push(await sceneFromPayload(raw, Number.isInteger(raw.sortOrder) ? (raw.sortOrder as number) : index, known));
			}
			row.scenes = scenes;
			await putRow(row);
			return packOf(row);
		} else if (sub === "outputs" && method === "POST") {
			const row = await rowById(id);
			const output: LocalOutput = {
				id: newId("lout_"),
				kind: typeof body.kind === "string" ? body.kind : "joined",
				url: null,
				clipUrls: Array.isArray(body.clipUrls) ? body.clipUrls.filter((u): u is string => typeof u === "string") : [],
				createdAt: new Date().toISOString(),
			};
			row.outputs = [output, ...row.outputs];
			await putRow(row);
			return { output };
		} else if (sub === "pin") {
			throw new LocalRouteError(ACCOUNT_ONLY);
		}
	}
	if (parts[0] === "ai-content") {
		if (parts[1] === "generate" && method === "POST") {
			const storylineId = typeof body.storylineId === "string" ? body.storylineId : "";
			const row = storylineId ? await rowById(storylineId) : newRow(body);
			return prepareTake(row, body, 0);
		}
		if (parts[1] === "generations" && parts[2]) {
			const row = await rowByGeneration(parts[2]);
			if (method === "GET") return { generation: { id: row.generationId, storyline_id: row.id }, segments: row.segments };
			if (method === "PATCH") return generationOp(row, body);
		}
	}
	throw new LocalRouteError(ACCOUNT_ONLY);
}

async function generationOp(row: LocalStoryline, body: Record<string, unknown>) {
	const op = body.op;
	if (op === "expand" || op === "regenerate") {
		const sortOrder = Number(body.sortOrder);
		return prepareTake(row, body, Number.isInteger(sortOrder) && sortOrder >= 0 ? sortOrder : row.scenes.length);
	}
	if (op === "finish") {
		const segment = row.segments.find((g) => g.id === body.segmentId);
		if (!segment) throw new LocalRouteError("Segment not found", 404);
		if (segment.status !== "running") throw new LocalRouteError("This take is not waiting on your page.");
		if (body.failed === true) {
			segment.status = "failed";
		} else {
			const output = await lasting(typeof body.outputUrl === "string" ? body.outputUrl : null);
			if (!output) throw new LocalRouteError("The finished clip has no address.");
			segment.status = "done";
			segment.output_url = output;
			segment.last_frame_url = await lasting(typeof body.lastFrameUrl === "string" ? body.lastFrameUrl : null);
		}
		await putRow(row);
		return { ok: true, status: segment.status, segmentId: segment.id };
	}
	if (op === "delete") {
		const at = Number(body.sortOrder);
		row.segments = row.segments
			.filter((g) => g.sort_order !== at)
			.map((g) => (g.sort_order > at ? { ...g, sort_order: g.sort_order - 1 } : g));
		await putRow(row);
		return { ok: true };
	}
	if (op === "reorder") {
		const order = Array.isArray(body.order) ? body.order.map(Number) : [];
		const to = new Map(order.map((from, index) => [from, index]));
		row.segments = row.segments.map((g) => (to.has(g.sort_order) ? { ...g, sort_order: to.get(g.sort_order) as number } : g));
		await putRow(row);
		return { ok: true };
	}
	throw new LocalRouteError(ACCOUNT_ONLY);
}

/**
 * `fetch` for the Storyline panel: the server for an account, this browser for
 * a guest. Same routes, same bodies, same answers.
 */
/**
 * Whether a storyline call is for one kept in this browser: a guest's, or, for an account,
 * one on a pipeline kept on this device (`lpipe_…`), which the server has never seen. Its
 * storylines (`lstory_…`) and takes (`lgen_…`) are named in the address or the body.
 */
export function storylineKeptHere(input: string, init?: RequestInit): boolean {
	if (!getEditorHost().libraries.account) return true;
	const text = `${input} ${typeof init?.body === "string" ? init.body : ""}`;
	return /\b(lstory|lgen)_/.test(text) || /\blpipe_/.test(text);
}

/** Whether a pipeline's storylines are kept in this browser (see storylineKeptHere). */
export function storylinesKeptHereFor(pipelineId: string | null | undefined): boolean {
	return !getEditorHost().libraries.account || isLocalPipelineId(pipelineId);
}

export async function storylineFetch(input: string, init?: RequestInit): Promise<Response> {
	if (!storylineKeptHere(input, init)) return fetch(input, init);
	return localStorylineFetch(input, init);
}

/**
 * The same routes, always answered from this browser: for a caller that already knows the
 * storyline is kept here (a new one made next to a kept one), or that lists the kept ones
 * beside an account's own.
 */
export async function localStorylineFetch(input: string, init?: RequestInit): Promise<Response> {
	// Stills kept in this browser are this guest's stills (lib/ai-content/chain.ts).
	acceptBrowserStills(true);
	const url = new URL(input, "http://local.invalid");
	const method = (init?.method ?? "GET").toUpperCase();
	let body: Record<string, unknown> = {};
	if (typeof init?.body === "string" && init.body) {
		try {
			body = JSON.parse(init.body) as Record<string, unknown>;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
	}
	try {
		const result = await serial(() => route(method, url.pathname, body));
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Storyline failed" },
			{ status: e instanceof LocalRouteError ? e.status : 400 },
		);
	}
}
