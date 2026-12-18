/**
 * Merge Data takes a spreadsheet the way it takes a CSV: lib/bulk-generate/
 * read-table.ts reads the file into columns + rows, and importTableIntoMergeData
 * does the matching. Cells come in as Excel shows them.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import * as XLSX from "xlsx";
import { importCsvIntoMergeData, importTableIntoMergeData } from "../lib/bulk-generate/merge-data";
import {
	gridToTable,
	readTableFile,
	tableImportName,
	tableKindOf,
} from "../lib/bulk-generate/read-table";

function fileOf(name: string, bytes: Uint8Array | string, type = ""): File {
	return new File([typeof bytes === "string" ? bytes : new Uint8Array(bytes)], name, { type });
}

/** A title row, formats, a formula, a link, a filtered-out row, and a notes sheet. */
async function workbook(withSecondDataSheet = false): Promise<Uint8Array> {
	const wb = new ExcelJS.Workbook();
	const ws = wb.addWorksheet("Leads");
	ws.addRow(["Spring report"]);
	ws.addRow([]);
	ws.addRow(["First Name", "DATE", "PRICE", "OFF", "TOTAL", "LINK", ""]);
	const r = ws.addRow([
		"Ana",
		new Date(Date.UTC(2026, 11, 2)),
		9,
		0.2,
		{ formula: "C4*2", result: 18 },
		{ text: "Book now", hyperlink: "https://x.test/a" },
		"no header",
	]);
	r.getCell(2).numFmt = "m/d/yyyy";
	r.getCell(3).numFmt = '"$"#,##0.00';
	r.getCell(4).numFmt = "0%";
	r.getCell(5).numFmt = '"$"#,##0.00';
	const hidden = ws.addRow(["Hidden", null, 1]);
	hidden.hidden = true;
	ws.addRow([]);
	ws.addRow(["Bo", null, 15]);
	wb.addWorksheet("Notes").addRow(["Just a note"]);
	if (withSecondDataSheet) {
		const w2 = wb.addWorksheet("Partners");
		w2.addRow(["FIRST_NAME"]);
		w2.addRow(["Cy"]);
	}
	return new Uint8Array(await wb.xlsx.writeBuffer());
}

