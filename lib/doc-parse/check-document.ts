/**
 * A document's bytes, judged: which format they are, whether they read as
 * text, and the name and type the stored copy gets. Run by the person's own
 * computer on a document it downloaded (packages/actioneditor-editor/services/
 * pull-url-file.ts) and by our server on one already in our storage
 * (lib/mcp/document-from-url.ts), so both accept the same files. Loaded in the
 * browser: no Node-only import.
 */

import { MAX_OFFICE_BYTES, type OfficeKind, officeKindOf } from "./kinds";

/** Book-chapter markdown is tens of KB; this is a runaway-prompt guard. */
export const MAX_DOCUMENT_MARKDOWN_CHARS = 500_000;

/** Filename / MIME of a document the MCP text tools can rewrite. */
const DOCUMENT_EXT = /\.(md|markdown|txt)$/i;

/**
 * How a document is read: "text" (.md / .txt, which source_update_document can
 * rewrite), "pdf", or one of lib/doc-parse's Office kinds (spreadsheets, Word,
 * PowerPoint, RTF), which are read as text and never rewritten in place.
 */
export type DocumentFormat = "text" | "pdf" | OfficeKind;

export function documentFormatOf(name: string, contentType?: string | null): DocumentFormat | null {
	const ct = (contentType || "").split(";")[0]!.trim().toLowerCase();
	if (DOCUMENT_EXT.test(name)) return "text";
	if (/\.pdf$/i.test(name.split(/[?#]/)[0] ?? "")) return "pdf";
	const office = officeKindOf(name, null);
	if (office) return office;
	if (ct === "application/pdf") return "pdf";
	const byType = officeKindOf("", ct);
	if (byType) return byType;
	if (ct === "text/plain" || ct === "text/markdown" || ct === "text/x-markdown") return "text";
	return null;
}

/** Documents past this are not fetched: the readers hold the whole file in memory. */
export const MAX_DOCUMENT_BYTES = MAX_OFFICE_BYTES;

/**
 * The text of a document's bytes: a PDF's text layer, an Office file as
 * lib/doc-parse reads it, or the UTF-8 text itself.
 */
export async function documentTextFromBytes(bytes: ArrayBuffer, format: DocumentFormat): Promise<string> {
	if (format === "pdf") {
		const { extractPdfText } = await import("@/lib/video-template/pdf-rag");
		return extractPdfText(new Blob([bytes], { type: "application/pdf" }), MAX_DOCUMENT_MARKDOWN_CHARS);
	}
	if (format === "text") return new TextDecoder().decode(bytes);
	const { officeFileToText } = await import("@/lib/doc-parse/to-text");
	return officeFileToText(bytes, format);
}

/** The extension a stored copy gets when the name has none, by format. */
const FORMAT_EXT: Record<DocumentFormat, string> = {
	text: "txt",
	pdf: "pdf",
	xlsx: "xlsx",
	xls: "xls",
	csv: "csv",
	tsv: "tsv",
	docx: "docx",
	pptx: "pptx",
	doc: "doc",
	ppt: "ppt",
	rtf: "rtf",
};

export const FORMAT_TYPE: Record<DocumentFormat, string> = {
	text: "text/plain",
	pdf: "application/pdf",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	xls: "application/vnd.ms-excel",
	csv: "text/csv",
	tsv: "text/tab-separated-values",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	doc: "application/msword",
	ppt: "application/vnd.ms-powerpoint",
	rtf: "application/rtf",
};

/** Content types that say the URL served a page, not a file. */
const PAGE_TYPES = /^(text\/html|application\/xhtml\+xml)\b/i;

export const DOCUMENT_URL_FORMATS =
	"PDF, Excel (.xlsx, .xls, .ods), CSV/TSV, Word (.docx, .doc), PowerPoint (.pptx, .ppt), RTF, markdown or plain text";

function lastPathName(url: string): string {
	try {
		return decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
	} catch {
		return "";
	}
}

/** The stored file's name: the caller's, with the format's extension when it has none that reads. */
export function documentFilename(name: string, format: DocumentFormat): string {
	const base = name.replace(/[/\\]/g, "-").trim() || "document";
	return documentFormatOf(base) === format ? base : `${base}.${FORMAT_EXT[format]}`;
}

export class DocumentUrlError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

export function documentTooLarge(): DocumentUrlError {
	return new DocumentUrlError(`That file is over ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB, the most a document can be.`, 413);
}

export type CheckedDocument = {
	/** The stored copy's name, with the format's extension. */
	filename: string;
	contentType: string;
	format: DocumentFormat;
	charCount: number;
	warning?: string;
};

/** What is said of a stored document with no words in it. */
export function emptyDocumentWarning(format: DocumentFormat, charCount: number): string | undefined {
	if (charCount > 0) return undefined;
	return format === "pdf"
		? "The PDF has no text layer (a scan?). It is stored and selected, but the planner reads no words from it until it is run through OCR."
		: "The file has no text in it.";
}

/** Throws a DocumentUrlError when the bytes are not a document this can read. */
export async function checkDocument(file: { url: string; name: string; contentType: string | null; bytes: ArrayBuffer }): Promise<CheckedDocument> {
	const contentType = file.contentType?.split(";")[0]?.trim() || null;

	// The caller's name first, then the URL's last path part, then the content type.
	const format =
		documentFormatOf(file.name) ??
		documentFormatOf(lastPathName(file.url)) ??
		(contentType && !PAGE_TYPES.test(contentType) ? documentFormatOf("", contentType) : null);
	if (!format) {
		const served = contentType ? ` It served ${contentType}.` : "";
		throw new DocumentUrlError(
			`That URL is not a document this can read (${DOCUMENT_URL_FORMATS}).${served} Give name a file extension if the URL hides it, or use account_upload_link.`,
			422,
		);
	}
	// A sign-in page in place of the file: text would keep it, and a PDF's reader finds no words in it and calls it a scan.
	if (contentType && PAGE_TYPES.test(contentType)) {
		throw new DocumentUrlError("That URL answered with a web page, not the document. It has to be open to anyone with the link.", 422);
	}
	if (file.bytes.byteLength > MAX_DOCUMENT_BYTES) throw documentTooLarge();
	if (file.bytes.byteLength === 0) throw new DocumentUrlError("That URL returned an empty file.", 422);

	let text: string;
	try {
		text = (await documentTextFromBytes(file.bytes, format)).trim();
	} catch (err) {
		throw new DocumentUrlError(
			`That file could not be read as ${format === "text" ? "text" : `a .${FORMAT_EXT[format]} file`}: ${err instanceof Error ? err.message : String(err)}`,
			422,
		);
	}
	const warning = emptyDocumentWarning(format, text.length);
	return {
		filename: documentFilename(file.name, format),
		contentType: FORMAT_TYPE[format],
		format,
		charCount: text.length,
		...(warning ? { warning } : {}),
	};
}
