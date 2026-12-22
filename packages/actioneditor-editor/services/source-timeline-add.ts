/**
 * One add for a file listed under Sources, whatever its provider and type: the
 * row's Add to timeline button, a row dragged onto the timeline, the
 * previewer's whole-file add, and the Director's editor_add_media for a file
 * on This computer all call addSourceFileToTimeline, so a file goes in the
 * same way from each.
 *
 * Nothing new is made here. Each step is one the editor already has:
 * - What the file is: the library import's rule (source-file-kind.ts).
 * - Getting it in:
 *   - This computer: local-source-timeline.ts, which files the bytes once and
 *     links the item to the file (a guest's project), or imports and uploads it
 *     as a file dropped from the desktop is (an account's template).
 *   - A cloud row (My Files, Included storage, HighLevel) and an RSS
 *     episode: the Inspector's Cloud Sources import (importCloudFile, which
 *     that panel calls too). The bytes come from the row's own address, and
 *     the template keeps that address; a link that expires (isExpiringLink)
 *     is kept by a copy in the account's storage instead.
 *   - An SVG: the markup goes on as a graphic, through editor_add_svg's add.
 *   - A Lottie: the document goes into the project, as the library's import of
 *     a Lottie file puts it (createLottieClip).
 *   - SRT captions: the captions import (importSRT), each cue at its own time.
 * - Where it goes: at `start` (the playhead when omitted). Dropped on a row
 *   (`lane`), a video, sound or picture is placed as a library tile dropped
 *   there is (timeline/media-drop.ts); an SVG or a Lottie goes on that row when
 *   it is a graphics row; otherwise each goes where its own add puts it. A model
 *   is an object spanning the 3D scene and captions sit on the captions row, at
 *   their own times, whatever the drop.
 *
 * A guest has files on This computer and the feeds this tab reads, and nothing
 * here calls our server for them. A file that is split into parts has no
 * whole-file add (the previewer adds a range, from the part that holds it), so
 * it is refused with that said.
 */

import { getEditorHost } from "@/packages/editor-host";
import { libraryTextText } from "@/lib/i18n/page-text";
import { isLottieDocument } from "@/lib/media/lottie-source";
import { visibleEditorOpen } from "@/lib/mcp/visible-editor";
import { isLibraryKind, type SourceAddKind, sourceAddKind } from "./source-file-kind";
import {
	type LanePlacement,
	type LocalTimelineAdded,
	type LocalTimelineDeps,
	addLocalSourceToTimeline,
	newClipFor,
	type TimelineStoreLike,
	untilLoaded,
} from "./local-source-timeline";

// ── The row, as a drag carries it ─────────────────────────────────────────

/** The drag type a Sources row sets; the timeline's other drops never read it. */
export const SOURCE_FILE_DRAG_TYPE = "application/x-action-editor-source-file";

/** A file as a Sources row lists it. */
export interface SourceFileRef {
	/** "Local", "HighLevel", "SharedStorage", "Rss" or "Website". */
	provider: string;
	/** The provider's id for the file (a This computer file's record id). */
	fileId?: string;
	/** The source it is listed under (a HighLevel location, a feed). */
	sourceId?: string;
	name: string;
	contentType?: string;
	/** Where its bytes are read from. Not carried for This computer, whose `blob:` address dies with the tab. */
	url?: string;
}

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** The drag's data: the row, and nothing else (no bytes are read until the drop). */
export function encodeSourceDrag(ref: SourceFileRef): string {
	return JSON.stringify({
		v: 1,
		provider: ref.provider,
		name: ref.name,
		...(ref.fileId ? { fileId: ref.fileId } : {}),
		...(ref.sourceId ? { sourceId: ref.sourceId } : {}),
		...(ref.contentType ? { contentType: ref.contentType } : {}),
		...(ref.url && ref.provider !== "Local" ? { url: ref.url } : {}),
	});
}

/** The row a drop carries, or null for anything that is not one. */
export function parseSourceDrag(raw: string | null | undefined): SourceFileRef | null {
	if (!raw) return null;
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const d = data as Record<string, unknown>;
	const provider = str(d.provider);
	const name = str(d.name);
	if (!provider || !name) return null;
	const ref: SourceFileRef = { provider, name };
	const fileId = str(d.fileId);
	const sourceId = str(d.sourceId);
	const contentType = str(d.contentType);
	const url = str(d.url);
	if (fileId) ref.fileId = fileId;
	if (sourceId) ref.sourceId = sourceId;
	if (contentType) ref.contentType = contentType;
	if (url && provider !== "Local") ref.url = url;
	return ref;
}

