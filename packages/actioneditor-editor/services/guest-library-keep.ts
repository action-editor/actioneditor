/**
 * A guest's library media that no clip uses is stored on This computer (the
 * owner's decision, 2026-11-20). A saved edit names only the files its clips
 * use, so before this an imported file, a recording, a generated picture or a
 * photo export left in the library was gone after a reload, and the next
 * load's sweep freed its blob.
 *
 * The rule, for a guest only:
 *
 * - A library item that no clip uses (by its id or by its blob) becomes a file
 *   under Sources → This computer once it has sat in the library unused for
 *   KEEP_DELAY_MS, and at every save. A drop on the timeline places its clip
 *   at once, so it is never kept. A 3D model file is an item like the others,
 *   and a 3D object drawing it is a clip on it (modelIdsInUse).
 * - The file is the editor's own blob in `openreel-db` (`mediaBlobId` on the
 *   record, read by getLocalFile): nothing is copied. An import writes its
 *   blob there; a blob the editor holds only in memory waits for the next
 *   save, which writes it there (assignLocalMediaUrls), so the bytes are
 *   written once either way.
 * - An item already on This computer is not kept again: the file kept for its
 *   blob, a file it was made from (`mediaIds`), or a file of the same name and size.
 * - A save lists the kept items with the project (`library` on its row,
 *   services/local-projects.ts), and opening the project puts the ones still on
 *   This computer back in the library, from the same blobs.
 *
 * Removing an item from the library leaves its file on This computer, and the
 * project stops listing it. Removing the file from This computer frees the
 * blob unless a clip or the open project still has it; the open library keeps
 * such an item for the session, it is not kept again, and the next open leaves
 * it out (the sweep then frees the blob). The sweep and deleteMedia never free
 * a blob a file here is (blobsKeptOnThisComputer in stores/project-store/helpers.ts).
 *
 * Nothing here talks to a server.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { checkHeadroom, type MediaMetadata, type MediaRecord, readDiskHeadroom, sceneEngine } from "@actioneditor/core";
import { localMediaIdOf, localMediaUrl } from "@/lib/editor/session";
import { toast } from "../stores/notification-store";
import { type LocalLibraryEntry, localTemplatesNameBlob, readLocalTemplate } from "./local-projects";
import {
	addLocalMediaBlob,
	isLocalSourceFile,
	type LocalSourceLink,
	listLocalSourceLinks,
	localSourcesBlocked,
	subscribeLocalSources,
} from "./local-sources";
import { AVATAR_MEDIA_PROJECT } from "./local-avatars";
import { STORYLINE_MEDIA_PROJECT } from "./local-storylines";
import { BRAND_MEDIA_PROJECT } from "./local-brand-media";
import { deleteMediaBlob, loadMediaRecord, saveMediaBlob } from "./media-storage";

/** How long an item sits in the library with no clip before it is kept. */
export const KEEP_DELAY_MS = 1500;

/** The fields of a library item the rule reads. */
export interface KeepItem {
	readonly id: string;
	readonly name: string;
	readonly type: string;
	readonly blob?: Blob | null;
	readonly originalUrl?: string;
	readonly metadata?: Partial<MediaMetadata> | null;
	readonly isPlaceholder?: boolean;
	readonly isPending?: boolean;
	readonly generationError?: boolean;
	readonly sourceFile?: { readonly lastModified?: number } | null;
}

/** The fields of a track the rule reads. */
export interface KeepTrack {
	readonly clips?: ReadonlyArray<{ readonly mediaId?: string | null }> | null;
}

export interface KeepProject {
	readonly id: string;
	readonly mediaLibrary: { readonly items: readonly KeepItem[] };
	readonly timeline: { readonly tracks: readonly KeepTrack[] };
}

// ── The rule ─────────────────────────────────────────────────────────────

/** The blob an item's bytes are under in `openreel-db`: the one its `local://` src names, else its own id. */
export function blobIdOf(item: Pick<KeepItem, "id" | "originalUrl">): string {
	return localMediaIdOf(item.originalUrl) ?? item.id;
}

function sizeOf(item: KeepItem): number {
	return item.blob?.size ?? item.metadata?.fileSize ?? 0;
}

const KIND_MIME: Record<string, string> = {
	video: "video/mp4",
	audio: "audio/mpeg",
	image: "image/png",
	model: "model/gltf-binary",
};

/** The file type it is kept as: the blob's own, else its kind's. */
export function mimeOf(item: KeepItem): string {
	return item.blob?.type || KIND_MIME[item.type] || "application/octet-stream";
}

