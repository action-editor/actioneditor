/**
 * Files from this computer, kept by the template they are put in.
 *
 * A file imported in the browser is only a blob. The clip plays, but a save to
 * the template row writes each clip's src from its media item's URL
 * (lib/template/converter.ts, resolveClipSrc), so a clip added with the track
 * "+" Upload, dropped on a lane or dropped on the timeline was saved with no
 * src and came back as "Placeholder Video", without a word. The project-assets
 * import uploaded in the background; the timeline's own entry points did not.
 *
 * Every one of them now hands the file to persistImportedMedia: the upload the
 * assets import makes (uploadAndPersistRecording, the enabled storage
 * destinations, the open media folder, the decoded kind for the library row),
 * shown while it runs, said out loud when it fails, and its URL put on the item
 * when it lands. The clip keeps playing from the blob either way. A save of the
 * template row first settles these (settleLocalMediaForSave): it waits for the
 * uploads under way, retries the failed ones when a person asked for the save,
 * and names every file that is still only in this browser.
 *
 * A guest's project, and a template kept on this device, is saved here with its
 * blobs (services/local-projects.ts): a guest uploads nothing and is told
 * nothing, as before.
 */

import { type MediaItem, type Project, sceneEngine } from "@actioneditor/core";
import { isLocalTemplateId, localMediaIdOf } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { libraryTextText, pageLocale } from "@/lib/i18n/page-text";
import { modelMediaIdOf } from "@/lib/editor/engine-clips-reopen";
import { getMediaBridge } from "../bridges/media-bridge";
import { mediaItemHasSound } from "../editor/library-file-kind";
import { toast, useNotificationStore } from "../stores/notification-store";
import {
	type StorageDestination,
	useProjectMediaStore,
} from "../stores/project-media-store";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";
import { boundTemplateFor } from "./project-template-binding";

/** How long a save a person asked for waits for an upload under way. */
export const SAVE_WAITS_FOR_UPLOAD_MS = 90_000;
/** Files of one drop or pick are imported one after another; one toast for them. */
export const KEPT_LOCAL_NOTICE_DELAY_MS = 1200;

export type LocalOnlyReason =
	/** Its upload is still running. */
	| "uploading"
	/** Its upload failed. */
	| "failed"
	/** Every storage destination was off, so it was never sent. */
	| "kept-local"
	/** Made in this tab by something that does not upload (a generated sound). */
	| "made-here";

export interface LocalOnlyMedia {
	mediaId: string;
	name: string;
	clipIds: string[];
	reason: LocalOnlyReason;
}

interface HeldFile {
	mediaId: string;
	name: string;
	file: Blob;
	state: "uploading" | "failed" | "kept-local";
	/** Settles when the upload under way ends: its URL, or null. */
	upload?: Promise<string | null>;
	/** The project it was added to, to tell a late upload where it belonged. */
	projectId: string;
}

/** The bytes a URL holds, to put it back only on the same file. */
interface Bytes {
	blob?: Blob;
	size: number;
	type: string;
}

/** Files not yet uploaded, by media id. */
const held = new Map<string, HeldFile>();
/**
 * URLs uploaded from this tab, by media id. An undo and redo can bring an item
 * back as it was imported, without the URL put on it since; a save puts it back.
 */
const uploaded = new Map<string, Bytes & { url: string }>();
/** mediaId:reason pairs an autosave has already named. */
const warned = new Set<string>();

/**
 * A URL a reopened template can fetch. `blob:` dies with the tab. `local://`
 * names a file of this browser, which will do for a project saved here, not for
 * a template in the account (unsaved changes brought back hold files so,
 * services/unsaved-copy.ts).
 */
function persistable(url: string | null | undefined): boolean {
	if (!url || url.startsWith("blob:")) return false;
	return !localMediaIdOf(url) || savedOnThisDevice();
}

