/**
 * lib/doc-parse reads spreadsheets, Word and PowerPoint files outside a
 * browser, and extractPdfText reads a PDF on a server. These run in plain
 * Node, the way the pipeline planner does: no window, no DOMParser, no
 * IndexedDB.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { PDFDocument, StandardFonts } from "pdf-lib";
import * as XLSX from "xlsx";
import { officeKindOf } from "../lib/doc-parse/kinds";
import { parseDocxBytes, parsePptxBytes } from "../lib/doc-parse/office";
import { parseXlsBytes, parseXlsxBytes } from "../lib/doc-parse/sheets";
import { MAX_OFFICE_BYTES, officeFileToText } from "../lib/doc-parse/to-text";
import { isDocumentSource, isOfficeSource, isTextSource } from "../lib/pipeline/agent/classify-source";
import { extractPdfText } from "../lib/video-template/pdf-rag";

async function xlsxBytes(): Promise<Uint8Array> {
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet("Leads");
	ws.addRow(["NAME", "CITY", "PRICE", "TOTAL"]);
	ws.addRow(["Ana", "Austin", 10, { formula: "C2*2", result: 20 }]);
	ws.addRow(["Bo", "Boise", 15, { formula: "C3*2", result: 30 }]);
	return new Uint8Array(await wb.xlsx.writeBuffer());
}

function xlsBytes(): Uint8Array {
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(
		wb,
		XLSX.utils.aoa_to_sheet([
			["NAME", "CITY"],
			["Ana", "Austin"],
		]),
		"Sheet1",
	);
	return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "biff8" }));
}

async function docxBytes(): Promise<Uint8Array> {
	const zip = new JSZip();
	zip.file(
		"word/document.xml",
		'<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
			'<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Spring Sale</w:t></w:r></w:p><w:p/>' +
			'<w:p><w:r><w:t xml:space="preserve">Everything </w:t></w:r><w:r><w:t>20% off.</w:t></w:r></w:p>' +
			"</w:body></w:document>",
	);
	return zip.generateAsync({ type: "uint8array" });
}

async function pptxBytes(): Promise<Uint8Array> {
	const zip = new JSZip();
	const ns =
		'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
	zip.file(
		"ppt/presentation.xml",
		`<?xml version="1.0"?><p:presentation ${ns}><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
	);
	const shape = (y: number, text: string) =>
		`<p:sp><p:spPr><a:xfrm><a:off x="914400" y="${y}"/><a:ext cx="6000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="3200"/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
	// Shapes out of reading order: the text comes back top to bottom.
	zip.file(
		"ppt/slides/slide1.xml",
		`<?xml version="1.0"?><p:sld ${ns}><p:cSld><p:spTree>${shape(3000000, "Up 12%")}${shape(914400, "Quarterly results")}</p:spTree></p:cSld></p:sld>`,
	);
	zip.file(
		"ppt/slides/slide2.xml",
		`<?xml version="1.0"?><p:sld ${ns}><p:cSld><p:spTree>${shape(914400, "Thank you")}</p:spTree></p:cSld></p:sld>`,
	);
	return zip.generateAsync({ type: "uint8array" });
}

test("officeKindOf goes by extension, then content type", () => {
	assert.equal(officeKindOf("Leads.XLSX"), "xlsx");
	assert.equal(officeKindOf("old.xls"), "xls");
	assert.equal(officeKindOf("a.csv?token=1"), "csv");
	assert.equal(officeKindOf("data.tsv"), "tsv");
	assert.equal(officeKindOf("brief.docx"), "docx");
	assert.equal(officeKindOf("deck.pptx"), "pptx");
	assert.equal(
		officeKindOf(
			"download",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; charset=binary",
		),
		"xlsx",
	);
	assert.equal(officeKindOf("notes.txt", "text/plain"), null);
	assert.equal(officeKindOf("clip.mp4", "video/mp4"), null);
});

test("planner classifies Office files and spreadsheets as documents, not raw text", () => {
	const file = (name: string, contentType?: string) => ({ fileId: name, name, contentType });
	for (const name of ["a.xlsx", "a.xls", "a.csv", "a.docx", "a.pptx"]) {
		assert.ok(isOfficeSource(file(name)), name);
		assert.ok(isDocumentSource(file(name)), name);
		assert.ok(!isTextSource(file(name)), name);
	}
	assert.ok(isTextSource(file("a.md")));
	assert.ok(!isOfficeSource(file("a.md")));
	assert.ok(isOfficeSource(file("export", "text/csv")));
	assert.ok(!isTextSource(file("export", "text/csv")));
});

test("parseXlsxBytes keeps formulas and the values Excel saved for them", async () => {
	const [sheet] = await parseXlsxBytes(await xlsxBytes());
	assert.equal(sheet?.name, "Leads");
	assert.equal(sheet?.cells.A1?.input, "NAME");
	assert.equal(sheet?.cells.C2?.input, "10");
	assert.equal(sheet?.cells.D2?.input, "=C2*2");
	assert.equal(sheet?.cachedValues.D2, "20");
	assert.equal(sheet?.maxRow, 3);
	assert.equal(sheet?.maxCol, 4);
});

test("parseXlsBytes reads a legacy .xls", async () => {
	const [sheet] = await parseXlsBytes(xlsBytes());
	assert.equal(sheet?.cells.A2?.input, "Ana");
	assert.equal(sheet?.cells.B2?.input, "Austin");
});

test("spreadsheets become rows of cells, formulas shown as their saved values", async () => {
	assert.equal(
		await officeFileToText(await xlsxBytes(), "xlsx"),
		"NAME | CITY | PRICE | TOTAL\nAna | Austin | 10 | 20\nBo | Boise | 15 | 30",
	);
	assert.equal(await officeFileToText(xlsBytes(), "xls"), "NAME | CITY\nAna | Austin");
	assert.equal(
		await officeFileToText(new TextEncoder().encode('NAME,NOTE\nAna,"hi, there"\n'), "csv"),
		"NAME | NOTE\nAna | hi, there",
	);
	assert.equal(
		await officeFileToText(new TextEncoder().encode("NAME\tCITY\nBo\tBoise\n"), "tsv"),
		"NAME | CITY\nBo | Boise",
	);
});

test("parseDocxBytes reads paragraphs without a browser DOMParser", async () => {
	assert.equal(typeof (globalThis as { DOMParser?: unknown }).DOMParser, "undefined");
	const blocks = await parseDocxBytes(await docxBytes());
	assert.deepEqual(blocks, [
		{ type: "paragraph", text: "Spring Sale", bold: true },
		{ type: "spacer", height: 10 },
		{ type: "paragraph", text: "Everything 20% off.", bold: false },
	]);
	assert.equal(await officeFileToText(await docxBytes(), "docx"), "Spring Sale\n\nEverything 20% off.");
});

test("parsePptxBytes reads slide size and positioned text; text comes top to bottom", async () => {
	const parsed = await parsePptxBytes(await pptxBytes());
	assert.equal(parsed.widthPt, 960);
	assert.equal(parsed.heightPt, 540);
	assert.equal(parsed.slides.length, 2);
	assert.equal(parsed.slides[0]?.[0]?.fontSize, 32);
	assert.equal(
		await officeFileToText(await pptxBytes(), "pptx"),
		"## Slide 1\nQuarterly results\nUp 12%\n\n## Slide 2\nThank you",
	);
});

test("officeFileToText refuses a file past the size cap", async () => {
	await assert.rejects(
		officeFileToText(new Uint8Array(MAX_OFFICE_BYTES + 1), "csv"),
		/limit for reading it here/,
	);
});

test("extractPdfText reads a PDF on a server (pdf.js fake worker loaded up front)", async () => {
	const pdf = await PDFDocument.create();
	const font = await pdf.embedFont(StandardFonts.Helvetica);
	const page = pdf.addPage([612, 792]);
	page.drawText("Invoice 42", { x: 72, y: 720, size: 24, font });
	page.drawText("Widget 3 $9.00", { x: 72, y: 680, size: 12, font });
	const text = await extractPdfText(new Blob([new Uint8Array(await pdf.save())], { type: "application/pdf" }));
	assert.match(text, /Invoice 42/);
	assert.match(text, /Widget 3 \$9\.00/);
});

test("ingestSourceContent reads a spreadsheet as text instead of skipping it", async () => {
	const { ingestSourceContent } = await import("../lib/video-template/ingest-content");
	const bytes = await xlsxBytes();
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response(new Blob([new Uint8Array(bytes)]))) as typeof fetch;
	try {
		const out = await ingestSourceContent({
			topic: "Leads",
			files: [{ fileId: "f1", name: "Leads.xlsx", url: "https://example.test/Leads.xlsx" }],
		});
		assert.deepEqual(out.textBlocks, [
			"## Leads.xlsx\nNAME | CITY | PRICE | TOTAL\nAna | Austin | 10 | 20\nBo | Boise | 15 | 30",
		]);
	} finally {
		globalThis.fetch = realFetch;
	}
});

test("the planner reads a spreadsheet as Excel shows it, as Merge Data does", async () => {
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet("Leads");
	ws.addRow(["Spring leads"]);
	ws.addRow(["NAME", "PRICE", "OFF", "TOTAL"]);
	const r = ws.addRow(["Ana", 9, 0.2, { formula: "B3*2", result: 18 }]);
	r.getCell(2).numFmt = '"$"#,##0.00';
	r.getCell(3).numFmt = "0%";
	r.getCell(4).numFmt = '"$"#,##0.00';
	ws.addRow(["Hidden", 1]).hidden = true;
	ws.addRow(["Bo", 15]);
	const bytes = new Uint8Array(await wb.xlsx.writeBuffer());
	assert.equal(
		await officeFileToText(bytes, "xlsx"),
		"Spring leads\nNAME | PRICE | OFF | TOTAL\nAna | $9.00 | 20% | $18.00\nBo | 15",
	);
});
