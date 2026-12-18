/**
 * Export DocumentModel pages to PDF in the browser. The drawing is lib/document/export-pdf.ts
 * (the server uses it too); here it reads pictures from this browser's document store.
 */
import { exportDocumentToPdfBytes } from "@/lib/document/export-pdf";
import { loadLocalAsset } from "../local/document-idb";
import type { DocumentModel } from "../model/types";
import { isUnmodifiedPdfShape } from "./pdf-shapes";
import { isUnmodifiedPdfText } from "./pdf-text";

export async function exportDocumentToPdfBlob(
	doc: DocumentModel,
): Promise<Blob> {
	const bytes = await exportDocumentToPdfBytes(doc, {
		loadAsset: loadLocalAsset,
		inUnderlay: (el) =>
			(el.type === "text" && isUnmodifiedPdfText(el)) || (el.type === "shape" && isUnmodifiedPdfShape(el)),
	});
	return new Blob([Uint8Array.from(bytes)], { type: "application/pdf" });
}