/**
 * Where a file from this computer is uploaded for this person: the enabled
 * destinations, or null when there is nowhere off this device (a guest, or
 * every cloud destination switched off). The rule uploadAndPersistRecording
 * applies before it uploads anything.
 */
export function cloudUploadDestinations(): StorageDestination[] | null {
	if (!getEditorHost().storage.account) return null;
	const enabled = useProjectMediaStore
		.getState()
		.storageDestinations.filter((d) => d.enabled);
	return enabled.some((d) => d.type !== "local") ? enabled : null;
}

/** The open project is a template kept on this device, whose save keeps blobs. */
function savedOnThisDevice(): boolean {
	return isLocalTemplateId(boundTemplateFor(useProjectStore.getState().project.id));
}

function listNames(names: string[]): string {
	const shown = names.slice(0, 3).map((n) => `“${n}”`);
	const more = names.length - shown.length;
	if (more > 0) return libraryTextText("uploads.andMore", { names: shown.join(", "), count: more });
	if (shown.length <= 1) return shown.join("");
	const locale = pageLocale();
	if (locale !== "en") {
		try {
			return new Intl.ListFormat(locale, { type: "conjunction" }).format(shown);
		} catch {
			// The English join below.
		}
	}
	return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/**
 * What the library row is labelled with: the decoded kind, not the MIME type.
 * A 3D model is uploaded the same way and gets no row (recording-persist.ts).
 */
function decodedKind(mediaId: string): "video" | "audio" | "image" | "model" | undefined {
	const type = useProjectStore.getState().getMediaItem(mediaId)?.type;
	return type === "video" || type === "audio" || type === "image" || type === "model" ? type : undefined;
}

function bytesOf(file: Blob): Bytes {
	return { blob: file, size: file.size, type: file.type };
}

/**
 * Put the uploaded URL on the item, as a store update so the Inspector and
 * autosave see it. Only on the bytes that were uploaded: an item replaced
 * meanwhile holds another file (a reload from this device's store gives the
 * same bytes as a new Blob), and a URL that reached it since is newer.
 */
function placeUrl(mediaId: string, bytes: Bytes, url: string): boolean {
	const { project } = useProjectStore.getState();
	const item = project.mediaLibrary.items.find((m) => m.id === mediaId);
	if (!item?.blob) return false;
	const same =
		item.blob === bytes.blob ||
		(item.blob.size === bytes.size && item.blob.type === bytes.type);
	if (!same) return false;
	if (persistable(item.originalUrl)) return true;
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: {
				...project.mediaLibrary,
				items: project.mediaLibrary.items.map((m) =>
					m.id === mediaId ? { ...m, originalUrl: url } : m,
				),
			},
			modifiedAt: Date.now(),
		},
	});
	return true;
}

// ── what the person sees ─────────────────────────────────────────────────────

/** Names uploading now, by media id: one progress toast for all of them. */
const uploadingNames = new Map<string, string>();
/** Names uploaded since the progress toast went up. */
let doneNames: string[] = [];
let progressId: string | null = null;

function showProgress(): void {
	const notes = useNotificationStore.getState();
	if (progressId) notes.removeNotification(progressId);
	progressId = null;
	const names = [...uploadingNames.values()];
	if (names.length > 0) {
		const one = names.length === 1;
		progressId = notes.addNotification({
			type: "info",
			title: one
				? libraryTextText("uploads.uploadingOne", { name: names[0] })
				: libraryTextText("uploads.uploadingMany", { count: names.length }),
			message: one
				? libraryTextText("uploads.uploadingOneBody")
				: libraryTextText("uploads.uploadingManyBody", { names: listNames(names) }),
			duration: 0,
		});
		return;
	}
	if (doneNames.length > 0) {
		const one = doneNames.length === 1;
		toast.success(
			one
				? libraryTextText("uploads.uploadedOne", { name: doneNames[0] })
				: libraryTextText("uploads.uploadedMany", { count: doneNames.length }),
			libraryTextText(one ? "uploads.uploadedOneBody" : "uploads.uploadedManyBody"),
		);
		doneNames = [];
	}
}