// ── Which rows can go on the timeline at all ──────────────────────────────

/** The account providers whose rows carry the file's own address. */
const CLOUD_PROVIDERS = new Set(["HighLevel", "SharedStorage"]);
/** Feeds and sites: read by the server for an account, by this tab for a guest. */
const WEB_PROVIDERS = new Set(["Rss", "Website"]);

const PROVIDER_NAMES: Record<string, string> = {
	HighLevel: "HighLevel",
	SharedStorage: "My Files",
	Rss: "feed",
	Website: "website",
};

/** What the page offers: an account's editor, a guest's editor, or no editor. */
export interface SourcePage {
	guest: boolean;
	/** An account's editor (`/media/editor/…`, or the HighLevel mirror). */
	accountEditor: boolean;
	/** A guest's editor, open in this tab. */
	guestEditor: boolean;
}

export function sourcePage(): SourcePage {
	if (typeof window === "undefined") return { guest: false, accountEditor: false, guestEditor: false };
	const guest = !getEditorHost().libraries.account;
	return {
		guest,
		accountEditor: !guest && /\/media\/editor\/[^/]+/.test(window.location.pathname),
		guestEditor: guest && visibleEditorOpen(),
	};
}

function isOurServer(url: string): boolean {
	if (url.startsWith("/")) return true;
	if (typeof window === "undefined") return false;
	try {
		return new URL(url).origin === window.location.origin;
	} catch {
		return true;
	}
}

/**
 * Why this row cannot be put on the timeline whatever its type, or null when it
 * can. A row with a reason shows no Add to timeline; where an editor is open it
 * is still draggable, and its drop is refused with the reason in a toast.
 */
export function sourceRowBlocked(ref: SourceFileRef, page: SourcePage): string | null {
	if (!page.accountEditor && !page.guestEditor) return "No editor is open on this page.";
	if (ref.provider === "Local") return ref.fileId ? null : "This file has no record under This computer.";
	if (page.guest) {
		// A guest's own feeds, read by this tab; anything else would ask our server.
		if (!WEB_PROVIDERS.has(ref.provider)) return "A guest's editor takes files from This computer and the feeds this tab reads.";
		if (!ref.url || !/^https?:/i.test(ref.url) || isOurServer(ref.url)) return "This file is not at an address this tab can read.";
		return null;
	}
	if (!CLOUD_PROVIDERS.has(ref.provider) && !WEB_PROVIDERS.has(ref.provider)) {
		return `Files from ${ref.provider} have no way onto the timeline.`;
	}
	return ref.url && (/^https?:/i.test(ref.url) || ref.url.startsWith("/")) ? null : "This file has no address to read it from.";
}

// ── Where a drop puts it ─────────────────────────────────────────────────

export type SourcePlacement =
	/** On the row dropped on, as a library tile dropped there is (or the row its plan picks). */
	| { at: "lane"; trackId: string }
	/** A new row of its kind, as the library's add and a drop on the empty timeline make. */
	| { at: "newRow" }
	/** A graphic: the graphics row dropped on, else the row its own add picks. */
	| { at: "graphics"; trackId?: string }
	/** An object spanning the 3D scene, made when there is none. */
	| { at: "scene" }
	/** Cues at their own times on the captions row. */
	| { at: "captions" };

/** The drop decision: where a file of `kind` goes for a drop on `lane` (null: no row). */
export function sourcePlacement(
	kind: SourceAddKind,
	lane: { id: string; type: string } | null | undefined,
): SourcePlacement {
	switch (kind) {
		case "video":
		case "audio":
		case "image":
			return lane ? { at: "lane", trackId: lane.id } : { at: "newRow" };
		case "svg":
		case "lottie":
			return lane?.type === "graphics" ? { at: "graphics", trackId: lane.id } : { at: "graphics" };
		case "model":
			return { at: "scene" };
		case "captions":
			return { at: "captions" };
	}
}

// ── The Inspector's Cloud Sources import ─────────────────────────────────

interface ImportResultLike {
	success: boolean;
	actionId?: string;
	error?: { message?: string } | null;
}

