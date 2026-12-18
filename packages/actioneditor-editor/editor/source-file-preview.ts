import { logicalSourceName } from "@/lib/bulk-generate/source-parts";
import { isExtensionlessGhlStill } from "./library-file-kind";

export type SourcePreviewKind =
	| "video"
	| "audio"
	| "image"
	| "text"
	| "pdf"
	| "sheet";

const VIDEO_EXT = new Set([
	"mp4",
	"mov",
	"webm",
	"mkv",
	"avi",
	"m4v",
	"wmv",
	"mpg",
	"mpeg",
]);
const AUDIO_EXT = new Set([
	"mp3",
	"wav",
	"ogg",
	"m4a",
	"aac",
	"flac",
	"wma",
	"opus",
]);
const IMAGE_EXT = new Set([
	"jpg",
	"jpeg",
	"png",
	"gif",
	"webp",
	"svg",
	"bmp",
	"tiff",
	"heic",
	"avif",
]);
const TEXT_EXT = new Set([
	"txt",
	"md",
	"markdown",
	"json",
	"srt",
	"vtt",
	"rtf",
]);
const SHEET_EXT = new Set(["csv", "tsv", "tab", "xlsx", "xls"]);
const PDF_EXT = new Set(["pdf"]);
const OFFICE_PAGES_EXT = new Set(["doc", "docx", "ppt", "pptx"]);

export interface SourcePreviewFile {
	name: string;
	url?: string;
	contentType?: string;
	fileId?: string;
	provider?: string;
	/** The source the file is listed under (a HighLevel location, a feed). */
	sourceId?: string;
}

export function previewKindForSourceFile(
	name: string,
	contentType?: string,
	url?: string,
): SourcePreviewKind | null {
	const ct = (contentType || "").toLowerCase();
	const ext = (name.split(".").pop() || "").toLowerCase();
	// The content type wins over the extension: a mic recording is audio/webm
	// while .webm sits on the video list.
	if (ct.startsWith("video/")) return "video";
	if (ct.startsWith("audio/")) return "audio";
	if (ct.startsWith("image/")) return "image";
	if (VIDEO_EXT.has(ext)) return "video";
	if (AUDIO_EXT.has(ext)) return "audio";
	if (IMAGE_EXT.has(ext)) return "image";
	if (ct === "application/pdf" || PDF_EXT.has(ext)) return "pdf";
	if (
		SHEET_EXT.has(ext) ||
		ct === "text/csv" ||
		ct === "text/tab-separated-values" ||
		ct.includes("spreadsheet") ||
		ct === "application/vnd.ms-excel"
	) {
		return "sheet";
	}
	if (
		ct.startsWith("text/") ||
		ct === "application/json" ||
		TEXT_EXT.has(ext)
	) {
		return "text";
	}
	if (url && isExtensionlessGhlStill(url)) return "image";
	return null;
}

function fileExt(name: string): string {
	return (name.split(".").pop() || "").toLowerCase();
}

function hasDownloadableSource(file: SourcePreviewFile): boolean {
	return !!file.url?.trim();
}

/** True when the row can open the in-page preview box. */
export function canPreviewSourceFile(file: SourcePreviewFile): boolean {
	if (!previewKindForSourceFile(file.name, file.contentType, file.url)) {
		return false;
	}
	return hasDownloadableSource(file);
}

/**
 * Text, PDF, sheets, and Office files open in the full /document editor
 * (IndexedDB + Fabric / spreadsheet), not the read-only preview dialog.
 */
export function canEditSourceInDocument(file: SourcePreviewFile): boolean {
	const kind = previewKindForSourceFile(file.name, file.contentType, file.url);
	const ext = fileExt(file.name);
	const editable =
		kind === "text" ||
		kind === "pdf" ||
		kind === "sheet" ||
		OFFICE_PAGES_EXT.has(ext);
	return editable && hasDownloadableSource(file);
}

export function documentEditorOpenHref(
	file: SourcePreviewFile,
	opts?: { parentFolderId?: string },
): string | null {
	if (!canEditSourceInDocument(file)) return null;
	const qs = new URLSearchParams();
	qs.set("name", file.name);
	if (file.url?.trim()) qs.set("url", file.url.trim());
	if (file.fileId?.trim()) qs.set("fileId", file.fileId.trim());
	if (file.provider) qs.set("provider", file.provider);
	if (file.sourceId) qs.set("sourceId", file.sourceId);
	if (file.contentType) qs.set("contentType", file.contentType);
	if (opts?.parentFolderId) qs.set("parentFolderId", opts.parentFolderId);
	return `/document/open?${qs}`;
}

export function openSourceInDocumentEditor(
	file: SourcePreviewFile,
	opts?: { parentFolderId?: string },
): boolean {
	const href = documentEditorOpenHref(file, opts);
	if (!href) return false;
	const opened = window.open(href, "_blank", "noopener");
	if (!opened) window.location.assign(href);
	return true;
}

/** One open preview plus the folder/list it can step through. */
export type SourcePreviewSession = {
	file: SourcePreviewFile;
	siblings: SourcePreviewFile[];
	/** Words already loaded in the page, so View transcript is not empty while the fetch catches up. */
	transcript?: {
		text: string;
		words: Array<{ text: string; start: number; end: number }>;
	} | null;
	/**
	 * Where the opened file starts playing, seconds on the source clock: a
	 * search moment's t0. Drop it when the session steps to another file.
	 */
	startSec?: number;
};

export function sourcePreviewKey(file: SourcePreviewFile): string {
	const id = file.fileId?.trim();
	if (id) return `id:${id}`;
	const url = file.url?.trim();
	if (url) return `url:${url}`;
	return `name:${file.name}`;
}

/**
 * Identity of the logical source (part 1), so paging `.part2of3` does not
 * look like a different file and drop the shared transcript.
 */
export function logicalPreviewKey(file: SourcePreviewFile): string {
	return [
		file.provider ?? "",
		file.sourceId ?? "",
		logicalSourceName(file.name),
	].join(":");
}

export function previewableSourceFiles(
	files: SourcePreviewFile[],
): SourcePreviewFile[] {
	return files.filter(canPreviewSourceFile);
}

export function sourcePreviewIndex(
	file: SourcePreviewFile,
	siblings: SourcePreviewFile[],
): number {
	const key = sourcePreviewKey(file);
	return siblings.findIndex((s) => sourcePreviewKey(s) === key);
}

/** Wrap-around neighbor, or null when there is nothing to step to. */
export function adjacentSourcePreview(
	file: SourcePreviewFile,
	siblings: SourcePreviewFile[],
	delta: -1 | 1,
): SourcePreviewFile | null {
	if (siblings.length < 2) return null;
	const i = sourcePreviewIndex(file, siblings);
	if (i < 0) return null;
	return siblings[(i + delta + siblings.length) % siblings.length] ?? null;
}

export function openSourcePreview(
	file: SourcePreviewFile,
	candidates: SourcePreviewFile[],
): SourcePreviewSession {
	const siblings = previewableSourceFiles(candidates);
	if (canPreviewSourceFile(file) && sourcePreviewIndex(file, siblings) < 0) {
		siblings.unshift(file);
	}
	return { file, siblings };
}

/**
 * Still/video src for an icon-view tile. Images and videos with a public URL
 * can render themselves; a file without a URL draws no tile.
 */
export function sourceFileThumbSrc(file: SourcePreviewFile): string | null {
	const kind = previewKindForSourceFile(file.name, file.contentType, file.url);
	if (kind !== "image" && kind !== "video") return null;
	return file.url?.trim() || null;
}