/** An upload another path awaits (a Replace), under the same progress toast. */
export async function withUploadProgress<T>(key: string, name: string, run: () => Promise<T>): Promise<T> {
	uploadingNames.set(key, name);
	showProgress();
	try {
		return await run();
	} finally {
		uploadingNames.delete(key);
		showProgress();
	}
}

function sayNotUploaded(name: string): void {
	useNotificationStore.getState().addNotification({
		type: "error",
		title: libraryTextText("uploads.notUploaded", { name }),
		message: libraryTextText("uploads.notUploadedBody"),
		duration: 12_000,
	});
}

let keptNames: string[] = [];
let keptTimer: ReturnType<typeof setTimeout> | null = null;

/** One toast for the files of one drop or pick that stay in this browser. */
function announceKeptLocal(name: string): void {
	if (savedOnThisDevice()) return;
	keptNames.push(name);
	if (keptTimer) clearTimeout(keptTimer);
	keptTimer = setTimeout(() => {
		const names = keptNames;
		keptNames = [];
		keptTimer = null;
		const one = names.length === 1;
		useNotificationStore.getState().addNotification({
			type: "warning",
			title: one
				? libraryTextText("uploads.keptOne", { name: names[0] })
				: libraryTextText("uploads.keptMany", { count: names.length }),
			message: libraryTextText(one ? "uploads.keptOneBody" : "uploads.keptManyBody", { names: listNames(names) }),
			duration: 12_000,
		});
	}, KEPT_LOCAL_NOTICE_DELAY_MS);
}

// ── uploads ──────────────────────────────────────────────────────────────────

function upload(entry: HeldFile, destinations: StorageDestination[]): Promise<string | null> {
	entry.state = "uploading";
	held.set(entry.mediaId, entry);
	uploadingNames.set(entry.mediaId, entry.name);
	showProgress();
	const run = (async () => {
		let url: string | null = null;
		try {
			const { uploadAndPersistRecording } = await import("./recording-persist");
			url = await uploadAndPersistRecording({
				blob: entry.file,
				filename: entry.name,
				contentType: entry.file.type || "application/octet-stream",
				mediaType: decodedKind(entry.mediaId),
				storageDestinations: destinations,
				folderId: useProjectMediaStore.getState().currentFolderId,
			});
		} catch (err) {
			console.warn(`[local-media] Upload of ${entry.name} failed:`, err);
		}
		uploadingNames.delete(entry.mediaId);
		// A newer attempt, or a replace, owns this media id now.
		if (held.get(entry.mediaId) !== entry) {
			showProgress();
			return url;
		}
		if (url) {
			held.delete(entry.mediaId);
			uploaded.set(entry.mediaId, { ...bytesOf(entry.file), url });
			void useProjectMediaStore.getState().fetchProjectMedia();
			if (placeUrl(entry.mediaId, bytesOf(entry.file), url)) {
				doneNames.push(entry.name);
			} else if (useProjectStore.getState().project.id !== entry.projectId) {
				toast.warning(
					libraryTextText("uploads.lateUpload", { name: entry.name }),
					libraryTextText("uploads.lateUploadBody"),
				);
			}
			showProgress();
			return url;
		}
		entry.state = "failed";
		showProgress();
		sayNotUploaded(entry.name);
		return null;
	})();
	entry.upload = run;
	return run;
}

/**
 * Upload a file this person just imported from their computer, so the template
 * keeps it. Runs in the background; resolves with the URL, or null when there
 * is nowhere to upload or the upload failed (each said in a toast). The clip
 * plays from the blob meanwhile and after a failure.
 */