export interface CloudImportDeps {
	fetch(url: string, init?: RequestInit): Promise<Response>;
	importMedia(file: File): Promise<ImportResultLike>;
	/** Keep the item by this address (local-media-persist.ts adoptMediaUrl): no upload. */
	adoptUrl(mediaId: string, url: string): void;
	/**
	 * Upload a copy to the account's storage, as a file from this computer is
	 * (persistImportedMedia): the copy's address, or null when it was not made.
	 */
	persistCopy(mediaId: string, file: File): Promise<string | null>;
	/** A link that expires, which the template cannot keep (isExpiringLink). */
	isExpiring(url: string): boolean;
}

export type CloudImported =
	| { ok: true; mediaId: string; file: File; kept: "link" | "copy" }
	| { ok: false; stage: "download" | "import"; error: string };

async function defaultCloudImportDeps(): Promise<CloudImportDeps> {
	const [{ useProjectStore }, persist] = await Promise.all([
		import("../stores/project-store"),
		import("./local-media-persist"),
	]);
	return {
		fetch: (url, init) => fetch(url, init),
		importMedia: (file) => useProjectStore.getState().importMedia(file),
		adoptUrl: persist.adoptMediaUrl,
		persistCopy: (mediaId, file) => persist.persistImportedMedia(mediaId, file),
		isExpiring: persist.isExpiringLink,
	};
}

/**
 * Keep an item the editor fetched from `url`, the rule every add from an
 * address follows (the drop and the Inspector's import through
 * importCloudFile, the previewer's range add and the agent's editor_add_media
 * through keepAddedMediaLasting): by that address, unless it expires, and then
 * by a copy in the account's storage.
 */
export function keepFetchedMedia(
	mediaId: string,
	file: File,
	url: string,
	deps: Pick<CloudImportDeps, "adoptUrl" | "persistCopy" | "isExpiring">,
): "link" | "copy" {
	if (!deps.isExpiring(url)) {
		deps.adoptUrl(mediaId, url);
		return "link";
	}
	void (async () => deps.persistCopy(mediaId, file))().catch(() => null);
	return "copy";
}

/** What keepAddedMediaLasting reads of the library and does to it, beside the rule's own steps. */
export interface AddedMediaDeps extends Pick<CloudImportDeps, "adoptUrl" | "persistCopy" | "isExpiring"> {
	items(): ReadonlyArray<{ id: string; name: string; blob?: Blob | null; originalUrl?: string }>;
	/**
	 * Take the address off an item, and off the item its add's history entry
	 * holds for a redo, so the copy's can take its place (a save keeps an
	 * address already there).
	 */
	forgetUrl(mediaId: string): void;
}

/**
 * The agent's editor_add_media and the previewer's range add, under the drop's
 * rule. `add` (mcp-editor-ops/media.ts editorAddMedia) fetches each `src` and keeps
 * the item by the address it read, so a link that expires would go into the
 * template. Each item the add brought in by an address that expires is kept by
 * a copy in the account's storage instead (keepFetchedMedia), also when the
 * add then fails.
 */
export async function keepAddedMediaLasting<T>(
	args: Record<string, unknown>,
	add: (args: Record<string, unknown>) => Promise<T>,
	opts: { deps?: Partial<AddedMediaDeps> } = {},
): Promise<T> {
	const deps = { ...(await defaultAddedMediaDepsUnless(opts.deps)), ...opts.deps } as AddedMediaDeps;
	const before = new Set(deps.items().map((m) => m.id));
	try {
		return await add(args);
	} finally {
		for (const item of deps.items()) {
			const url = item.originalUrl;
			if (before.has(item.id) || !item.blob || !url || !deps.isExpiring(url)) continue;
			try {
				deps.forgetUrl(item.id);
				const file = item.blob instanceof File ? item.blob : new File([item.blob], item.name, { type: item.blob.type });
				keepFetchedMedia(item.id, file, url, deps);
			} catch (err) {
				console.warn(`[source-timeline-add] Could not keep ${item.name} by a copy:`, err);
			}
		}
	}
}