const KEPT_KINDS = new Set(Object.keys(KIND_MIME));

/** Media or a 3D model file with its bytes in hand, and no generation still running or failed. */
function keepable(item: KeepItem): boolean {
	if (item.isPlaceholder || item.isPending || item.generationError) return false;
	if (!KEPT_KINDS.has(item.type)) return false;
	if (!item.blob || item.blob.size <= 0) return false;
	return isLocalSourceFile(item.name, mimeOf(item));
}

/**
 * The library items the open project's 3D objects draw (their model file's
 * item id). An object is a clip on its model as a track clip is on its media,
 * but it lives in the scene engine, not on a track.
 */
export function modelIdsInUse(): string[] {
	try {
		return sceneEngine.getAllObjectClips().flatMap((clip) => {
			const id = (clip.source as { mediaId?: unknown } | undefined)?.mediaId;
			return typeof id === "string" && id ? [id] : [];
		});
	} catch {
		return [];
	}
}

/**
 * The library items no clip uses, by id or by blob, that can be files on This
 * computer. `alsoUsed`: item ids something other than a track clip uses (modelIdsInUse).
 */
export function libraryOnlyItems<T extends KeepItem>(
	items: readonly T[],
	tracks: readonly KeepTrack[],
	alsoUsed: Iterable<string> = [],
): T[] {
	const usedIds = new Set<string>(alsoUsed);
	for (const track of tracks) {
		for (const clip of track.clips ?? []) if (clip?.mediaId) usedIds.add(clip.mediaId);
	}
	const usedBlobs = new Set(items.filter((item) => usedIds.has(item.id)).map(blobIdOf));
	return items.filter((item) => !usedIds.has(item.id) && !usedBlobs.has(blobIdOf(item)) && keepable(item));
}

/**
 * The file on This computer an item already is: the one kept for its blob, one
 * it was made from (linked by id), or one of the same name and size.
 */
export function fileForItem(item: KeepItem, files: readonly LocalSourceLink[]): LocalSourceLink | null {
	const blobId = blobIdOf(item);
	const size = sizeOf(item);
	return (
		files.find((f) => f.mediaBlobId === blobId) ??
		files.find((f) => f.mediaIds.includes(item.id) || f.mediaIds.includes(blobId)) ??
		files.find((f) => size > 0 && f.size === size && f.name === item.name) ??
		null
	);
}

/** The file keeping an item on its blob would make, as fileForItem matches it. */
export function keptFileFor(item: KeepItem, blobId: string): LocalSourceLink {
	return { id: "", name: item.name, size: sizeOf(item), mediaIds: [item.id, blobId], mediaBlobId: blobId };
}

export interface KeepPlan<T> {
	/** Items to keep now, each with the blob its file is. */
	keep: Array<{ item: T; blobId: string }>;
	/** Library-only items that a file on This computer already is. */
	present: T[];
	/** Items an item in `keep` will be once kept: the same blob, or the same name and size. */
	sameAs: T[];
}

/**
 * What to keep: each library-only item that is not on This computer yet,
 * once (one blob, or one name and size, is one file), apart from those whose
 * file was removed from This computer this session (`released`).
 */
export function planLibraryKeep<T extends KeepItem>(input: {
	items: readonly T[];
	tracks: readonly KeepTrack[];
	files: readonly LocalSourceLink[];
	released?: ReadonlySet<string>;
	/** Item ids used other than by a track clip (modelIdsInUse). */
	alsoUsed?: Iterable<string>;
}): KeepPlan<T> {
	const planned: LocalSourceLink[] = [];
	const plan: KeepPlan<T> = { keep: [], present: [], sameAs: [] };
	for (const item of libraryOnlyItems(input.items, input.tracks, input.alsoUsed)) {
		const blobId = blobIdOf(item);
		if (input.released?.has(blobId)) continue;
		if (fileForItem(item, input.files)) plan.present.push(item);
		else if (fileForItem(item, planned)) plan.sameAs.push(item);
		else {
			plan.keep.push({ item, blobId });
			planned.push(keptFileFor(item, blobId));
		}
	}
	return plan;
}

