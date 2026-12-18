import { officeKindOf } from "@/lib/doc-parse/kinds";
import type { PlannerSourceFile } from "./types";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const PDF_EXT = /\.pdf$/i;
const TEXT_EXT = /\.(txt|md|markdown|json|rtf)$/i;
const AV_EXT = /\.(mp4|mov|webm|mkv|m4v|mp3|wav|m4a|aac)$/i;

export function isImageSource(f: PlannerSourceFile): boolean {
	return IMAGE_EXT.test(f.name) || (f.contentType?.startsWith("image/") ?? false);
}

export function isPdfSource(f: PlannerSourceFile): boolean {
	return PDF_EXT.test(f.name) || f.contentType === "application/pdf";
}

/** Spreadsheets (.xlsx, .xls, .ods, .csv, .tsv), Word (.docx, .doc), PowerPoint (.pptx, .ppt) and .rtf: read by lib/doc-parse. */
export function isOfficeSource(f: PlannerSourceFile): boolean {
	return officeKindOf(f.name, f.contentType) !== null;
}

export function isTextSource(f: PlannerSourceFile): boolean {
	if (isOfficeSource(f)) return false;
	return TEXT_EXT.test(f.name) || (f.contentType?.startsWith("text/") ?? false);
}

export function isFootageSource(f: PlannerSourceFile): boolean {
	const ct = f.contentType ?? "";
	return (
		ct.startsWith("video/") ||
		ct.startsWith("audio/") ||
		AV_EXT.test(f.name)
	);
}

export function isDocumentSource(f: PlannerSourceFile): boolean {
	return isPdfSource(f) || isOfficeSource(f) || isTextSource(f);
}