/** The real deps, unless the caller gave every one (a test). */
async function defaultAddedMediaDepsUnless(given?: Partial<AddedMediaDeps>): Promise<Partial<AddedMediaDeps>> {
	const keys: (keyof AddedMediaDeps)[] = ["items", "forgetUrl", "adoptUrl", "persistCopy", "isExpiring"];
	if (given && keys.every((k) => typeof given[k] === "function")) return {};
	const [{ useProjectStore }, cloud] = await Promise.all([import("../stores/project-store"), defaultCloudImportDeps()]);
	return {
		adoptUrl: cloud.adoptUrl,
		persistCopy: cloud.persistCopy,
		isExpiring: cloud.isExpiring,
		items: () => useProjectStore.getState().project.mediaLibrary.items,
		forgetUrl: (mediaId) => {
			const state = useProjectStore.getState();
			const { project } = state;
			useProjectStore.setState({
				project: {
					...project,
					mediaLibrary: {
						...project.mediaLibrary,
						items: project.mediaLibrary.items.map((m) => (m.id === mediaId ? { ...m, originalUrl: undefined } : m)),
					},
				},
			});
			// The add gave its history entry the address too (mcp-editor-ops/shared.ts
			// setMediaOriginalUrl), so an undo and a redo would bring the link back.
			const history = state.actionHistory.getHistory();
			for (let i = history.length - 1; i >= 0; i--) {
				const action = history[i];
				const held = action.params.mediaItem as { id?: string } | undefined;
				if (action.type === "media/import" && held?.id === mediaId) {
					action.params.mediaItem = { ...held, originalUrl: undefined };
					break;
				}
			}
		},
	};
}

/**
 * Bring a cloud file into the library by its address: the import the
 * Inspector's Cloud Sources panel makes (ProjectAssetsSections calls this). The
 * template keeps the file by that address; a link that expires is kept by a
 * copy in the person's storage, as for a file from this computer
 * (keepFetchedMedia).
 */
export async function importCloudFile(
	url: string,
	name: string,
	mimeType?: string,
	given?: Partial<CloudImportDeps>,
): Promise<CloudImported> {
	const deps = { ...(await defaultCloudImportDepsUnless(given)), ...given } as CloudImportDeps;
	let res: Response;
	try {
		res = await deps.fetch(url);
	} catch (err) {
		return { ok: false, stage: "download", error: err instanceof Error ? err.message : "The download failed." };
	}
	if (!res.ok) return { ok: false, stage: "download", error: `Download failed (HTTP ${res.status})` };
	const blob = await res.blob();
	const file = new File([blob], name, { type: mimeType || blob.type || "application/octet-stream" });
	const imported = await deps.importMedia(file);
	if (!imported.success || !imported.actionId) {
		return { ok: false, stage: "import", error: imported.error?.message || `${name} could not be read as media.` };
	}
	const kept = keepFetchedMedia(imported.actionId, file, url, deps);
	return { ok: true, mediaId: imported.actionId, file, kept };
}

/** The real deps, unless the caller gave every one (a test). */
async function defaultCloudImportDepsUnless(given?: Partial<CloudImportDeps>): Promise<Partial<CloudImportDeps>> {
	const keys: (keyof CloudImportDeps)[] = ["fetch", "importMedia", "adoptUrl", "persistCopy", "isExpiring"];
	if (given && keys.every((k) => typeof given[k] === "function")) return {};
	return defaultCloudImportDeps();
}

// ── The add ──────────────────────────────────────────────────────────────

/** Where the file goes, and for a file from This computer how much of it. */
export interface SourceTimelineAdd {
	/** Where it starts (s). The playhead when omitted. */
	start?: number;
	/** The row it was dropped on. */
	lane?: string;
	/** A video's or a sound's in-point and length (s): This computer only (the previewer's range). */
	trimStart?: number;
	duration?: number;
}

export interface SourceAdded {
	ok: true;
	kind: SourceAddKind;
	name: string;
	provider: string;
	clipId?: string;
	trackId?: string;
	trackName?: string;
	mediaId?: string;
	start?: number;
	duration?: number;
	/** Set when the row dropped on could not take it: why, in a few words. */
	movedBecause?: string;
	/**
	 * How the project holds it: "local" (a file from This computer, as
	 * local-source-timeline.ts files it), "link" (by the row's address), "copy"
	 * (a copy in the account's storage, for a link that expires), or "inline" (the SVG, Lottie or
	 * captions written into the project itself).
	 */
	kept: "local" | "link" | "copy" | "inline";
	/** Captions added. */
	cueCount?: number;
	warning?: string;
	/** A file from This computer: what local-source-timeline.ts did with its bytes. */
	local?: LocalTimelineAdded;
}

