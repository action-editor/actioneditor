/**
 * The editor's side of the desktop app's project library
 * (lib/desktop/node/library.ts, reached through the bridge).
 *
 * In the app, device projects and their media are files in the user's
 * Documents folder, not rows in the browser's IndexedDB: the app shows the
 * editor from two web origins and only files are shared between them. The
 * project functions here have the shapes of the device store's own
 * (packages/actioneditor-editor/services/local-projects.ts), so that store can hand
 * over to them when `desktopLibrary()` answers.
 *
 * Media comes in two kinds:
 *   - `local://<id>`  a file with no other home (a recording, a voiceover, a
 *                     generated image): its bytes are kept in the project's
 *                     `media/` folder.
 *   - `disk://<id>`   a file the user brought in from this computer: used
 *                     where it is, never copied. If it moves, the editor
 *                     shows its placeholder and the user points at it again.
 */
import { type DesktopLibrary, type DesktopLinkedFile, type DesktopProjectRow, type DesktopProjectSummary, desktopBridge } from "./bridge";

export const DISK_MEDIA_SCHEME = "disk://";

export function diskMediaUrl(linkId: string): string {
	return `${DISK_MEDIA_SCHEME}${linkId}`;
}

/** The link id a `disk://` src names, or null for any other src. */
export function diskMediaIdOf(src: string | null | undefined): string | null {
	if (!src || !src.startsWith(DISK_MEDIA_SCHEME)) return null;
	const id = src.slice(DISK_MEDIA_SCHEME.length).trim();
	return /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/.test(id) ? id : null;
}

/** The library, when this page is inside a desktop app that has one. */
export function desktopLibrary(): DesktopLibrary | null {
	return desktopBridge()?.library ?? null;
}

export function listLibraryProjects(): Promise<DesktopProjectSummary[]> {
	return desktopLibrary()?.list() ?? Promise.resolve([]);
}

export function readLibraryProject(id: string): Promise<DesktopProjectRow | null> {
	return desktopLibrary()?.read(id) ?? Promise.resolve(null);
}

/** Save a project. Throws when the app could not write it: a save that did not happen must not look like one that did. */
export async function writeLibraryProject(opts: {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	savedToAccountId?: string | null;
}): Promise<DesktopProjectRow> {
	const library = desktopLibrary();
	if (!library) throw new Error("This is not the desktop app");
	const row = await library.write(opts);
	if (!row) throw new Error("The project could not be saved to this computer");
	return row;
}

/** Keep a media file's bytes in the project's folder. Answers false when it could not be written. */
export async function saveLibraryMedia(
	projectId: string,
	mediaId: string,
	blob: Blob,
	info: { name?: string; metadata?: Record<string, unknown> | null } = {},
): Promise<boolean> {
	const library = desktopLibrary();
	const url = await library?.mediaUploadUrl(projectId, mediaId);
	if (!url) return false;
	const query = new URLSearchParams();
	if (info.name) query.set("name", info.name);
	if (info.metadata) query.set("metadata", JSON.stringify(info.metadata));
	try {
		const res = await fetch(`${url}&${query.toString()}`, {
			method: "PUT",
			headers: { "content-type": blob.type || "application/octet-stream" },
			body: blob,
		});
		return res.ok;
	} catch {
		return false;
	}
}

export interface LibraryMedia {
	blob: Blob;
	name: string;
	metadata: Record<string, unknown> | null;
}

/** A project's own media file, read back as a blob, or null when it is not there. */
export async function loadLibraryMedia(projectId: string, mediaId: string): Promise<LibraryMedia | null> {
	const media = await desktopLibrary()?.media(projectId, mediaId);
	if (!media) return null;
	try {
		const res = await fetch(media.url);
		if (!res.ok) return null;
		const bytes = await res.blob();
		return { blob: media.type && bytes.type !== media.type ? bytes.slice(0, bytes.size, media.type) : bytes, name: media.name, metadata: media.metadata };
	} catch {
		return null;
	}
}

/**
 * Use a file the user dropped or picked where it is. Answers the `disk://`
 * src to store in the edit and the URL its bytes are read from now, or null
 * when the file did not come from this computer (the caller then keeps it as
 * a `local://` copy, as a browser would).
 */
export async function linkDiskFile(file: File): Promise<{ src: string; link: DesktopLinkedFile } | null> {
	const link = await desktopLibrary()?.linkFile(file);
	return link ? { src: diskMediaUrl(link.id), link } : null;
}

/** Where a `disk://` src is read from now; `missing` when the file has moved. Null for any other src. */
export async function resolveDiskMedia(src: string | null | undefined): Promise<DesktopLinkedFile | null> {
	const id = diskMediaIdOf(src);
	if (!id) return null;
	return (await desktopLibrary()?.linked(id)) ?? null;
}
