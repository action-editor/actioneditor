/**
 * A file under Sources → This computer put on the timeline: the previewer's
 * Add to timeline (a whole file, or a video's selected range), and the
 * Director's editor_add_media with provider "Local" and a sourceFileId
 * (lib/ai-director/run-mcp-tool.ts). One function, so every entry point files
 * the bytes the same way and links the item to its file (`mediaIds`), which
 * the keep rule reads (services/guest-library-keep.ts): the item is that
 * file, so it is never kept on This computer a second time.
 *
 * The bytes, for a project saved on this device (a guest's, a local_ template):
 * - a file that already is an editor blob (`mediaBlobId`): the item is filed on
 *   that blob under its `local://` src. Nothing is written.
 * - a file whose bytes are on its record (added without a handle): they move
 *   into `openreel-db` under the new item, and the record names that blob from
 *   then on and drops its own copy. One copy at rest.
 * - a file on disk (a picked handle) or in the desktop app: the project needs
 *   bytes that open without asking, so they are copied once, at the add, file
 *   size; the record names the copy, so a later add (any project) writes nothing.
 * For an account's cloud template the file is imported as a drop on the
 * timeline imports it (services/local-media-persist.ts importLocalFile): a
 * copy here and the upload its saved template needs, by the account's own
 * storage rules. Nothing about what an account uploads, or where, changes.
 *
 * A library item that already is the file (linked, on its blob, or of the
 * same name and size) is reused: no second item, nothing written.
 *
 * The clip goes on a new row of the file's kind (addClipToNewTrack, the
 * function the library's own add calls) at the playhead, or at `start`. Given
 * the `lane` it was dropped on, it is placed as a library tile dropped there is
 * (timeline/media-drop.ts placeMediaOnLane). A 3D model becomes an object in
 * the scene, as the library's Add to timeline makes it (addObject3DClipFromMedia).
 *
 * Every entry point reaches this through services/source-timeline-add.ts,
 * which sends an SVG, a Lottie or an SRT file to its own add instead.
 */

import { isLocalTemplateId, localMediaIdOf, localMediaUrl } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import type { ImportMediaOptions } from "../stores/project-store";
import type { MediaKind } from "./local-media-names";
import { sourceAddKind } from "./source-file-kind";
import {
	getLocalFile,
	type LocalSourceRecord,
	linkLocalSourceMedia,
	readLocalSource,
	setLocalSourceMediaBlob,
} from "./local-sources";
import { loadMediaRecord } from "./media-storage";

/** Where and how much of the file goes on the timeline. */
export interface LocalTimelineAdd {
	/** Where the clip starts (s). The playhead when omitted. */
	start?: number;
	/** The row it was dropped on. A new row of its kind when omitted. */
	lane?: string;
	/** A video's or a sound's in-point (s). */
	trimStart?: number;
	/** How long the clip is (s). The whole file (5 s for a picture) when omitted. */
	duration?: number;
}

/** What a file from This computer goes in as: a media clip, or an object in the 3D scene. */
export type LocalAddKind = MediaKind | "model";

/** Where a drop on a row put the clip (timeline/media-drop.ts MediaDropResult). */
export interface LanePlacement {
	ok: boolean;
	trackId?: string;
	trackName?: string;
	movedBecause?: string;
	error?: string;
}

/** What happened to the bytes. */
export type LocalTimelineBytes =
	/** A library item already was the file. */
	| "reused"
	/** The item is the file's editor blob; nothing was written. */
	| "referenced"
	/** The record's own copy moved into `openreel-db`. */
	| "moved"
	/** A file on disk or in the desktop app was copied into `openreel-db` once. */
	| "copied"
	/** An account's import: a copy here and the upload its template needs. */
	| "imported";

export interface LocalTimelineAdded {
	ok: true;
	clipId: string;
	trackId: string;
	trackName: string;
	mediaId: string;
	kind: LocalAddKind;
	name: string;
	start: number;
	duration: number;
	bytes: LocalTimelineBytes;
	/** Bytes written for this add: 0 unless the file was copied or imported. */
	copiedBytes: number;
	/** Set when the row it was dropped on could not take it: why, in a few words. */
	movedBecause?: string;
	/** Set when the bytes could not be stored in this browser (the clip plays this session). */
	warning?: string;
}