export type SourceTimelineResult = SourceAdded | { ok: false; error: string };

interface SourceTrack {
	id: string;
	name?: string;
	type: string;
	clips: { id: string; mediaId: string; startTime: number; duration: number; inPoint?: number; outPoint?: number }[];
}

interface SourceStoreState {
	project: {
		id: string;
		mediaLibrary: { items: { id: string; name: string; type: string }[] };
		timeline: { tracks: SourceTrack[]; subtitles?: unknown[] };
	};
	editorInitializing?: boolean;
	generationInProgress?: boolean;
	actionHistory?: { beginGroup?: (label: string) => void; endGroup?: () => void };
	addClipToNewTrack(mediaId: string, startTime?: number): Promise<ImportResultLike>;
	addObject3DClipFromMedia?(
		mediaId: string,
		name: string,
	): Promise<{ id: string; trackId: string; startTime: number; duration: number } | null>;
	createLottieClip?(params: {
		animationJson?: unknown;
		startTime?: number;
		trackId?: string;
	}): Promise<{ id: string; trackId: string; startTime: number; duration: number } | null>;
	importSRT?(srt: string): Promise<{ success: boolean; errors: unknown[] }>;
}

export interface SourceStoreLike {
	getState(): SourceStoreState;
}

export interface SourceTimelineDeps {
	store: SourceStoreLike;
	/** Whether this is a guest's editor. */
	guest(): boolean;
	/** The playhead (s). */
	playhead(): number;
	/** Reads a row's address (and our own routes, for an account). */
	fetch(url: string, init?: RequestInit): Promise<Response>;
	/** A file under This computer: its record's name and type, or null when it is gone. */
	readLocal(fileId: string): Promise<{ name: string; type: string } | null>;
	/** A file under This computer, its bytes. */
	readLocalFile(fileId: string): Promise<File | null>;
	/** The This computer add (local-source-timeline.ts), given these deps. */
	addLocal(fileId: string, opts: SourceTimelineAdd, deps: Partial<LocalTimelineDeps>): ReturnType<typeof addLocalSourceToTimeline>;
	/** What local-source-timeline.ts is given (a test passes its stand-ins). */
	local: Partial<LocalTimelineDeps>;
	/** The Cloud Sources import (importCloudFile) and what it is given. */
	cloud: Partial<CloudImportDeps>;
	/** A library tile's drop on a row (placeMediaOnLane). */
	placeOnLane(laneTrackId: string, mediaId: string, startTime: number): Promise<LanePlacement>;
	/** editor_add_svg's add. */
	addSvg(args: { svg: string; start: number; trackId?: string }): Promise<{ clipId: string; trackId: string; start: number; duration: number }>;
	/** How many parts a split source has (0 or 1: not split). Asked as editor_add_media asks it. */
	partCount(provider: string, fileId: string): Promise<number>;
}

async function resolveDeps(given: Partial<SourceTimelineDeps>): Promise<SourceTimelineDeps> {
	const store =
		given.store ?? ((await import("../stores/project-store")).useProjectStore as unknown as SourceStoreLike);
	let playhead = given.playhead;
	if (!playhead) {
		const { useTimelineStore } = await import("../stores/timeline-store");
		playhead = () => useTimelineStore.getState().playheadPosition;
	}
	return {
		store,
		playhead,
		guest: given.guest ?? (() => !getEditorHost().libraries.account),
		fetch: given.fetch ?? ((url, init) => fetch(url, init)),
		readLocal:
			given.readLocal ??
			(async (fileId) => {
				const { readLocalSource } = await import("./local-sources");
				return readLocalSource(fileId);
			}),
		readLocalFile:
			given.readLocalFile ??
			(async (fileId) => {
				const { getLocalFile } = await import("./local-sources");
				return getLocalFile(fileId);
			}),
		addLocal: given.addLocal ?? ((fileId, opts, deps) => addLocalSourceToTimeline(fileId, opts, deps)),
		local: given.local ?? {},
		cloud: given.cloud ?? {},
		placeOnLane:
			given.placeOnLane ??
			(async (lane, mediaId, start) => (await import("../editor/timeline/media-drop")).placeMediaOnLane(lane, mediaId, start)),
		addSvg:
			given.addSvg ??
			(async (args) => {
				const { editorAddSvg } = await import("./mcp-editor-ops");
				const added = (await editorAddSvg(args)) as { clipId: string; trackId: string; start: number; duration: number };
				return added;
			}),
		partCount:
			given.partCount ??
			(async (provider, fileId) => {
				const { resolveSourceManifest } = await import("@/lib/source/manifest");
				return (await resolveSourceManifest({ provider, fileId }))?.parts.length ?? 0;
			}),
	};
}