/** What a save lists with the project: each library-only item on This computer (`kept`: their blobs), once. */
export function libraryEntriesFor(
	items: readonly KeepItem[],
	tracks: readonly KeepTrack[],
	kept: ReadonlySet<string>,
	alsoUsed: Iterable<string> = [],
): LocalLibraryEntry[] {
	const seen = new Set<string>();
	const out: LocalLibraryEntry[] = [];
	for (const item of libraryOnlyItems(items, tracks, alsoUsed)) {
		const blobId = blobIdOf(item);
		if (!kept.has(blobId) || seen.has(blobId)) continue;
		seen.add(blobId);
		out.push({ blobId, name: item.name, type: item.type as LocalLibraryEntry["type"] });
	}
	return out;
}

/**
 * The listed items an open puts back in the library: not in it already, with
 * their blob still here (`stored`: its size by blob id), and still a file on
 * This computer. A file removed there takes its item out of the project.
 */
export function restorableEntries(input: {
	entries: readonly LocalLibraryEntry[];
	items: readonly Pick<KeepItem, "id" | "originalUrl">[];
	files: readonly LocalSourceLink[];
	stored: ReadonlyMap<string, number>;
}): LocalLibraryEntry[] {
	const have = new Set(input.items.flatMap((item) => [item.id, blobIdOf(item)]));
	const out: LocalLibraryEntry[] = [];
	for (const entry of input.entries) {
		const size = input.stored.get(entry.blobId);
		if (have.has(entry.blobId) || size === undefined) continue;
		const onThisComputer = input.files.some(
			(f) =>
				f.mediaBlobId === entry.blobId ||
				f.mediaIds.includes(entry.blobId) ||
				(size > 0 && f.size === size && f.name === entry.name),
		);
		if (!onThisComputer) continue;
		have.add(entry.blobId);
		out.push(entry);
	}
	return out;
}

/** Whether the open project still has this blob, on a clip or in the library. */
export function projectHasBlob(items: readonly Pick<KeepItem, "id" | "originalUrl">[], blobId: string): boolean {
	return items.some((item) => item.id === blobId || blobIdOf(item) === blobId);
}

// ── This page's state ────────────────────────────────────────────────────

interface KeepState {
	project: KeepProject;
	generationInProgress?: boolean;
}

/** The project store, as watchGuestLibrary reads it. */
export interface KeepStore {
	getState(): KeepState;
	subscribe(listener: (state: KeepState, prev: KeepState) => void): () => void;
}

/** The guest editor's store, while it is watched. */
let openStore: KeepStore | null = null;
/** Blobs known to be files on This computer: kept, or found there, this session. */
const onThisComputer = new Set<string>();
/** Blobs whose file was removed from This computer this session: not kept again. */
const released = new Set<string>();
/** Failures said, by blob and reason: each is said once and tried again quietly at the next change or save. */
const said = new Set<string>();
let queue: Promise<void> = Promise.resolve();

/** An item that was not kept, and why, in a sentence the person can act on. */
interface Failure {
	blobId: string;
	reason: "room" | "store";
	name: string;
	why: string;
}

/** One toast for a run's new failures; the ones already said stay quiet. */
function tell(failures: readonly Failure[]): void {
	const fresh = failures.filter((f) => !said.has(`${f.blobId}:${f.reason}`));
	const [first] = fresh;
	if (!first) return;
	for (const f of fresh) said.add(`${f.blobId}:${f.reason}`);
	const what =
		fresh.length === 1 ? first.name : libraryTextText("guestKeep.andMore", { name: first.name, count: fresh.length - 1 });
	toast.warning(
		libraryTextText("guestKeep.title"),
		libraryTextText("guestKeep.body", { what, why: first.why }),
		undefined,
		{ key: "guest-library-keep" },
	);
}

function storeRefusal(): string {
	return localSourcesBlocked()
		? libraryTextText("guestKeep.olderTab")
		: libraryTextText("guestKeep.notSaved");
}

function fullMetadata(item: KeepItem, blob: Blob): MediaMetadata {
	return {
		duration: 0,
		width: 0,
		height: 0,
		frameRate: 0,
		codec: "",
		sampleRate: 0,
		channels: 0,
		...(item.metadata ?? {}),
		fileSize: blob.size,
	};
}

/**
 * One item: the file that names its blob in `openreel-db`. "later" when the
 * blob is not there yet and `write` is false: an import writes its file there
 * a moment after the item appears, and a blob the editor holds only in memory
 * is written by the next save (assignLocalMediaUrls), so between saves
 * nothing writes the bytes a second time. A save passes `write`, after its
 * own writes: a blob still missing then is written here once. Null when kept.
 */