test("tableKindOf goes by extension, then content type", () => {
	assert.equal(tableKindOf("a.CSV"), "csv");
	assert.equal(tableKindOf("a.tsv"), "tsv");
	assert.equal(tableKindOf("a.xlsx"), "xlsx");
	assert.equal(tableKindOf("a.xlsm"), "xlsx");
	assert.equal(tableKindOf("a.xls"), "xls");
	assert.equal(tableKindOf("a.ods"), "xls");
	assert.equal(
		tableKindOf("download", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
		"xlsx",
	);
	assert.equal(tableKindOf("a.docx"), null);
	assert.equal(tableKindOf("a.txt", "text/plain"), null);
});

test("an .xlsx comes in as Excel shows it: formats, saved formula values, links", async () => {
	const file = await readTableFile(fileOf("Spring Leads.xlsx", await workbook()));
	assert.equal(file.kind, "xlsx");
	// The notes sheet has a header but no rows, so it is not offered.
	assert.deepEqual(file.sheets.map((s) => s.name), ["Leads"]);
	const [sheet] = file.sheets;
	assert.deepEqual(sheet?.columns, ["First Name", "DATE", "PRICE", "OFF", "TOTAL", "LINK"]);
	assert.deepEqual(sheet?.rows, [
		{
			"First Name": "Ana",
			DATE: "12/2/2026",
			PRICE: "$9.00",
			OFF: "20%",
			TOTAL: "$18.00",
			LINK: "Book now",
		},
		{ "First Name": "Bo", DATE: "", PRICE: "15", OFF: "", TOTAL: "", LINK: "" },
	]);
	assert.equal(sheet?.hiddenRows, 1);
	assert.equal(tableImportName(file, sheet!), "Spring Leads");
});

test("a workbook with two filled sheets offers both, named file – sheet", async () => {
	const file = await readTableFile(fileOf("Leads.xlsx", await workbook(true)));
	assert.deepEqual(file.sheets.map((s) => s.name), ["Leads", "Partners"]);
	assert.equal(tableImportName(file, file.sheets[1]!), "Leads – Partners");
});

test("a spreadsheet's rows match bound keys like a CSV's", async () => {
	const file = await readTableFile(fileOf("Leads.xlsx", await workbook()));
	const result = importTableIntoMergeData(file.sheets[0]!, ["FIRST_NAME", "PRICE", "CTA"]);
	assert.equal(result.rowCount, 2);
	assert.equal(result.data.rows[0]?.values.FIRST_NAME, "Ana");
	assert.equal(result.data.rows[0]?.values.PRICE, "$9.00");
	assert.deepEqual(result.missingColumns, ["CTA"]);
});

test("a legacy .xls reads the same way", async () => {
	const wb = XLSX.utils.book_new();
	XLSX.utils.book_append_sheet(
		wb,
		XLSX.utils.aoa_to_sheet([
			["NAME", "CITY"],
			["Ana", "Austin"],
		]),
		"Sheet1",
	);
	const bytes = new Uint8Array(XLSX.write(wb, { type: "array", bookType: "biff8" }));
	const file = await readTableFile(fileOf("old.xls", bytes));
	assert.deepEqual(file.sheets[0]?.rows, [{ NAME: "Ana", CITY: "Austin" }]);
});

test("a CSV imports exactly as importCsvIntoMergeData does", async () => {
	const csv = 'FIRST_NAME,CTA,IGNORED\nAna,"Buy, now",\nBo,Go,yes\n';
	const file = await readTableFile(fileOf("leads.csv", csv, "text/csv"));
	const viaFile = importTableIntoMergeData(file.sheets[0]!, ["FIRST_NAME"]);
	const direct = importCsvIntoMergeData(csv, ["FIRST_NAME"]);
	const strip = (r: typeof direct) => ({ ...r, data: { ...r.data, rows: r.data.rows.map(({ id: _id, ...rest }) => rest) } });
	assert.deepEqual(strip(viaFile), strip(direct));
	assert.equal(viaFile.data.rows[1]?.ignored, true);
});

test("a TSV reads with tabs, quotes and all", async () => {
	const file = await readTableFile(fileOf("a.tsv", 'NAME\tNOTE\nAna\t"hi\tthere"\n'));
	assert.deepEqual(file.sheets[0]?.rows, [{ NAME: "Ana", NOTE: "hi\tthere" }]);
});

test("gridToTable: first filled row is the header; blank and repeated headers dropped", () => {
	assert.deepEqual(
		gridToTable([
			["", ""],
			["NAME", "", "NAME", "CITY"],
			["Ana", "x", "dup", "Austin"],
			["", "y", "", ""],
		]),
		{ columns: ["NAME", "CITY"], rows: [{ NAME: "Ana", CITY: "Austin" }] },
	);
	assert.deepEqual(gridToTable([]), { columns: [], rows: [] });
});

test("an empty workbook or a non-table file", async () => {
	const wb = new ExcelJS.Workbook();
	wb.addWorksheet("Empty");
	const file = await readTableFile(fileOf("e.xlsx", new Uint8Array(await wb.xlsx.writeBuffer())));
	assert.deepEqual(file.sheets, []);
	await assert.rejects(readTableFile(fileOf("brief.docx", "x")), /CSV, TSV or Excel/);
});

test("gridToTable skips a title and a note above the header", () => {
	assert.deepEqual(
		gridToTable([
			["Q4 leads"],
			["exported 12/2", ""],
			["NAME", "CITY", "PRICE"],
			["Ana", "Austin", "9"],
		]).columns,
		["NAME", "CITY", "PRICE"],
	);
	// A one-column table still has its header first.
	assert.deepEqual(gridToTable([["NAME"], ["Ana"]]).rows, [{ NAME: "Ana" }]);
});

test("pickTableSheet takes a named sheet, else the first; a wrong name lists the sheets", async () => {
	const file = await readTableFile(fileOf("Leads.xlsx", await workbook(true)));
	const { pickTableSheet } = await import("../lib/bulk-generate/read-table");
	assert.equal(pickTableSheet(file).name, "Leads");
	assert.equal(pickTableSheet(file, " partners ").name, "Partners");
	assert.throws(() => pickTableSheet(file, "Notes"), /Sheets with rows: Leads, Partners\./);
	assert.throws(() => pickTableSheet({ baseName: "e", kind: "xlsx", sheets: [] }), /no rows/);
});

test("generate_videos_from_csv { fileUrl }: fetched, sheet picked, named; bad input explained", async () => {
	const { readTableFromUrl } = await import("../packages/actioneditor-editor/services/merge-table-url");
	const bytes = await workbook(true);
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (u: URL | string) =>
		String(u).includes("missing")
			? new Response("no", { status: 404 })
			: new Response(new Blob([new Uint8Array(bytes)]), {
					headers: { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
				})) as typeof fetch;
	try {
		const first = await readTableFromUrl("https://files.test/Q4%20Leads.xlsx");
		assert.equal(first.name, "Q4 Leads – Leads");
		assert.equal(first.sheet.rows[0]?.PRICE, "$9.00");
		assert.equal((await readTableFromUrl("https://files.test/Q4%20Leads.xlsx", undefined, "partners")).name, "Q4 Leads – Partners");
		// No extension in the address: the content type says what it is.
		assert.equal((await readTableFromUrl("https://files.test/download?id=7")).sheet.name, "Leads");
		await assert.rejects(readTableFromUrl("https://files.test/missing.xlsx"), /HTTP 404/);
		await assert.rejects(readTableFromUrl("ftp://files.test/a.xlsx"), /https address/);
		await assert.rejects(readTableFromUrl("https://files.test/a.xlsx", undefined, "Nope"), /Sheets with rows: Leads, Partners/);
	} finally {
		globalThis.fetch = realFetch;
	}
});