export function persistImportedMedia(mediaId: string, file: Blob): Promise<string | null> {
	if (!getEditorHost().storage.account) return Promise.resolve(null);
	const item = useProjectStore.getState().getMediaItem(mediaId);
	if (!item) return Promise.resolve(null);
	if (persistable(item.originalUrl)) return Promise.resolve(item.originalUrl ?? null);
	const running = held.get(mediaId);
	if (running?.state === "uploading" && running.file === file && running.upload) {
		return running.upload;
	}
	const entry: HeldFile = {
		mediaId,
		name: (file as File).name || item.name,
		file,
		state: "kept-local",
		projectId: useProjectStore.getState().project.id,
	};
	const destinations = cloudUploadDestinations();
	if (!destinations) {
		held.set(mediaId, entry);
		announceKeptLocal(entry.name);
		return Promise.resolve(null);
	}
	return upload(entry, destinations);
}

/**
 * An upload another path runs for an item already in the project (the
 * recorders, through uploadAndPersistRecording's mediaItemId, which puts the
 * URL on the item itself): a save waits for it like one of these, and a
 * failure is said and held for a retry. `sent`: there was somewhere to send
 * it, so no URL means it failed (else it stayed here by choice).
 */
export function trackMediaUpload(
	mediaId: string,
	blob: Blob,
	name: string,
	run: Promise<string | null>,
	sent: boolean,
): void {
	if (!getEditorHost().storage.account) return;
	const item = useProjectStore.getState().getMediaItem(mediaId);
	if (!item) return;
	const entry: HeldFile = {
		mediaId,
		name,
		// The bytes the item holds, so a retry's URL lands on it.
		file: item.blob ?? blob,
		state: "uploading",
		upload: run,
		projectId: useProjectStore.getState().project.id,
	};
	held.set(mediaId, entry);
	const settle = (url: string | null) => {
		if (held.get(mediaId) !== entry) return;
		if (url) {
			held.delete(mediaId);
			uploaded.set(mediaId, { ...bytesOf(entry.file), url });
			return;
		}
		if (!sent) {
			entry.state = "kept-local";
			announceKeptLocal(name);
			return;
		}
		entry.state = "failed";
		sayNotUploaded(name);
	};
	void run.then(settle, () => settle(null));
}

/**
 * A Replace put new bytes under this media id. With a URL they are uploaded and
 * nothing is held; without one (every destination off) the new file is held
 * like an import that stayed here, and a later save can still upload it.
 */
export function noteReplacedMedia(mediaId: string, file: File, url: string | null): void {
	held.delete(mediaId);
	uploaded.delete(mediaId);
	if (url) {
		uploaded.set(mediaId, { ...bytesOf(file), url });
		return;
	}
	if (!getEditorHost().storage.account) return;
	held.set(mediaId, {
		mediaId,
		name: file.name,
		file,
		state: "kept-local",
		projectId: useProjectStore.getState().project.id,
	});
	announceKeptLocal(file.name);
}

/**
 * A file fetched from where it already lives (a Project media row, a HighLevel
 * file) is imported as bytes, and its URL is what the template keeps: without
 * it the item was a blob like a file from this computer, and a clip using it
 * saved as a placeholder.
 */
export function adoptMediaUrl(mediaId: string, url: string): void {
	const item = useProjectStore.getState().getMediaItem(mediaId);
	// box:// is an old placeholder some saved rows still carry: not an address.
	if (!item?.blob || !persistable(url) || url.startsWith("box://")) return;
	uploaded.set(mediaId, { ...bytesOf(item.blob), url });
	placeUrl(mediaId, bytesOf(item.blob), url);
}

/** A link that may stop working; the template cannot keep it. */
export function isExpiringLink(url: string): boolean {
	try {
		const u = new URL(url);
		// A file of a pasted shared link (lib/share/links.ts) is read from the
		// owner's folder, which they can empty or unshare: a clip on a timeline
		// is kept by a copy (storage-connections plan, D1).
		return u.pathname.startsWith("/api/share-links/file/");
	} catch {
		return false;
	}
}

// ── the timeline's entry points ──────────────────────────────────────────────