export type LocalTimelineResult = LocalTimelineAdded | { ok: false; error: string };

// ── The store, as this reads it ──────────────────────────────────────────

interface TimelineItem {
	id: string;
	name: string;
	type: string;
	originalUrl?: string;
	blob?: Blob | null;
	isPlaceholder?: boolean;
	metadata?: { duration?: number; fileSize?: number } | null;
}

interface TimelineClip {
	id: string;
	mediaId: string;
	startTime: number;
	duration: number;
	inPoint?: number;
	outPoint?: number;
}

interface TimelineTrack {
	id: string;
	name?: string;
	type: string;
	clips: TimelineClip[];
}

interface ActionResultLike {
	success: boolean;
	actionId?: string;
	error?: { message?: string } | null;
	warnings?: string[];
}

interface TimelineState {
	project: {
		id: string;
		mediaLibrary: { items: TimelineItem[] };
		timeline: { tracks: TimelineTrack[] };
	};
	editorInitializing?: boolean;
	generationInProgress?: boolean;
	actionHistory?: { beginGroup?: (label: string) => void; endGroup?: () => void };
	importMedia(file: File, opts?: ImportMediaOptions): Promise<ActionResultLike>;
	addClipToNewTrack(mediaId: string, startTime?: number): Promise<ActionResultLike>;
	trimClip(clipId: string, inPoint?: number, outPoint?: number): Promise<ActionResultLike>;
	/** The library's Add to timeline for a model: an object in the scene, the scene made when there is none. */
	addObject3DClipFromMedia?(
		mediaId: string,
		name: string,
	): Promise<{ id: string; trackId: string; startTime: number; duration: number } | null>;
}

export interface TimelineStoreLike {
	getState(): TimelineState;
}

export interface LocalTimelineDeps {
	store: TimelineStoreLike;
	/** The playhead (s). */
	playhead(): number;
	/** Whether the open project is saved on this device, so its media is kept here by `local://` src. */
	savesOnDevice(projectId: string): boolean;
	/** An account's import of a file from this computer, with its upload (importLocalFile). */
	importForAccount(file: File): Promise<{ id: string } | null>;
	/** A library tile's drop on a row (timeline/media-drop.ts placeMediaOnLane). */
	placeOnLane(laneTrackId: string, mediaId: string, startTime: number): Promise<LanePlacement>;
}

async function resolveDeps(given: Partial<LocalTimelineDeps>): Promise<LocalTimelineDeps> {
	const store =
		given.store ?? ((await import("../stores/project-store")).useProjectStore as unknown as TimelineStoreLike);
	let playhead = given.playhead;
	if (!playhead) {
		const { useTimelineStore } = await import("../stores/timeline-store");
		playhead = () => useTimelineStore.getState().playheadPosition;
	}
	return {
		store,
		playhead,
		savesOnDevice: given.savesOnDevice ?? ((projectId) => !getEditorHost().storage.account || isLocalTemplateId(projectId)),
		importForAccount:
			given.importForAccount ?? (async (file) => (await import("./local-media-persist")).importLocalFile(file)),
		placeOnLane:
			given.placeOnLane ??
			(async (lane, mediaId, start) => (await import("../editor/timeline/media-drop")).placeMediaOnLane(lane, mediaId, start)),
	};
}

// ── The rule ─────────────────────────────────────────────────────────────

/** The blob an item's bytes are under: the one its `local://` src names, else its own id. */
function blobOf(item: Pick<TimelineItem, "id" | "originalUrl">): string {
	return localMediaIdOf(item.originalUrl) ?? item.id;
}

function sizeOf(item: TimelineItem): number {
	return item.blob?.size ?? item.metadata?.fileSize ?? 0;
}

/**
 * The library item that already is this file: one made from it (`mediaIds`),
 * one on its blob, else one of the same name and size. A placeholder is not
 * one: its bytes are missing.
 */
