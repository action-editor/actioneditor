import PptxGenJS from "./pptxgen";
import { resolvePageSizePt } from "../model/page-sizes";
import type { DocumentModel } from "../model/types";

export async function exportDocumentToPptxBlob(
	doc: DocumentModel,
): Promise<Blob> {
	const pptx = new PptxGenJS();
	pptx.author = "Local document editor";
	pptx.title = doc.title;
	const { widthPt, heightPt } = resolvePageSizePt(doc.pageSize);
	const widthIn = widthPt / 72;
	const heightIn = heightPt / 72;
	pptx.defineLayout({ name: "DOC", width: widthIn, height: heightIn });
	pptx.layout = "DOC";

	const pages = [...doc.pages].sort((a, b) => a.order - b.order);
	for (const page of pages) {
		const slide = pptx.addSlide();
		const els = doc.elements.filter((el) => el.pageId === page.id);
		for (const el of els) {
			const x = el.x / 72;
			const y = el.y / 72;
			const w = Math.max(0.2, el.width / 72);
			const h = Math.max(0.15, el.height / 72);
			if (el.type === "text") {
				slide.addText(el.text || " ", {
					x,
					y,
					w,
					h,
					fontSize: el.fontSize,
					fontFace: "Arial",
					bold: el.fontWeight === "bold",
					italic: el.fontStyle === "italic",
					underline: el.underline ? { style: "sng" } : undefined,
					color: "111827",
					valign: "top",
				});
			} else if (el.type === "shape") {
				if (el.shape === "ellipse") {
					slide.addShape(pptx.ShapeType.ellipse, {
						x,
						y,
						w,
						h,
						fill: { color: "93C5FD" },
						line: { color: "1D4ED8", width: el.strokeWidth },
					});
				} else if (el.shape === "line") {
					slide.addShape(pptx.ShapeType.line, {
						x,
						y,
						w,
						h: 0.01,
						line: { color: "1D4ED8", width: el.strokeWidth },
					});
				} else {
					slide.addShape(pptx.ShapeType.rect, {
						x,
						y,
						w,
						h,
						fill: { color: "93C5FD" },
						line: { color: "1D4ED8", width: el.strokeWidth },
					});
				}
			} else if (el.type === "form") {
				if (el.control === "checkbox") {
					slide.addText(`${el.checked ? "☑" : "☐"} ${el.label ?? ""}`, {
						x,
						y,
						w: Math.max(w, 2),
						h: 0.3,
						fontSize: 14,
						color: "111827",
					});
				} else if (el.control === "textfield") {
					slide.addShape(pptx.ShapeType.rect, {
						x,
						y,
						w,
						h,
						fill: { color: "FFFFFF" },
						line: { color: "64748B", width: 1 },
					});
					if (el.value) {
						slide.addText(el.value, {
							x: x + 0.05,
							y,
							w: w - 0.1,
							h,
							fontSize: 12,
							color: "111827",
						});
					}
				} else {
					slide.addShape(pptx.ShapeType.line, {
						x,
						y,
						w,
						h: 0.01,
						line: { color: "334155", width: 2 },
					});
				}
			}
		}
	}

	const output = await pptx.write({ outputType: "blob" });
	return output as Blob;
}