/**
 * Import one file from this computer for the timeline (the track "+" Upload, a
 * drop on a lane, a drop on the timeline) and start its upload. Returns the
 * library item, or null when the file was refused, with a toast saying why. An
 * audio lane takes a file only if it has sound (mediaItemHasSound, after the
 * decode: an .mp4 holding only sound is audio, a screen capture often has none).
 */
export async function importLocalFile(
	file: File,
	opts: { audioLane?: boolean } = {},
): Promise<MediaItem | null> {
	const store = useProjectStore.getState();
	const before = new Set(store.project.mediaLibrary.items.map((i) => i.id));
	const result = await store.importMedia(file);
	if (!result.success) {
		toast.error(
			libraryTextText("uploads.couldNotAdd", { name: file.name }),
			result.error?.message || libraryTextText("uploads.unreadable"),
		);
		return null;
	}
	const created = useProjectStore
		.getState()
		.project.mediaLibrary.items.find((i) => !before.has(i.id));
	if (!created) return null;
	if (opts.audioLane && !mediaItemHasSound(created)) {
		await useProjectStore.getState().deleteMedia(created.id);
		toast.error(libraryTextText("uploads.noSound"), libraryTextText("uploads.noSoundBody", { name: file.name }));
		return null;
	}
	void persistImportedMedia(created.id, file);
	return created;
}

/** Each file onto a new track at `time`, as a drop on the empty timeline does. */
export async function addLocalFilesOnNewTracks(files: File[], time: number): Promise<void> {
	for (const file of files) {
		try {
			const item = await importLocalFile(file);
			if (!item) continue;
			await useProjectStore.getState().addClipToNewTrack(item.id, time);
			const track = useProjectStore
				.getState()
				.project.timeline.tracks.find((t) => t.clips.some((c) => c.mediaId === item.id));
			if (track) toast.success(libraryTextText("uploads.addedTo", { track: track.name }), file.name);
		} catch (err) {
			console.error("[local-media] A dropped file could not be added:", err);
		}
	}
}

const PREVIEW_SELECTOR = '[data-tour="preview"]';

type DropTarget = { closest?: (selector: string) => unknown; tagName?: string; type?: string } | null;

/**
 * A file dropped where nothing takes it (the preview, a panel) opened in the
 * tab, leaving the editor and whatever was not yet saved. While the timeline
 * is up, the preview takes files onto new tracks at the playhead, as the empty
 * timeline does, and anywhere else refuses them. The zones that take files
 * (the lanes, the timeline, Project media, a file input) are left to it.
 */
export function watchStrayFileDrops(playhead: () => number): () => void {
	if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
		return () => {};
	}
	const unhandled = (e: DragEvent) => {
		if (e.defaultPrevented || !Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
			return null;
		}
		const target = e.target as DropTarget;
		if (target?.tagName === "INPUT" && target.type === "file") return null;
		return { overPreview: typeof target?.closest === "function" && !!target.closest(PREVIEW_SELECTOR) };
	};
	const onDragOver = (e: DragEvent) => {
		const stray = unhandled(e);
		if (!stray) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = stray.overPreview ? "copy" : "none";
	};
	const onDrop = (e: DragEvent) => {
		const stray = unhandled(e);
		if (!stray) return;
		e.preventDefault();
		if (stray.overPreview) {
			void addLocalFilesOnNewTracks(Array.from(e.dataTransfer?.files ?? []), playhead());
		}
	};
	window.addEventListener("dragover", onDragOver);
	window.addEventListener("drop", onDrop);
	return () => {
		window.removeEventListener("dragover", onDragOver);
		window.removeEventListener("drop", onDrop);
	};
}

/**
 * What a file from this computer is once decoded, before it goes anywhere: the
 * kind its library row is labelled with, and whether it has sound. Null when
 * this page cannot decode (the media engine is not up); the caller then goes by
 * the MIME type, as before.
 */
