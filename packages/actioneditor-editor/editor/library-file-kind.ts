export type LibraryFileKind = "image" | "audio" | "video" | "model" | "document";

const VIDEO_EXT = [
	"mp4",
	"mov",
	"avi",
	"mkv",
	"webm",
	"m4v",
	"wmv",
	"mpg",
	"mpeg",
];
const AUDIO_EXT = ["mp3", "wav", "aac", "m4a", "ogg", "flac", "wma", "opus"];
const IMAGE_EXT = [
	"jpg",
	"jpeg",
	"jpe",
	"jfif",
	"png",
	"gif",
	"webp",
	"svg",
	"bmp",
	"tiff",
	"tif",
	"heic",
	"heif",
	"avif",
];
const MODEL_EXT = ["glb", "gltf", "vrm"];
const DOCUMENT_EXT = ["pdf", "xlsx", "xls", "docx", "doc", "csv", "txt", "rtf"];

export function extOf(name: string): string {
	const base = name.split(/[?#]/)[0] ?? name;
	const dot = base.lastIndexOf(".");
	if (dot <= 0 || dot === base.length - 1) return "";
	return base.slice(dot + 1).toLowerCase();
}

/** Extension from a stored URL when the listing name has none. */
export function extFromUrl(url?: string | null): string {
	if (!url) return "";
	try {
		return extOf(new URL(url, "https://library.invalid").pathname);
	} catch {
		return extOf(url);
	}
}

/**
 * HighLevel often puts the real filename on `title` and a stem (or "file")
 * on `name`. Prefer whichever still has an extension, then the URL path.
 */
export function libraryItemDisplayName(opts: {
	name?: string | null;
	title?: string | null;
	url?: string | null;
	extension?: string | null;
}): string {
	const candidates = [opts.name, opts.title]
		.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
		.map((s) => s.trim());
	const withExt = candidates.find((n) => extOf(n));
	if (withExt) return withExt;
	const ext =
		(opts.extension || "").replace(/^\./, "").toLowerCase() ||
		extFromUrl(opts.url);
	if (ext && candidates[0] && !extOf(candidates[0]))
		return `${candidates[0]}.${ext}`;
	return candidates[0] || "Untitled";
}

/** A file's name as a list shows it: without the time an upload puts in front (1798495871786-notes.md), which in a narrow row is all there is to read. */
export function shownFileName(name: string): string {
	return name.replace(/^\d{13}[-_](?=[^.])/, "");
}

function isGhlMediaHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	return (
		host === "filesafe.space" ||
		host.endsWith(".filesafe.space") ||
		host.endsWith(".leadconnectorhq.com") ||
		host.includes("msgsndr.com")
	);
}

/**
 * HighLevel stills often land as a filesafe URL with no extension and no MIME.
 * Those are photos; video/audio on the same CDN keep an extension.
 */
export function isExtensionlessGhlStill(url?: string | null): boolean {
	if (!url) return false;
	try {
		const parsed = new URL(url);
		if (!isGhlMediaHost(parsed.hostname)) return false;
		const ext = extOf(parsed.pathname);
		if (!ext) return true;
		if (
			VIDEO_EXT.includes(ext) ||
			AUDIO_EXT.includes(ext) ||
			MODEL_EXT.includes(ext)
		) {
			return false;
		}
		return IMAGE_EXT.includes(ext);
	} catch {
		return false;
	}
}

/** Classify a library file from MIME type first, then filename / URL. */
export function libraryFileKind(
	name: string,
	contentType?: string | null,
	url?: string | null,
): LibraryFileKind | null {
	const ct = (contentType || "").toLowerCase();
	if (ct.includes("gltf") || ct === "model/gltf-binary") return "model";
	if (ct.startsWith("video/")) return "video";
	if (ct.startsWith("audio/")) return "audio";
	if (ct.startsWith("image/")) return "image";
	if (
		ct === "application/pdf" ||
		ct.includes("spreadsheet") ||
		ct.includes("wordprocessing") ||
		ct.includes("msword") ||
		ct === "text/csv" ||
		ct === "text/plain"
	) {
		return "document";
	}
	const ext = extOf(name) || extFromUrl(url);
	if (MODEL_EXT.includes(ext)) return "model";
	if (VIDEO_EXT.includes(ext)) return "video";
	if (AUDIO_EXT.includes(ext)) return "audio";
	if (IMAGE_EXT.includes(ext)) return "image";
	if (DOCUMENT_EXT.includes(ext)) return "document";
	if (isExtensionlessGhlStill(url)) return "image";
	return null;
}

export type UploadedBrowseHint = {
	fileId?: string;
	name: string;
	url?: string;
	contentType?: string;
	kind: LibraryFileKind | null;
};

export type BrowseKindItem = {
	id: string;
	type: "file" | "folder";
	name: string;
	url?: string | null;
	contentType?: string;
	kind: LibraryFileKind | null;
};

/**
 * After Upload here, HighLevel listing can lag or drop MIME/extension.
 * Keep the just-uploaded files visible with the kind we already know.
 *
 * The result is a union rather than `T[]`: an item the listing returned is a
 * whole `T`, but one synthesized from an upload hint only ever has the fields
 * `BrowseKindItem` names. Claiming otherwise (the old `{} as T`) let a caller
 * read a field — a size, a thumbnail — that is `undefined` on exactly the rows
 * a lagging listing forced us to invent.
 */
export function mergeUploadedBrowseItems<T extends BrowseKindItem>(
	listed: T[],
	uploaded: UploadedBrowseHint[],
): Array<T | BrowseKindItem> {
	if (uploaded.length === 0) return listed;
	const next = listed.map((it) => ({ ...it }));
	const extras: BrowseKindItem[] = [];
	for (const up of uploaded) {
		const hit = next.find(
			(it) =>
				it.type === "file" &&
				((up.fileId && it.id === up.fileId) ||
					(up.url && it.url === up.url) ||
					it.name === up.name),
		);
		if (hit) {
			if (!hit.kind && up.kind) hit.kind = up.kind;
			if (!hit.contentType && up.contentType) hit.contentType = up.contentType;
			if (!hit.url && up.url) hit.url = up.url;
			continue;
		}
		extras.push({
			id: up.fileId || `uploaded:${up.name}`,
			type: "file",
			name: up.name,
			url: up.url ?? null,
			contentType: up.contentType,
			kind: up.kind,
		});
	}
	return extras.length ? [...extras, ...next] : next;
}

export function matchesLibraryAccept(
	kind: LibraryFileKind | null,
	accept: LibraryFileKind[],
): boolean {
	return kind != null && accept.includes(kind);
}

/**
 * What an "add to this track" picker lists. An audio track takes video files
 * too: sound recorded into an .mp4 or .mov (a voice memo, a call recording, an
 * audio-only export) is listed as a video by its name and MIME type, and was
 * hidden from the audio track's library picker and greyed out in its file
 * dialog. The track plays the file's sound; whether it has any is checked after
 * import (mediaItemHasSound). Music and voice pickers keep their own accept
 * lists, so they do not start listing every video.
 */
export function timelineLibraryAccept(
	kind: "video" | "image" | "audio",
): LibraryFileKind[] {
	return kind === "audio" ? ["audio", "video"] : [kind];
}

/** `<input type="file" accept>` for the kinds this picker will keep. */
export function libraryLocalAccept(accept: LibraryFileKind[]): string {
	const parts: string[] = [];
	if (accept.includes("image")) parts.push("image/*");
	if (accept.includes("video")) parts.push("video/*");
	if (accept.includes("audio")) parts.push("audio/*");
	if (accept.includes("model")) parts.push(".glb,.gltf,.vrm");
	if (accept.includes("document")) {
		parts.push(".pdf,.xlsx,.xls,.docx,.doc,.csv,.txt,application/pdf");
	}
	return parts.join(",") || "*/*";
}

/**
 * Bulk-add label, or null when the picker is single-file (opening the
 * folder is enough — collecting every photo would be the wrong action).
 */
export function folderPickActionLabel(
	accept: LibraryFileKind[],
	multiple: boolean,
): string | null {
	if (!multiple) return null;
	if (accept.length === 1 && accept[0] === "image") return "Add all photos";
	return "Add all matching files";
}

/**
 * Whether an imported media item carries sound: an audio file, or a video
 * whose probe found audio channels. A file's name and MIME type do not say: an
 * audio-only .mp4 is listed as a video, and a screen capture is often a video
 * with no sound at all. Asked of the item after import, when the probe has run.
 */
export function mediaItemHasSound(
	item:
		| { type?: string | null; metadata?: { channels?: number | null } | null }
		| null
		| undefined,
): boolean {
	if (!item) return false;
	if (item.type === "audio") return true;
	const channels = item.metadata?.channels;
	return typeof channels === "number" && channels > 0;
}