export function libraryItemForFile<T extends TimelineItem>(
	items: readonly T[],
	file: Pick<LocalSourceRecord, "name" | "size" | "mediaIds" | "mediaBlobId">,
): T | null {
	const ids = new Set([...(file.mediaIds ?? []), ...(file.mediaBlobId ? [file.mediaBlobId] : [])]);
	// Its bytes in hand, or a URL a cloud template fetches them from.
	const usable = items.filter(
		(item) => !item.isPlaceholder && KINDS.has(item.type) && (item.blob || /^https?:/i.test(item.originalUrl ?? "")),
	);
	return (
		usable.find((item) => ids.has(item.id) || ids.has(blobOf(item))) ??
		usable.find((item) => file.size > 0 && item.name === file.name && sizeOf(item) === file.size) ??
		null
	);
}

const KINDS = new Set(["video", "audio", "image", "model"]);

/** The file as a File named as it is on This computer. */
function asFile(blob: Blob, record: Pick<LocalSourceRecord, "name" | "type" | "lastModified">): File {
	if (typeof File !== "undefined" && blob instanceof File && blob.name === record.name) return blob;
	return new File([blob], record.name, {
		type: record.type || blob.type,
		...(record.lastModified ? { lastModified: record.lastModified } : {}),
	});
}

function newItemId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

type Filed =
	| { ok: true; mediaId: string; bytes: LocalTimelineBytes; copiedBytes: number; warning?: string }
	| { ok: false; error: string };

function unreadable(record: LocalSourceRecord): string {
	if (record.handle) {
		return `This browser could not read ${record.name} from disk. Open it once from Sources → This computer (the browser asks to let the editor read it), then add it again.`;
	}
	if (record.desktopLinkId) {
		return `${record.name} is in the desktop app's library, which this page cannot reach. Open the editor in the desktop app to add it.`;
	}
	return `The bytes of ${record.name} are no longer in this browser. Add the file to This computer again.`;
}

/** A project saved on this device: the item is the file's own bytes, by `local://` src. */
async function fileOnDevice(store: TimelineStoreLike, record: LocalSourceRecord): Promise<Filed> {
	const importFailed = (res: ActionResultLike) => ({
		ok: false as const,
		error: res.error?.message || `${record.name} could not be read as media.`,
	});
	// Already an editor blob: filed on it, nothing written.
	if (record.mediaBlobId) {
		const stored = await loadMediaRecord(record.mediaBlobId).catch(() => null);
		if (stored?.blob) {
			const id = newItemId();
			const res = await store.getState().importMedia(asFile(stored.blob, record), {
				id,
				originalUrl: localMediaUrl(record.mediaBlobId),
				stored: true,
			});
			if (!res.success) return importFailed(res);
			return { ok: true, mediaId: res.actionId || id, bytes: "referenced", copiedBytes: 0 };
		}
	}
	// The record's own copy, or the file on disk: imported under a new id, which
	// writes the bytes there once; the record names that blob from then on.
	const own = record.blob ?? null;
	const file = own ? asFile(own, record) : await getLocalFile(record.id);
	if (!file) return { ok: false, error: unreadable(record) };
	const id = newItemId();
	const res = await store.getState().importMedia(file, { id });
	if (!res.success) return importFailed(res);
	const mediaId = res.actionId || id;
	const written = await loadMediaRecord(mediaId).catch(() => null);
	if (!written?.blob) {
		// The import could not store it: the item plays this session, the next
		// save tries again, and the record keeps its own copy meanwhile.
		return {
			ok: true,
			mediaId,
			bytes: "copied",
			copiedBytes: 0,
			warning:
				res.warnings?.[0] ??
				`${record.name} is on the timeline but could not be stored in this browser, so it may be missing after a reload.`,
		};
	}
	const moved = await setLocalSourceMediaBlob(record.id, mediaId, { dropBytes: Boolean(own) });
	if (own && !moved) {
		console.warn(`[local-source-timeline] ${record.name} is stored twice until its record can be written`);
	}
	return own
		? { ok: true, mediaId, bytes: moved ? "moved" : "copied", copiedBytes: moved ? 0 : file.size }
		: { ok: true, mediaId, bytes: "copied", copiedBytes: file.size };
}

