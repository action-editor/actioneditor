import {
	Document,
	Packer,
	Paragraph,
	TextRun,
	PageBreak,
} from "docx";
import type { DocumentModel } from "../model/types";

export async function exportDocumentToDocxBlob(
	doc: DocumentModel,
): Promise<Blob> {
	const pages = [...doc.pages].sort((a, b) => a.order - b.order);
	const children: Paragraph[] = [
		new Paragraph({
			children: [new TextRun({ text: doc.title, bold: true, size: 32 })],
			spacing: { after: 240 },
		}),
	];

	pages.forEach((page, pageIndex) => {
		if (pageIndex > 0) {
			children.push(new Paragraph({ children: [new PageBreak()] }));
		}
		children.push(
			new Paragraph({
				children: [
					new TextRun({
						text: `Page ${pageIndex + 1}`,
						italics: true,
						size: 18,
						color: "64748B",
					}),
				],
				spacing: { after: 120 },
			}),
		);
		const texts = doc.elements
			.filter((el) => el.pageId === page.id && el.type === "text")
			.sort((a, b) => a.y - b.y || a.x - b.x);
		for (const el of texts) {
			if (el.type !== "text") continue;
			children.push(
				new Paragraph({
					children: [
						new TextRun({
							text: el.text || " ",
							bold: el.fontWeight === "bold",
							italics: el.fontStyle === "italic",
							underline: el.underline ? {} : undefined,
							size: Math.round(el.fontSize * 2),
							font: "Arial",
						}),
					],
					spacing: { after: 80 },
				}),
			);
		}
		const forms = doc.elements.filter(
			(el) => el.pageId === page.id && el.type === "form",
		);
		for (const el of forms) {
			if (el.type !== "form") continue;
			if (el.control === "checkbox") {
				children.push(
					new Paragraph({
						children: [
							new TextRun({
								text: `${el.checked ? "[x]" : "[ ]"} ${el.label ?? ""}`,
								size: 22,
							}),
						],
					}),
				);
			} else if (el.control === "textfield") {
				children.push(
					new Paragraph({
						children: [
							new TextRun({
								text: el.value ? String(el.value) : "________",
								size: 22,
							}),
						],
					}),
				);
			}
		}
	});

	const file = new Document({ sections: [{ children }] });
	return Packer.toBlob(file);
}