async function keepOne(
	projectId: string,
	item: KeepItem,
	blobId: string,
	write: boolean,
): Promise<Failure | "later" | null> {
	const blob = item.blob;
	if (!blob) return null;
	const failed = (reason: Failure["reason"], why: string): Failure => ({ blobId, reason, name: item.name, why });
	const stored = await loadMediaRecord(blobId).catch(() => null);
	if (!stored?.blob) {
		if (!write) return "later";
		const room = checkHeadroom({
			requiredBytes: blob.size,
			headroom: await readDiskHeadroom(),
			operation: `keep ${item.name} on This computer`,
		});
		if (!room.ok) return failed("room", room.message);
		try {
			await saveMediaBlob(projectId, blobId, blob, fullMetadata(item, blob));
		} catch (err) {
			const full = (err as { code?: string })?.code === "QUOTA_EXCEEDED";
			return failed(
				"room",
				full ? "Browser storage is full: free up disk space, then save again." : "This browser did not save it.",
			);
		}
	}
	const added = await addLocalMediaBlob({
		mediaBlobId: blobId,
		name: item.name,
		size: blob.size,
		type: mimeOf(item),
		lastModified: item.sourceFile?.lastModified,
		mediaIds: [item.id, blobId],
	});
	return added ? null : failed("store", storeRefusal());
}

/** Keeps what it can; resolves to how many items wait for their blob to be written. */
async function keepNow(project: KeepProject, write: boolean): Promise<number> {
	const { items } = project.mediaLibrary;
	const { tracks } = project.timeline;
	const alsoUsed = modelIdsInUse();
	const pending = libraryOnlyItems(items, tracks, alsoUsed).filter((item) => {
		const blobId = blobIdOf(item);
		return !onThisComputer.has(blobId) && !released.has(blobId);
	});
	if (!pending.length) return 0;
	const files = await listLocalSourceLinks();
	if (!files) {
		tell(pending.map((item) => ({ blobId: blobIdOf(item), reason: "store", name: item.name, why: storeRefusal() })));
		return 0;
	}
	const plan = planLibraryKeep({ items, tracks, files, released, alsoUsed });
	for (const item of plan.present) onThisComputer.add(blobIdOf(item));
	const failures: Failure[] = [];
	const kept: LocalSourceLink[] = [];
	let waiting = 0;
	for (const { item, blobId } of plan.keep) {
		const result = await keepOne(project.id, item, blobId, write);
		if (result === "later") waiting += 1;
		else if (result) failures.push(result);
		else {
			onThisComputer.add(blobId);
			kept.push(keptFileFor(item, blobId));
		}
	}
	// An item another one was kept for is on This computer now; one whose
	// other was not kept is tried again with the next run.
	for (const item of plan.sameAs) if (fileForItem(item, kept)) onThisComputer.add(blobIdOf(item));
	tell(failures);
	return waiting;
}

/**
 * Keep this project's library-only items on This computer. One run at a time;
 * never throws. Resolves to how many wait for their blob (see keepOne).
 */
export function keepLibraryOnThisComputer(project: KeepProject, opts: { write?: boolean } = {}): Promise<number> {
	const run = queue
		.then(() => keepNow(project, opts.write === true))
		.catch((err) => {
			console.warn("[guest-library-keep] the library was not kept on This computer:", err);
			return 0;
		});
	queue = run.then(() => undefined);
	return run;
}

/**
 * At a guest's save, after it wrote the project's blobs: keep the
 * library-only items now, and return what the saved project lists (`library`
 * on its row). Undefined while a generation run has the store, whose project
 * is not the guest's: the row keeps the list it has.
 */
export async function keepLibraryForSave(
	project: KeepProject,
	opts: { generating?: boolean } = {},
): Promise<LocalLibraryEntry[] | undefined> {
	if (opts.generating) return undefined;
	await keepLibraryOnThisComputer(project, { write: true });
	const kept = new Set([...onThisComputer].filter((id) => !released.has(id)));
	return libraryEntriesFor(project.mediaLibrary.items, project.timeline.tracks, kept, modelIdsInUse());
}

/** How often the watcher looks again for blobs an import is still writing, and for how many tries. */
const BLOB_RETRY_MS = 3000;
const BLOB_RETRIES = 20;

/**
 * Keep the guest's library on This computer as it changes: a moment after the
 * project last changed, never while a generation run has the store, and again
 * when the files there change (an older tab let go of them). Returns the stop.
 */