/** An account's cloud template: imported and uploaded as a file dropped on the timeline. */
async function fileForAccount(deps: LocalTimelineDeps, record: LocalSourceRecord): Promise<Filed> {
	const file = await getLocalFile(record.id);
	if (!file) return { ok: false, error: unreadable(record) };
	const item = await deps.importForAccount(file);
	if (!item) return { ok: false, error: `${record.name} could not be added.` };
	return { ok: true, mediaId: item.id, bytes: "imported", copiedBytes: file.size };
}

/** Waits out the editor's first load (up to 15 s), as every editor mutation does. */
export async function untilLoaded(store: { getState(): { editorInitializing?: boolean } }): Promise<void> {
	const started = Date.now();
	while (store.getState().editorInitializing && Date.now() - started < 15_000) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function finite(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** The kind a file from This computer goes in as here, or null for one this add does not take. */
function localKindOf(record: Pick<LocalSourceRecord, "name" | "type">): LocalAddKind | null {
	const verdict = sourceAddKind(record.name, record.type);
	if (!verdict.ok) return null;
	const { kind } = verdict;
	return kind === "video" || kind === "audio" || kind === "image" || kind === "model" ? kind : null;
}

/**
 * Put a file from This computer in the open project's library and on its
 * timeline. Never throws; a refusal says why in a sentence for the person.
 */
export async function addLocalSourceToTimeline(
	fileId: string,
	opts: LocalTimelineAdd = {},
	given: Partial<LocalTimelineDeps> = {},
): Promise<LocalTimelineResult> {
	try {
		const record = await readLocalSource(fileId);
		if (!record) return { ok: false, error: "That file is no longer under Sources → This computer." };
		const kind = localKindOf(record);
		if (!kind) {
			return {
				ok: false,
				error: `${record.name} is not a video, a sound, a picture or a 3D model, so it is not added this way.`,
			};
		}
		const deps = await resolveDeps(given);
		const { store } = deps;
		await untilLoaded(store);
		if (store.getState().generationInProgress) {
			return { ok: false, error: "A generate run has the editor. Add the file when it finishes." };
		}
		const history = store.getState().actionHistory;
		history?.beginGroup?.(`Add ${record.name}`);
		try {
			return await addInGroup(deps, record, kind, opts);
		} finally {
			history?.endGroup?.();
		}
	} catch (err) {
		console.warn("[local-source-timeline] the file was not added:", err);
		return { ok: false, error: err instanceof Error ? err.message : "The file could not be added." };
	}
}

async function addInGroup(
	deps: LocalTimelineDeps,
	record: LocalSourceRecord,
	kind: LocalAddKind,
	opts: LocalTimelineAdd,
): Promise<LocalTimelineResult> {
	const { store } = deps;
	const project = store.getState().project;
	let filed: Filed;
	const have = libraryItemForFile(project.mediaLibrary.items, record);
	if (have) filed = { ok: true, mediaId: have.id, bytes: "reused", copiedBytes: 0 };
	else filed = deps.savesOnDevice(project.id) ? await fileOnDevice(store, record) : await fileForAccount(deps, record);
	if (!filed.ok) return filed;
	await linkLocalSourceMedia(record.id, filed.mediaId);

	const item = store.getState().project.mediaLibrary.items.find((i) => i.id === filed.mediaId);
	if (!item) return { ok: false, error: `${record.name} is not in the library.` };
	if (kind === "model") return placeModel(store, item, filed);
	const start = Math.max(0, finite(opts.start) ? opts.start : deps.playhead());
	const before = new Set(store.getState().project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)));
	// Dropped on a row: placed as a library tile dropped there is; else a new row, as the library's add.
	let movedBecause: string | undefined;
	if (opts.lane) {
		const onLane = await deps.placeOnLane(opts.lane, item.id, start);
		if (!onLane.ok) return { ok: false, error: onLane.error || "The clip could not be added." };
		movedBecause = onLane.movedBecause;
	} else {
		const placed = await store.getState().addClipToNewTrack(item.id, start);
		if (!placed.success) return { ok: false, error: placed.error?.message || "The clip could not be added." };
	}
	const found = newClipFor(store.getState().project.timeline.tracks, item.id, before);
	if (!found) return { ok: false, error: "The clip did not appear on the timeline." };

	// A range: its in-point and length, held to the file.
	let { clip } = found;
	const wantsRange = kind === "image" ? finite(opts.duration) : finite(opts.trimStart) || finite(opts.duration);
	if (wantsRange) {
		const whole = kind === "image" ? Number.POSITIVE_INFINITY : (item.metadata?.duration ?? 0) || (clip.outPoint ?? clip.duration);
		const inPoint = kind === "image" ? (clip.inPoint ?? 0) : Math.min(Math.max(0, opts.trimStart ?? 0), Math.max(0, whole - 0.05));
		const length = Math.max(0.05, finite(opts.duration) ? opts.duration : whole - inPoint);
		const outPoint = Math.min(whole, inPoint + length);
		const trimmed = await store.getState().trimClip(clip.id, inPoint, outPoint);
		if (!trimmed.success) return { ok: false, error: trimmed.error?.message || "The clip could not be trimmed." };
		clip = newClipFor(store.getState().project.timeline.tracks, item.id, before)?.clip ?? clip;
	}
	return {
		ok: true,
		clipId: clip.id,
		trackId: found.track.id,
		trackName: found.track.name ?? "",
		mediaId: item.id,
		kind,
		name: item.name,
		start: clip.startTime,
		duration: clip.duration,
		bytes: filed.bytes,
		copiedBytes: filed.copiedBytes,
		...(movedBecause ? { movedBecause } : {}),
		...(filed.warning ? { warning: filed.warning } : {}),
	};
}

