import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { resolveExportPageSizePt } from "./export-page-size";
import type { TablePage } from "./materialize-range";
import type { ExportPageSizePreset } from "./types";

export async function exportTablePagesToPdfBlob(
	pages: TablePage[],
	title: string,
	options?: {
		pageSize?: ExportPageSizePreset;
		orientation?: "portrait" | "landscape";
	},
): Promise<Blob> {
	const pdf = await PDFDocument.create();
	const font = await pdf.embedFont(StandardFonts.Helvetica);
	const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);
	const { widthPt, heightPt } = resolveExportPageSizePt(
		options?.pageSize,
		options?.orientation,
	);

	for (const page of pages) {
		const pdfPage = pdf.addPage([widthPt, heightPt]);
		const { width, height } = pdfPage.getSize();
		let y = height - 48;
		pdfPage.drawText(title.slice(0, 80), {
			x: 40,
			y,
			size: 14,
			font: fontBold,
			color: rgb(0.1, 0.1, 0.15),
		});
		y -= 18;
		pdfPage.drawText(`Page ${page.pageIndex + 1} / ${page.pageCount}`, {
			x: 40,
			y,
			size: 9,
			font,
			color: rgb(0.4, 0.45, 0.5),
		});
		y -= 24;

		const cols = Math.max(1, page.headers.length);
		const colW = (width - 80) / cols;
		const drawRow = (cells: string[], bold: boolean) => {
			let x = 40;
			const f = bold ? fontBold : font;
			for (const cell of cells) {
				pdfPage.drawText(String(cell ?? "").slice(0, 40), {
					x: x + 2,
					y,
					size: 9,
					font: f,
					color: rgb(0.1, 0.1, 0.1),
					maxWidth: colW - 4,
				});
				x += colW;
			}
			y -= 16;
		};

		drawRow(page.headers, true);
		pdfPage.drawLine({
			start: { x: 40, y: y + 12 },
			end: { x: width - 40, y: y + 12 },
			thickness: 0.5,
			color: rgb(0.7, 0.75, 0.8),
		});
		for (const row of page.rows) {
			if (y < 48) break;
			drawRow(row, false);
		}
	}

	const bytes = await pdf.save();
	return new Blob([Uint8Array.from(bytes)], { type: "application/pdf" });
}