export function watchGuestLibrary(store: KeepStore): () => void {
	openStore = store;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	let retries = 0;
	const schedule = (delay = KEEP_DELAY_MS) => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = null;
			const state = store.getState();
			if (stopped || state.generationInProgress || !state.project) return;
			void keepLibraryOnThisComputer(state.project).then((waiting) => {
				if (stopped || waiting === 0 || timer || retries >= BLOB_RETRIES) return;
				retries += 1;
				schedule(BLOB_RETRY_MS);
			});
		}, delay);
	};
	const changed = () => {
		retries = 0;
		schedule();
	};
	const stopStore = store.subscribe((state, prev) => {
		if (state.project !== prev.project || state.generationInProgress !== prev.generationInProgress) changed();
	});
	const stopFiles = subscribeLocalSources(changed);
	schedule();
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
		stopStore();
		stopFiles();
		if (openStore === store) openStore = null;
	};
}

/** A library item rebuilt from its blob, shaped as the converter builds one (lib/template/converter.ts ORMediaItem). */
export interface RestoredLibraryItem {
	id: string;
	name: string;
	type: LocalLibraryEntry["type"];
	fileHandle: null;
	blob: Blob;
	metadata: MediaMetadata;
	thumbnailUrl: null;
	waveformData: null;
	originalUrl: string;
	isPlaceholder: false;
}

/**
 * Opening a project saved on this device: the library items it lists that
 * are still files on This computer go back in the library, on the blobs
 * already here, under their blob's id. Nothing is copied.
 */
export async function restoreKeptLibrary<T extends Pick<KeepItem, "id" | "originalUrl">>(
	items: readonly T[],
	templateId: string,
): Promise<Array<T | RestoredLibraryItem>> {
	const entries = (await readLocalTemplate(templateId).catch(() => null))?.library ?? [];
	if (!entries.length) return [...items];
	const files = await listLocalSourceLinks();
	if (!files) return [...items];
	const records = new Map<string, MediaRecord>();
	for (const entry of entries) {
		const record = await loadMediaRecord(entry.blobId).catch(() => null);
		if (record?.blob) records.set(entry.blobId, record);
	}
	const stored = new Map([...records].map(([id, record]) => [id, record.blob.size]));
	const back: RestoredLibraryItem[] = [];
	for (const entry of restorableEntries({ entries, items, files, stored })) {
		const record = records.get(entry.blobId);
		if (!record) continue;
		back.push({
			id: entry.blobId,
			name: entry.name,
			type: entry.type,
			fileHandle: null,
			blob: record.blob,
			metadata: record.metadata,
			thumbnailUrl: null,
			waveformData: null,
			originalUrl: localMediaUrl(entry.blobId),
			isPlaceholder: false,
		});
		onThisComputer.add(entry.blobId);
	}
	return [...items, ...back];
}

/**
 * A file was removed from This computer (deleteLocalSource). The open
 * project's items that were that file are not kept again this session, and
 * its next save does not list them. A file that was an editor media blob
 * frees it, unless the open project, another file or a project saved here
 * still has it, or a generation run has the store (the guest's own project
 * is out of view until it ends); a blob kept then is freed by the sweep of
 * its project's next open, once nothing has it.
 */
export async function releaseLocalSourceFile(file: LocalSourceLink): Promise<"freed" | "kept" | "none"> {
	const state = openStore?.getState() ?? null;
	const items = state?.project?.mediaLibrary?.items ?? [];
	for (const item of items) {
		if (!fileForItem(item, [file])) continue;
		released.add(blobIdOf(item));
		onThisComputer.delete(blobIdOf(item));
	}
	const blobId = file.mediaBlobId;
	if (!blobId) return "none";
	released.add(blobId);
	onThisComputer.delete(blobId);
	if (state?.generationInProgress || projectHasBlob(items, blobId)) return "kept";
	const others = await listLocalSourceLinks();
	if (!others || others.some((f) => f.mediaBlobId === blobId)) return "kept";
	if ((await localTemplatesNameBlob(blobId)) !== false) return "kept";
	// A brand guide's logo or watermark, or an avatar's picture or video, outlives any file made of it.
	const record = await loadMediaRecord(blobId).catch(() => null);
	// A guest's storyline still or clip too (local-storylines.ts).
	if (
		record?.projectId === BRAND_MEDIA_PROJECT ||
		record?.projectId === AVATAR_MEDIA_PROJECT ||
		record?.projectId === STORYLINE_MEDIA_PROJECT
	) {
		return "kept";
	}
	await deleteMediaBlob(blobId);
	return "freed";
}