/** A model as the library's Add to timeline puts it: an object spanning the scene, whatever the drop's time or row. */
async function placeModel(
	store: TimelineStoreLike,
	item: TimelineItem,
	filed: Extract<Filed, { ok: true }>,
): Promise<LocalTimelineResult> {
	const add = store.getState().addObject3DClipFromMedia;
	if (!add) return { ok: false, error: "This editor cannot place a 3D model." };
	const object = await add(item.id, item.name);
	if (!object) return { ok: false, error: `${item.name} could not be placed in the 3D scene.` };
	const track = store.getState().project.timeline.tracks.find((t) => t.id === object.trackId);
	return {
		ok: true,
		clipId: object.id,
		trackId: object.trackId,
		trackName: track?.name ?? "",
		mediaId: item.id,
		kind: "model",
		name: item.name,
		start: object.startTime,
		duration: object.duration,
		bytes: filed.bytes,
		copiedBytes: filed.copiedBytes,
		...(filed.warning ? { warning: filed.warning } : {}),
	};
}

/** The clip of `mediaId` that was not on the timeline before (`before` holds the clip ids then). */
export function newClipFor(
	tracks: readonly TimelineTrack[],
	mediaId: string,
	before: ReadonlySet<string>,
): { clip: TimelineClip; track: TimelineTrack } | null {
	for (const track of tracks) {
		const clip = track.clips.find((c) => c.mediaId === mediaId && !before.has(c.id));
		if (clip) return { clip, track };
	}
	return null;
}

// ── The Director's editor_add_media for a Local file ─────────────────────

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return undefined;
}

/** editor_add_media naming a file on This computer: provider "Local", its sourceFileId, and no src or items. */
export function isLocalFileAdd(args: Record<string, unknown>): boolean {
	return str(args.provider) === "Local" && Boolean(str(args.sourceFileId)) && !str(args.src) && !Array.isArray(args.items);
}

function seconds(value: number): string {
	return `${Math.round(value * 10) / 10} s`;
}

