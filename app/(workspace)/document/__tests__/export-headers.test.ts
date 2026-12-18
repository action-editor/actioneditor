import assert from "node:assert/strict";
import { describe, it } from "node:test";
import ExcelJS from "exceljs";
import { createBlankDocument } from "../lib/model/create-document";
import { newId } from "../lib/model/ids";
import { exportDocumentToDocxBlob } from "../lib/docx/export-docx";
import { exportDocumentToPdfBlob } from "../lib/pdf/export-pdf";
import { exportDocumentToPptxBlob } from "../lib/pptx/export-pptx";
import { toA1 } from "../lib/sheet/a1";
import { createBlankWorkbook } from "../lib/sheet/create-workbook";
import { exportWorkbookToXlsxBlob } from "../lib/sheet/export-xlsx";
import { exportTablePagesToDocxBlob } from "../lib/sheet/export-range-docx";
import { exportTablePagesToPdfBlob } from "../lib/sheet/export-range-pdf";
import { exportTablePagesToPptxBlob } from "../lib/sheet/export-range-pptx";
import { materializeRangePages } from "../lib/sheet/materialize-range";
import { recomputeSheet } from "../lib/sheet/formula/evaluate";

async function magic(blob: Blob, n = 4): Promise<string> {
	const buf = new Uint8Array(await blob.arrayBuffer());
	return String.fromCharCode(...buf.slice(0, n));
}

describe("export magic headers", () => {
	it("pages PDF/DOCX/PPTX start with %PDF or PK", async () => {
		const doc = createBlankDocument({ id: "export_pages", title: "Headers" });
		doc.elements.push({
			id: newId("el"),
			type: "text",
			pageId: doc.pages[0]!.id,
			x: 40,
			y: 40,
			width: 200,
			height: 24,
			rotation: 0,
			flow: "locked",
			text: "Hello",
			fontFamily: "Helvetica, Arial, sans-serif",
			fontSize: 16,
			fontWeight: "normal",
			fontStyle: "normal",
			underline: false,
			fill: "#111827",
			lineHeight: 1.2,
			textAlign: "left",
		});

		const pdf = await exportDocumentToPdfBlob(doc);
		const docx = await exportDocumentToDocxBlob(doc);
		const pptx = await exportDocumentToPptxBlob(doc);

		assert.equal(await magic(pdf), "%PDF");
		assert.equal(await magic(docx), "PK\u0003\u0004");
		assert.equal(await magic(pptx), "PK\u0003\u0004");
	});

	it("sheet range PDF/DOCX/PPTX and XLSX headers", async () => {
		const wb = createBlankWorkbook({ id: "export_wb", title: "SheetExp" });
		const sheet = wb.sheets[0]!;
		sheet.cells[toA1(0, 0)] = { input: "A" };
		sheet.cells[toA1(0, 1)] = { input: "B" };
		for (let r = 1; r <= 5; r++) {
			sheet.cells[toA1(r, 0)] = { input: `r${r}` };
			sheet.cells[toA1(r, 1)] = { input: String(r) };
		}
		sheet.cells = recomputeSheet(sheet);

		const { pages, title } = materializeRangePages(wb, {
			format: "pdf",
			sheetId: sheet.id,
			columns: [0, 1],
			rowStart: 1,
			rowEnd: 6,
			rowsPerPage: 10,
			includeHeaderRow: true,
			pageSize: "a4",
			orientation: "landscape",
		});

		const pdf = await exportTablePagesToPdfBlob(pages, title, {
			pageSize: "a4",
			orientation: "landscape",
		});
		const docx = await exportTablePagesToDocxBlob(pages, title);
		const pptx = await exportTablePagesToPptxBlob(pages, title, {
			pageSize: "widescreen",
		});
		const xlsx = await exportWorkbookToXlsxBlob(wb);

		assert.equal(await magic(pdf), "%PDF");
		assert.equal(await magic(docx), "PK\u0003\u0004");
		assert.equal(await magic(pptx), "PK\u0003\u0004");
		assert.equal(await magic(xlsx), "PK\u0003\u0004");
	});
});

describe("xlsx round-trip", () => {
	it("preserves values and formulas through export → exceljs reload", async () => {
		const wb = createBlankWorkbook({ id: "xlsx_rt", title: "RoundTrip" });
		const sheet = wb.sheets[0]!;
		sheet.name = "Data";
		sheet.cells[toA1(0, 0)] = { input: "1" };
		sheet.cells[toA1(1, 0)] = { input: "2" };
		sheet.cells[toA1(2, 0)] = { input: "=SUM(A1:A2)" };
		sheet.cells = recomputeSheet(sheet);
		assert.equal(sheet.cells[toA1(2, 0)]?.value, 3);

		const blob = await exportWorkbookToXlsxBlob(wb);
		const book = new ExcelJS.Workbook();
		await book.xlsx.load(await blob.arrayBuffer());
		const ws = book.getWorksheet("Data");
		assert.ok(ws);
		assert.equal(ws.getCell(1, 1).value, 1);
		assert.equal(ws.getCell(2, 1).value, 2);
		const c3 = ws.getCell(3, 1).value as { formula?: string; result?: number };
		assert.equal(c3.formula, "SUM(A1:A2)");
		assert.equal(c3.result, 3);
	});
});
