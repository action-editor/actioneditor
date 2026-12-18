import PptxGenJS from "../pptx/pptxgen";
import { resolveExportPageSizeIn } from "./export-page-size";
import type { TablePage } from "./materialize-range";
import type { ExportPageSizePreset } from "./types";

export async function exportTablePagesToPptxBlob(
	pages: TablePage[],
	title: string,
	options?: {
		pageSize?: ExportPageSizePreset;
		orientation?: "portrait" | "landscape";
	},
): Promise<Blob> {
	const pptx = new PptxGenJS();
	pptx.author = "Local document editor";
	pptx.title = title;
	const { widthIn, heightIn } = resolveExportPageSizeIn(
		options?.pageSize ?? "widescreen",
		options?.orientation,
	);
	pptx.defineLayout({ name: "SHEET_EXPORT", width: widthIn, height: heightIn });
	pptx.layout = "SHEET_EXPORT";

	for (const page of pages) {
		const slide = pptx.addSlide();
		slide.addText(title, {
			x: 0.4,
			y: 0.25,
			w: Math.max(1, widthIn - 0.8),
			h: 0.4,
			fontSize: 16,
			bold: true,
			color: "111827",
		});
		slide.addText(`Page ${page.pageIndex + 1} / ${page.pageCount}`, {
			x: 0.4,
			y: 0.6,
			w: Math.max(1, widthIn - 0.8),
			h: 0.3,
			fontSize: 10,
			color: "64748B",
		});

		const tableRows = [
			page.headers.map((h) => ({
				text: h || " ",
				options: { bold: true, fill: { color: "E2E8F0" } },
			})),
			...page.rows.map((r) => r.map((c) => ({ text: c || " " }))),
		];
		const tableW = Math.max(1, widthIn - 0.8);
		slide.addTable(tableRows, {
			x: 0.4,
			y: 1.0,
			w: tableW,
			colW: page.headers.map(
				() => tableW / Math.max(1, page.headers.length),
			),
			border: [
				{ pt: 0.5, color: "CBD5E1" },
				{ pt: 0.5, color: "CBD5E1" },
				{ pt: 0.5, color: "CBD5E1" },
				{ pt: 0.5, color: "CBD5E1" },
			],
			fontFace: "Arial",
			fontSize: 11,
			color: "111827",
		});
	}

	const output = await pptx.write({ outputType: "blob" });
	return output as Blob;
}
