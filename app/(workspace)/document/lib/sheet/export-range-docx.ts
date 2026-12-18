import {
	Document,
	Packer,
	Paragraph,
	Table,
	TableCell,
	TableRow,
	TextRun,
	WidthType,
	type FileChild,
} from "docx";
import type { TablePage } from "./materialize-range";

function cell(text: string, bold = false) {
	return new TableCell({
		children: [
			new Paragraph({
				children: [new TextRun({ text: text || " ", bold, size: 18 })],
			}),
		],
	});
}

export async function exportTablePagesToDocxBlob(
	pages: TablePage[],
	title: string,
): Promise<Blob> {
	const children: FileChild[] = [
		new Paragraph({
			children: [new TextRun({ text: title, bold: true, size: 28 })],
			spacing: { after: 200 },
		}),
	];

	for (const page of pages) {
		children.push(
			new Paragraph({
				children: [
					new TextRun({
						text: `Page ${page.pageIndex + 1} / ${page.pageCount}`,
						italics: true,
						size: 18,
						color: "64748B",
					}),
				],
				spacing: { before: 200, after: 120 },
			}),
		);
		const rows = [
			new TableRow({
				children: page.headers.map((h) => cell(h, true)),
			}),
			...page.rows.map(
				(r) =>
					new TableRow({
						children: r.map((c) => cell(c)),
					}),
			),
		];
		children.push(
			new Table({
				width: { size: 100, type: WidthType.PERCENTAGE },
				rows,
			}),
		);
	}

	const doc = new Document({
		sections: [{ children }],
	});
	return Packer.toBlob(doc);
}