export async function probeLocalFile(
	file: File,
): Promise<{ kind: "video" | "audio" | "image"; hasSound: boolean } | null> {
	if (file.type.startsWith("image/")) return { kind: "image", hasSound: false };
	if (file.type.startsWith("audio/")) return { kind: "audio", hasSound: true };
	const bridge = getMediaBridge();
	if (!bridge.isInitialized()) return null;
	const info = await bridge.extractMetadata(file).catch(() => null);
	if (!info) return null;
	// The store's own rule (project-store importMedia): a picture makes a
	// video, sound alone makes audio.
	const kind = info.hasVideo ? "video" : info.hasAudio ? "audio" : "image";
	return {
		kind,
		hasSound: mediaItemHasSound({ type: kind, metadata: { channels: info.channels || 0 } }),
	};
}

/** Whether this media plays as sound: an audio item, or one used on an audio track. */
export function mediaPlaysAsSound(mediaId: string): boolean {
	const { project } = useProjectStore.getState();
	if (project.mediaLibrary.items.find((m) => m.id === mediaId)?.type === "audio") return true;
	return project.timeline.tracks.some(
		(t) => t.type === "audio" && t.clips.some((c) => c.mediaId === mediaId),
	);
}

// ── the save ─────────────────────────────────────────────────────────────────

function onlyInThisBrowser(item: MediaItem, items: Map<string, MediaItem>): boolean {
	if (item.isPlaceholder || item.isPending || !item.blob) return false;
	if (persistable(item.originalUrl)) return false;
	// A prepared upscale with no URL of its own is saved as its long parent.
	const parent = item.sourceLineage ? items.get(item.sourceLineage.parentMediaId) : undefined;
	return !persistable(parent?.originalUrl);
}

type ClipRecords = Record<string, Record<string, unknown>>;

/** A 3D object, as far as the save's check reads it. */
interface ObjectLike {
	id: string;
	source?: unknown;
}

/**
 * Media on the timeline that a save to the template row cannot keep: a file
 * with no URL, only bytes in this tab. Its clips come back empty (or with the
 * file they had before a Replace) when the template is reopened.
 *
 * A 3D object's model file too: a save writes its address on the object
 * (modelSrc, lib/editor/engine-clips-reopen.ts) and an open has no other way to it.
 * This check left models out from its start (212d1c357, 2026-11-19), so a save
 * neither waited for a model's upload nor retried or named one that failed,
 * and an object saved before its upload landed reopened with no model.
 */
export function mediaOnlyInThisBrowser(
	project: Project = useProjectStore.getState().project,
	objects: readonly ObjectLike[] = sceneEngine.getAllObjectClips(),
): LocalOnlyMedia[] {
	const items = new Map(project.mediaLibrary.items.map((m) => [m.id, m]));
	const shot = (project as { _shotstack?: { rawClipData?: ClipRecords; htmlClipData?: ClipRecords } })
		._shotstack;
	const metaRaw = useShotstackMetadataStore.getState().getMetadata().rawClipData;
	const found = new Map<string, LocalOnlyMedia>();
	for (const track of project.timeline.tracks) {
		for (const clip of track.clips) {
			const item = items.get(clip.mediaId);
			if (!item || !onlyInThisBrowser(item, items)) continue;
			// Saved by other means: the save synthesizes and hosts narration, and
			// an HTML clip's stand-in is written from its own record.
			const raw = shot?.rawClipData?.[clip.id] ?? metaRaw?.[clip.id];
			const asset = raw?.originalAsset as { type?: unknown } | undefined;
			if (asset?.type === "text-to-speech" || shot?.htmlClipData?.[clip.id]) continue;
			const entry = found.get(item.id) ?? {
				mediaId: item.id,
				name: item.name,
				clipIds: [],
				reason: held.get(item.id)?.state ?? "made-here",
			};
			entry.clipIds.push(clip.id);
			found.set(item.id, entry);
		}
	}
	for (const object of objects) {
		const mediaId = modelMediaIdOf(object.source);
		const item = mediaId ? items.get(mediaId) : undefined;
		if (!item || !onlyInThisBrowser(item, items)) continue;
		const entry = found.get(item.id) ?? {
			mediaId: item.id,
			name: item.name,
			clipIds: [],
			reason: held.get(item.id)?.state ?? "made-here",
		};
		entry.clipIds.push(object.id);
		found.set(item.id, entry);
	}
	return [...found.values()];
}

