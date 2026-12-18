/**
 * What HighLevel's Media Library accepts. Anything else (3D models, project
 * bundles, archives, subtitles, fonts) goes to a folder of the person's own
 * storage: HighLevel rejects `.glb` outright (lib/storage/models.ts).
 *
 * Size is not a reason to leave HighLevel: past {@link GHL_MAX_UPLOAD_BYTES}
 * the uploaders split a video into parts (`lib/bulk-generate/source-parts.ts`),
 * so `too_large` is for files that cannot be split. Pure.
 */

/** HighLevel's cap on one media file. */
export const GHL_MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

const GHL_EXTENSIONS = new Set([
	// Images
	"jpg",
	"jpeg",
	"png",
	"gif",
	"webp",
	"svg",
	"bmp",
	"ico",
	"heic",
	"avif",
	"tif",
	"tiff",
	// Video
	"mp4",
	"mov",
	"m4v",
	"webm",
	"avi",
	"mpeg",
	"mpg",
	"mkv",
	"3gp",
	// Audio
	"mp3",
	"wav",
	"m4a",
	"aac",
	"ogg",
	"oga",
	"opus",
	"flac",
	"weba",
	// Documents
	"pdf",
	"doc",
	"docx",
	"xls",
	"xlsx",
	"ppt",
	"pptx",
	"txt",
	"csv",
]);

/** Content types HighLevel takes even when the filename has no usable extension. */
function ghlAcceptsContentType(contentType: string): boolean {
	const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (/^(image|video|audio)\//.test(type)) return true;
	return (
		type === "application/pdf" ||
		type === "text/plain" ||
		type === "text/csv" ||
		type === "application/msword" ||
		type.startsWith("application/vnd.openxmlformats-officedocument.") ||
		type === "application/vnd.ms-excel" ||
		type === "application/vnd.ms-powerpoint"
	);
}

export function fileExtension(filename: string): string {
	const base = filename.split(/[?#]/)[0] ?? "";
	const dot = base.lastIndexOf(".");
	if (dot < 0 || dot === base.length - 1) return "";
	return base.slice(dot + 1).toLowerCase();
}

/**
 * Whether HighLevel will take this file. The extension decides when there is
 * one; a bare name falls back to the content type.
 */
export function isGhlSupportedUpload(filename: string, contentType = ""): boolean {
	const ext = fileExtension(filename);
	if (ext) return GHL_EXTENSIONS.has(ext);
	return ghlAcceptsContentType(contentType);
}

export type GhlUploadVerdict = { ok: true } | { ok: false; reason: "unsupported_type" | "too_large" };

/**
 * Whether to send this file to HighLevel. `splittable` files (video and
 * audio the uploader can cut into parts) are never too large.
 */
export function ghlUploadVerdict(input: {
	filename: string;
	contentType?: string;
	sizeBytes?: number | null;
	splittable?: boolean;
}): GhlUploadVerdict {
	if (!isGhlSupportedUpload(input.filename, input.contentType)) {
		return { ok: false, reason: "unsupported_type" };
	}
	const size = Number(input.sizeBytes ?? 0);
	if (!input.splittable && Number.isFinite(size) && size > GHL_MAX_UPLOAD_BYTES) {
		return { ok: false, reason: "too_large" };
	}
	return { ok: true };
}