function finite(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** The address a cloud or feed row's bytes are read from. */
async function addressOf(deps: SourceTimelineDeps, ref: SourceFileRef): Promise<string> {
	const url = ref.url?.trim();
	if (!url) throw new Error(`${ref.name} has no address to read it from.`);
	return url;
}

/** A sentence for a fetch the browser refused (a site that does not let a page read it). */
function unreadableAt(name: string, err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	// What Chrome, Safari and Firefox say for a request they refused (CORS, a site that is down).
	if (/^(failed to fetch|load failed)$|^networkerror/i.test(message.trim())) {
		return `The site that holds ${name} does not let this page read it. Download it and add it to This computer instead.`;
	}
	return message || `${name} could not be read.`;
}

async function textOf(deps: SourceTimelineDeps, ref: SourceFileRef): Promise<string> {
	if (ref.provider === "Local") {
		const file = await deps.readLocalFile(ref.fileId ?? "");
		if (!file) throw new Error(`The bytes of ${ref.name} could not be read from This computer. Add the file again.`);
		return file.text();
	}
	const url = await addressOf(deps, ref);
	let res: Response;
	try {
		res = await deps.fetch(url);
	} catch (err) {
		throw new Error(unreadableAt(ref.name, err));
	}
	if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
	return res.text();
}

function laneOf(store: SourceStoreLike, laneId: string | undefined): { id: string; type: string; name?: string } | null {
	if (!laneId) return null;
	return store.getState().project.timeline.tracks.find((t) => t.id === laneId) ?? null;
}

function trackName(store: SourceStoreLike, trackId: string): string | undefined {
	return store.getState().project.timeline.tracks.find((t) => t.id === trackId)?.name;
}

/**
 * Put a Sources file on the open timeline. Never throws; a refusal says why
 * in a sentence for the person.
 */
export async function addSourceFileToTimeline(
	ref: SourceFileRef,
	opts: SourceTimelineAdd = {},
	given: Partial<SourceTimelineDeps> = {},
): Promise<SourceTimelineResult> {
	try {
		const deps = await resolveDeps(given);
		let name = ref.name;
		let contentType = ref.contentType;
		if (ref.provider === "Local") {
			const record = ref.fileId ? await deps.readLocal(ref.fileId) : null;
			if (!record) return { ok: false, error: "That file is no longer under Sources → This computer." };
			name = record.name;
			contentType = record.type || contentType;
		} else if (deps.guest() && !WEB_PROVIDERS.has(ref.provider)) {
			// Asked before anything is read: a guest's editor never reaches our server.
			return { ok: false, error: `Sign in to add files from ${PROVIDER_NAMES[ref.provider] ?? ref.provider}.` };
		} else if (deps.guest() && (!ref.url || isOurServer(ref.url))) {
			return { ok: false, error: `${name} is not at an address this tab can read.` };
		}
		if (ref.provider !== "Local" && !deps.guest()) {
			// A row with no way onto the timeline is still draggable; its drop says why.
			const blocked = sourceRowBlocked(ref, { guest: false, accountEditor: true, guestEditor: false });
			if (blocked) return { ok: false, error: blocked };
		}
		const verdict = sourceAddKind(name, contentType, ref.provider === "Local" ? null : ref.url);
		if (!verdict.ok) return { ok: false, error: verdict.error };
		const { kind } = verdict;
		const file: SourceFileRef = { ...ref, name, ...(contentType ? { contentType } : {}) };

		const { store } = deps;
		await untilLoaded(store);
		if (store.getState().generationInProgress) {
			return { ok: false, error: "A generate run has the editor. Add the file when it finishes." };
		}
		const start = Math.max(0, finite(opts.start) ? opts.start : deps.playhead());
		const placement = sourcePlacement(kind, laneOf(store, opts.lane));

		if (isLibraryKind(kind)) {
			if (ref.provider === "Local") return await fromThisComputer(deps, file, kind, opts, start);
			return await fromCloud(deps, file, kind, placement, start);
		}
		const text = await textOf(deps, file);
		if (kind === "svg") return await addSvgFile(deps, file, text, placement, start);
		if (kind === "lottie") return await addLottieFile(deps, file, text, placement, start);
		return await addCaptionsFile(deps, file, text);
	} catch (err) {
		console.warn("[source-timeline-add] the file was not added:", err);
		return { ok: false, error: err instanceof Error ? err.message : "The file could not be added." };
	}
}

async function fromThisComputer(
	deps: SourceTimelineDeps,
	file: SourceFileRef,
	kind: SourceAddKind,
	opts: SourceTimelineAdd,
	start: number,
): Promise<SourceTimelineResult> {
	const local = await deps.addLocal(
		file.fileId ?? "",
		{ start, ...(opts.lane ? { lane: opts.lane } : {}), trimStart: opts.trimStart, duration: opts.duration },
		{ store: deps.store as unknown as TimelineStoreLike, playhead: deps.playhead, placeOnLane: deps.placeOnLane, ...deps.local },
	);
	if (!local.ok) return local;
	return {
		ok: true,
		kind,
		name: local.name,
		provider: "Local",
		clipId: local.clipId,
		trackId: local.trackId,
		trackName: local.trackName,
		mediaId: local.mediaId,
		start: local.start,
		duration: local.duration,
		...(local.movedBecause ? { movedBecause: local.movedBecause } : {}),
		kept: "local",
		...(local.warning ? { warning: local.warning } : {}),
		local,
	};
}

async function fromCloud(
	deps: SourceTimelineDeps,
	file: SourceFileRef,
	kind: "video" | "audio" | "image" | "model",
	placement: SourcePlacement,
	start: number,
): Promise<SourceTimelineResult> {
	const { store } = deps;
	// A split source is listed as its first part: a whole-file add would put that part alone on the timeline.
	if ((kind === "video" || kind === "audio") && file.fileId && CLOUD_PROVIDERS.has(file.provider) && !deps.guest()) {
		const parts = await deps.partCount(file.provider, file.fileId).catch(() => 0);
		if (parts > 1) {
			return {
				ok: false,
				error: `${file.name} is split into ${parts} parts. Open it in the preview and add a range: that add takes it from the part that holds it.`,
			};
		}
	}
	let url: string;
	try {
		url = await addressOf(deps, file);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : `${file.name} has no address to read it from.` };
	}
	const history = store.getState().actionHistory;
	history?.beginGroup?.(`Add ${file.name}`);
	try {
		const imported = await importCloudFile(url, file.name, file.contentType, { fetch: deps.fetch, ...deps.cloud });
		if (!imported.ok) {
			return { ok: false, error: imported.stage === "download" ? unreadableAt(file.name, new Error(imported.error)) : imported.error };
		}
		const { mediaId } = imported;
		const kept = imported.kept;
		if (kind === "model") {
			const add = store.getState().addObject3DClipFromMedia;
			const object = add ? await add(mediaId, file.name) : null;
			if (!object) return { ok: false, error: `${file.name} could not be placed in the 3D scene.` };
			return {
				ok: true,
				kind,
				name: file.name,
				provider: file.provider,
				clipId: object.id,
				trackId: object.trackId,
				trackName: trackName(store, object.trackId),
				mediaId,
				start: object.startTime,
				duration: object.duration,
				kept,
			};
		}
		const before = new Set(store.getState().project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)));
		let movedBecause: string | undefined;
		if (placement.at === "lane") {
			const onLane = await deps.placeOnLane(placement.trackId, mediaId, start);
			if (!onLane.ok) return { ok: false, error: onLane.error || "The clip could not be added." };
			movedBecause = onLane.movedBecause;
		} else {
			const placed = await store.getState().addClipToNewTrack(mediaId, start);
			if (!placed.success) return { ok: false, error: placed.error?.message || "The clip could not be added." };
		}
		const found = newClipFor(store.getState().project.timeline.tracks, mediaId, before);
		if (!found) return { ok: false, error: "The clip did not appear on the timeline." };
		return {
			ok: true,
			kind,
			name: file.name,
			provider: file.provider,
			clipId: found.clip.id,
			trackId: found.track.id,
			trackName: found.track.name,
			mediaId,
			start: found.clip.startTime,
			duration: found.clip.duration,
			...(movedBecause ? { movedBecause } : {}),
			kept,
		};
	} finally {
		history?.endGroup?.();
	}
}