function warnLocalOnly(left: LocalOnlyMedia[], everyTime: boolean): void {
	// An autosave names each file once, and says nothing of an upload whose
	// progress is already on screen.
	const show = everyTime
		? left
		: left.filter((m) => m.reason !== "uploading" && !warned.has(`${m.mediaId}:${m.reason}`));
	if (show.length === 0) return;
	for (const m of show) warned.add(`${m.mediaId}:${m.reason}`);
	const names = (reason: LocalOnlyReason) =>
		show.filter((m) => m.reason === reason).map((m) => m.name);
	const parts: string[] = [];
	const uploading = names("uploading");
	if (uploading.length) {
		parts.push(
			libraryTextText(uploading.length === 1 ? "uploads.stillUploadingOne" : "uploads.stillUploadingMany", {
				names: listNames(uploading),
			}),
		);
	}
	const failed = names("failed");
	if (failed.length) {
		parts.push(libraryTextText("uploads.failedList", { names: listNames(failed) }));
	}
	const kept = names("kept-local");
	if (kept.length) {
		parts.push(libraryTextText("uploads.keptList", { names: listNames(kept) }));
	}
	const made = names("made-here");
	if (made.length) {
		parts.push(libraryTextText("uploads.madeHere", { names: listNames(made) }));
	}
	const n = show.length;
	useNotificationStore.getState().addNotification({
		type: "warning",
		title: n === 1 ? libraryTextText("uploads.missingOne") : libraryTextText("uploads.missingMany", { count: n }),
		message: libraryTextText(n === 1 ? "uploads.missingOneBody" : "uploads.missingManyBody", { details: parts.join(" ") }),
		duration: 15_000,
	});
}

/**
 * Before a save to the template row. `wait`: wait (up to `waitMs`, default
 * SAVE_WAITS_FOR_UPLOAD_MS) for the uploads under way, so the save carries
 * their URLs. `retry`: upload again what failed, or what was held while every
 * destination was off and can go now. Then every file still only in this
 * browser is named in a warning: each time for a save a person asked for
 * (`warnEveryTime`), once per file for autosave. Never throws: the save goes on.
 */
export async function settleLocalMediaForSave(opts: {
	wait: boolean;
	retry: boolean;
	warnEveryTime: boolean;
	waitMs?: number;
}): Promise<LocalOnlyMedia[]> {
	try {
		if (!getEditorHost().storage.account) return [];
		let left = mediaOnlyInThisBrowser();
		if (left.length === 0) return left;
		// An undo and redo can bring an item back without the URL put on it.
		let restored = false;
		for (const media of left) {
			const done = uploaded.get(media.mediaId);
			if (done && placeUrl(media.mediaId, done, done.url)) restored = true;
		}
		if (restored) left = mediaOnlyInThisBrowser();
		const destinations = opts.retry ? cloudUploadDestinations() : null;
		const running: Promise<unknown>[] = [];
		for (const media of left) {
			const entry = held.get(media.mediaId);
			if (!entry) continue;
			if (entry.state === "uploading" && entry.upload) {
				running.push(entry.upload);
			} else if (destinations) {
				running.push(upload(entry, destinations));
			}
		}
		if (opts.wait && running.length > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.allSettled(running),
				new Promise((resolve) => {
					timer = setTimeout(resolve, opts.waitMs ?? SAVE_WAITS_FOR_UPLOAD_MS);
				}),
			]);
			if (timer) clearTimeout(timer);
			left = mediaOnlyInThisBrowser();
		}
		warnLocalOnly(left, opts.warnEveryTime);
		return left;
	} catch (err) {
		console.warn("[local-media] Could not check the files only in this browser:", err);
		return [];
	}
}
