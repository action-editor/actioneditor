/**
 * DocumentModel pages to PDF bytes (pdf-lib). Runs in the browser and on the server: the caller
 * says how to read a picture's bytes and which elements already sit in a page's underlay.
 * The document editor's own export is app/(workspace)/document/lib/pdf/export-pdf.ts.
 */
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { resolvePageSizePt } from "./model/page-sizes";
import type { DocElement, DocumentModel } from "./model/types";

export type PdfExportOptions = {
	/** A picture's or underlay's bytes; none are drawn without it. */
	loadAsset?: (documentId: string, assetId: string) => Promise<Uint8Array | ArrayBuffer | null | undefined>;
	/** True for an element the page's underlay already shows (untouched text or shapes of an opened PDF). */
	inUnderlay?: (el: DocElement) => boolean;
};

export async function exportDocumentToPdfBytes(
	doc: DocumentModel,
	opts: PdfExportOptions = {},
): Promise<Uint8Array> {
	const loadLocalAsset = async (documentId: string, assetId: string) =>
		(await opts.loadAsset?.(documentId, assetId)) ?? null;
	const pdf = await PDFDocument.create();
	const font = await pdf.embedFont(StandardFonts.Helvetica);
	const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);
	// The built-in fonts hold Latin text only: a character they lack would stop the whole export.
	const known = new Set(font.getCharacterSet());
	const safe = (text: string) =>
		Array.from(text, (ch) => (ch === "\n" || known.has(ch.codePointAt(0) ?? 0) ? ch : ch === "\t" ? " " : "?")).join("");
	const { widthPt, heightPt } = resolvePageSizePt(doc.pageSize);
	const pages = [...doc.pages].sort((a, b) => a.order - b.order);

	for (const page of pages) {
		const underlay = page.underlay;
		const pageW = widthPt;
		const pageH = heightPt;
		const pdfPage = pdf.addPage([pageW, pageH]);

		if (underlay) {
			const bytes = await loadLocalAsset(doc.id, underlay.assetId);
			if (bytes) {
				try {
					const img = await pdf.embedPng(bytes);
					pdfPage.drawImage(img, {
						x: 0,
						y: 0,
						width: pageW,
						height: pageH,
					});
				} catch {
					try {
						const img = await pdf.embedJpg(bytes);
						pdfPage.drawImage(img, {
							x: 0,
							y: 0,
							width: pageW,
							height: pageH,
						});
					} catch {
						/* skip underlay */
					}
				}
			}
		}

		const els = doc.elements.filter((el) => el.pageId === page.id);
		for (const el of els) {
			if (underlay && opts.inUnderlay?.(el)) continue;
			const yTop = pageH - el.y - el.height;
			if (el.type === "text") {
				pdfPage.drawText(safe(el.text || " "), {
					x: el.x,
					y: Math.max(0, yTop),
					size: Math.max(6, el.fontSize),
					font: el.fontWeight === "bold" ? fontBold : font,
					color: rgb(0.07, 0.09, 0.15),
					maxWidth: el.width,
					lineHeight: el.fontSize * (el.lineHeight || 1.15),
				});
			} else if (el.type === "image") {
				const bytes = await loadLocalAsset(doc.id, el.assetId);
				if (!bytes) continue;
				try {
					let img;
					try {
						img = await pdf.embedPng(bytes);
					} catch {
						img = await pdf.embedJpg(bytes);
					}
					pdfPage.drawImage(img, {
						x: el.x,
						y: Math.max(0, yTop),
						width: el.width,
						height: el.height,
						opacity: el.opacity,
					});
				} catch {
					/* skip */
				}
			} else if (el.type === "shape") {
				const color = rgb(0.11, 0.3, 0.85);
				if (el.shape === "rect" || el.shape === "ellipse") {
					pdfPage.drawRectangle({
						x: el.x,
						y: Math.max(0, yTop),
						width: el.width,
						height: el.height,
						borderColor: color,
						borderWidth: el.strokeWidth || 1,
						color:
							el.fill && el.fill !== "transparent"
								? rgb(0.58, 0.77, 0.99)
								: undefined,
						opacity: 0.9,
					});
				} else {
					pdfPage.drawLine({
						start: { x: el.x, y: pageH - el.y },
						end: { x: el.x + el.width, y: pageH - el.y },
						thickness: el.strokeWidth || 2,
						color,
					});
				}
			} else if (el.type === "form") {
				if (el.control === "checkbox") {
					pdfPage.drawRectangle({
						x: el.x,
						y: pageH - el.y - 18,
						width: 18,
						height: 18,
						borderColor: rgb(0.2, 0.25, 0.33),
						borderWidth: 1.5,
					});
					if (el.checked) {
						pdfPage.drawText("X", {
							x: el.x + 4,
							y: pageH - el.y - 15,
							size: 12,
							font: fontBold,
							color: rgb(0.09, 0.64, 0.29),
						});
					}
					if (el.label) {
						pdfPage.drawText(safe(el.label), {
							x: el.x + 26,
							y: pageH - el.y - 14,
							size: 12,
							font,
							color: rgb(0.07, 0.09, 0.15),
						});
					}
				} else if (el.control === "textfield") {
					pdfPage.drawRectangle({
						x: el.x,
						y: Math.max(0, yTop),
						width: el.width,
						height: el.height,
						borderColor: rgb(0.4, 0.45, 0.5),
						borderWidth: 1,
					});
					if (el.value) {
						pdfPage.drawText(safe(el.value), {
							x: el.x + 4,
							y: Math.max(0, yTop) + 6,
							size: 11,
							font,
						});
					}
				} else {
					pdfPage.drawLine({
						start: { x: el.x, y: pageH - el.y },
						end: { x: el.x + el.width, y: pageH - el.y },
						thickness: 2,
						color: rgb(0.2, 0.25, 0.33),
					});
				}
			}
		}
	}

	return Uint8Array.from(await pdf.save());
}