async function addSvgFile(
	deps: SourceTimelineDeps,
	file: SourceFileRef,
	svg: string,
	placement: SourcePlacement,
	start: number,
): Promise<SourceTimelineResult> {
	if (!/<svg[\s>]/i.test(svg)) return { ok: false, error: `${file.name} holds no SVG drawing.` };
	const trackId = placement.at === "graphics" ? placement.trackId : undefined;
	const added = await deps.addSvg({ svg, start, ...(trackId ? { trackId } : {}) });
	return {
		ok: true,
		kind: "svg",
		name: file.name,
		provider: file.provider,
		clipId: added.clipId,
		trackId: added.trackId,
		trackName: trackName(deps.store, added.trackId),
		start: added.start,
		duration: added.duration,
		kept: "inline",
	};
}

async function addLottieFile(
	deps: SourceTimelineDeps,
	file: SourceFileRef,
	text: string,
	placement: SourcePlacement,
	start: number,
): Promise<SourceTimelineResult> {
	if (text.startsWith("PK")) {
		return { ok: false, error: `${file.name} is a dotLottie archive, which the editor does not read. Export the animation as Lottie JSON.` };
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return { ok: false, error: `${file.name} is not a Lottie animation: it is not JSON.` };
	}
	if (!isLottieDocument(json)) return { ok: false, error: `${file.name} is JSON, but not a Lottie animation.` };
	const create = deps.store.getState().createLottieClip;
	if (!create) return { ok: false, error: "This editor cannot place a Lottie animation." };
	const trackId = placement.at === "graphics" ? placement.trackId : undefined;
	const clip = await create({ animationJson: json, startTime: start, ...(trackId ? { trackId } : {}) });
	if (!clip) return { ok: false, error: `${file.name} could not be placed.` };
	return {
		ok: true,
		kind: "lottie",
		name: file.name,
		provider: file.provider,
		clipId: clip.id,
		trackId: clip.trackId,
		trackName: trackName(deps.store, clip.trackId),
		start: clip.startTime,
		duration: clip.duration,
		kept: "inline",
	};
}

