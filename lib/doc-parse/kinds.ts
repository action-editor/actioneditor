/**
 * Which lib/doc-parse reader a file needs. Kept apart from the readers so a
 * classifier can import it without pulling them in.
 */

export type OfficeKind = "xlsx" | "xls" | "csv" | "tsv" | "docx" | "pptx" | "doc" | "ppt" | "rtf";

const EXT_KIND: Record<string, OfficeKind> = {
	xlsx: "xlsx",
	xlsm: "xlsx",
	xls: "xls",
	ods: "xls",
	csv: "csv",
	tsv: "tsv",
	tab: "tsv",
	docx: "docx",
	pptx: "pptx",
	doc: "doc",
	ppt: "ppt",
	pps: "ppt",
	rtf: "rtf",
};

const MIME_KIND: Record<string, OfficeKind> = {
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
	"application/vnd.ms-excel": "xls",
	"application/vnd.oasis.opendocument.spreadsheet": "xls",
	"text/csv": "csv",
	"text/tab-separated-values": "tsv",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
	"application/msword": "doc",
	"application/vnd.ms-powerpoint": "ppt",
	"application/rtf": "rtf",
	"text/rtf": "rtf",
};

/** Every extension a reader here takes. */
export const OFFICE_FILE_EXTENSIONS = Object.keys(EXT_KIND).map((ext) => `.${ext}`);

/**
 * Every document a pipeline reads as a source, for a file input's accept
 * attribute: PDF, plain text and markdown, and the Office files above.
 */
export const DOCUMENT_FILE_ACCEPT = [
	".pdf",
	"application/pdf",
	".txt",
	".md",
	".markdown",
	...OFFICE_FILE_EXTENSIONS,
	...Object.keys(MIME_KIND),
].join(",");

/** A pipeline source upload: footage, pictures and documents. */
export const SOURCE_FILE_ACCEPT = `image/*,video/*,audio/*,${DOCUMENT_FILE_ACCEPT}`;

/** Which reader a file needs, from its name first and its content type second. */
export function officeKindOf(name: string, contentType?: string | null): OfficeKind | null {
	const ext = /\.([a-z0-9]+)$/i.exec(name.split(/[?#]/)[0] ?? "")?.[1]?.toLowerCase();
	if (ext && EXT_KIND[ext]) return EXT_KIND[ext];
	const mime = contentType?.split(";")[0]?.trim().toLowerCase();
	return (mime && MIME_KIND[mime]) || null;
}

/** Workers give a request 128 MB; a file past this is refused rather than risked. */
export const MAX_OFFICE_BYTES = 25 * 1024 * 1024;