/** "52.4 MB", or "64 KB" under a megabyte. */
function size(bytes: number): string {
	return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** A sentence on what was added and what it cost, for the chat. */
export function describeLocalAdd(added: LocalTimelineAdded): string {
	const where = `${added.name} (${added.kind}, ${seconds(added.duration)}) is on ${added.trackName || "a new row"} at ${seconds(added.start)}, from This computer`;
	switch (added.bytes) {
		case "reused":
			return `${where}: the library already had it.`;
		case "referenced":
			return `${where}: nothing was copied.`;
		case "moved":
			return `${where}: its bytes moved into the project, nothing was copied.`;
		case "copied":
			return `${where}: ${size(added.copiedBytes)} were copied into this browser once, so the project opens without asking for the file.`;
		case "imported":
			return `${where}: imported and uploaded as a file dropped on the timeline is.`;
	}
}

/**
 * editor_add_media { provider: "Local", sourceFileId } for the Director: the
 * same add as the row's button and the previewer's (source-timeline-add.ts),
 * with the tool's result fields. `kind` is read from the file; a different one
 * asked for is said, not refused, and an SVG, a Lottie, a 3D model or SRT
 * captions go on as the button puts them. Throws with the reason when the file
 * cannot be added, as the tool does.
 */
export async function editorAddLocalMedia(
	args: Record<string, unknown>,
	given: Partial<LocalTimelineDeps> = {},
): Promise<Record<string, unknown>> {
	const sourceFileId = str(args.sourceFileId);
	if (!given.store) {
		// As every editor_* mutation checks: a call pinned to another session's
		// template must not edit the one this page holds.
		const { assertActiveJobSession } = await import("./editor-session-realm");
		assertActiveJobSession();
	}
	const { addSourceFileToTimeline } = await import("./source-timeline-add");
	const result = await addSourceFileToTimeline(
		{ provider: "Local", fileId: sourceFileId, name: sourceFileId },
		{ start: num(args.start), trimStart: num(args.trimStart), duration: num(args.duration) },
		{
			...(given.store ? { store: given.store as never } : {}),
			...(given.playhead ? { playhead: given.playhead } : {}),
			...(given.placeOnLane ? { placeOnLane: given.placeOnLane } : {}),
			local: given,
		},
	);
	if (!result.ok) throw new Error(result.error);
	if (typeof window !== "undefined") {
		// As every editor_* mutation does: a late page load must not replace this project.
		(window as unknown as { __mcpEditorOwnsStore?: number }).__mcpEditorOwnsStore = Date.now();
	}
	const asked = str(args.kind);
	const added = result.local;
	if (!added) {
		// An SVG, a Lottie or captions: content written into the project, no library item.
		return {
			ok: true,
			clipId: result.clipId,
			trackId: result.trackId,
			kind: result.kind,
			name: result.name,
			start: result.start,
			duration: result.duration,
			provider: "Local",
			sourceFileId,
			...(typeof result.cueCount === "number" ? { cueCount: result.cueCount } : {}),
			...(asked && asked !== result.kind ? { kindNote: `The file is ${result.kind}, so it went on as ${result.kind}, not ${asked}.` } : {}),
			note:
				result.kind === "captions"
					? `${result.cueCount ?? 0} captions from ${result.name} are on the captions row, at the times in the file, from This computer.`
					: `${result.name} (${result.kind}) is on ${result.trackName || "a graphics row"} at ${seconds(result.start ?? 0)}, from This computer, written into the project.`,
		};
	}
	const store = (given.store ?? (await resolveDeps(given)).store).getState();
	const count = (type: string) =>
		store.project.timeline.tracks.filter((t) => t.type === type).reduce((n, t) => n + t.clips.length, 0);
	return {
		ok: true,
		clipId: added.clipId,
		trackId: added.trackId,
		mediaId: added.mediaId,
		kind: added.kind,
		name: added.name,
		start: added.start,
		duration: added.duration,
		provider: "Local",
		sourceFileId,
		videoClipCount: count("video"),
		imageClipCount: count("image"),
		onVideoTrack: added.kind === "video",
		bytes: added.bytes,
		// What this add wrote into the browser's storage, when it wrote any.
		...(added.copiedBytes > 0 ? { copiedBytes: added.copiedBytes } : {}),
		...(asked && asked !== added.kind ? { kindNote: `The file is ${added.kind}, so it went on as ${added.kind}, not ${asked}.` } : {}),
		...(added.warning ? { warning: added.warning } : {}),
		note: describeLocalAdd(added),
	};
}