async function addCaptionsFile(deps: SourceTimelineDeps, file: SourceFileRef, srt: string): Promise<SourceTimelineResult> {
	const importSRT = deps.store.getState().importSRT;
	if (!importSRT) return { ok: false, error: "This editor cannot import captions." };
	const before = deps.store.getState().project.timeline.subtitles?.length ?? 0;
	const result = await importSRT(srt);
	const after = deps.store.getState().project.timeline.subtitles?.length ?? 0;
	if (!result.success || after <= before) {
		return { ok: false, error: `${file.name} holds no captions the captions import can read.` };
	}
	const row = deps.store.getState().project.timeline.tracks.find((t) => t.type === "captions");
	return {
		ok: true,
		kind: "captions",
		name: file.name,
		provider: file.provider,
		...(row ? { trackId: row.id, trackName: row.name } : {}),
		kept: "inline",
		cueCount: after - before,
	};
}

// ── What a toast says ────────────────────────────────────────────────────

/** The toast's title and line for an add, in the page's language. */
export function describeSourceAdd(added: SourceAdded): { title: string; message: string } {
	const title = added.trackName
		? libraryTextText("uploads.addedTo", { track: added.trackName })
		: libraryTextText("sourceAdd.addedToTimeline");
	switch (added.kind) {
		case "model":
			return { title, message: libraryTextText("sourceAdd.inScene", { name: added.name }) };
		case "captions":
			return {
				title,
				message: libraryTextText("sourceAdd.captions", { count: added.cueCount ?? 0, name: added.name }),
			};
		default: {
			if (added.movedBecause) return { title, message: `${added.name}: ${added.movedBecause}.` };
			return {
				title,
				message:
					typeof added.start === "number"
						? libraryTextText("sourceAdd.at", { name: added.name, seconds: Math.round(added.start * 10) / 10 })
						: added.name,
			};
		}
	}
}
