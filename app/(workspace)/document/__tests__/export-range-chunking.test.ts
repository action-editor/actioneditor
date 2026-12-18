import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBlankWorkbook } from "../lib/sheet/create-workbook";
import { materializeRangePages } from "../lib/sheet/materialize-range";
import { toA1 } from "../lib/sheet/a1";

describe("export range chunking", () => {
	it("chunks 25 data rows into 3 pages at 10 rows/page with header", () => {
		const wb = createBlankWorkbook({ id: "wb_chunk", title: "Chunk" });
		const sheet = wb.sheets[0]!;
		// header + 25 data rows
		sheet.cells[toA1(0, 0)] = { input: "A" };
		sheet.cells[toA1(0, 1)] = { input: "B" };
		sheet.cells[toA1(0, 2)] = { input: "C" };
		for (let r = 1; r <= 25; r++) {
			sheet.cells[toA1(r, 0)] = { input: `r${r}` };
			sheet.cells[toA1(r, 1)] = { input: String(r) };
			sheet.cells[toA1(r, 2)] = { input: String(r * 10) };
		}
		sheet.rowCount = 30;
		sheet.colCount = 5;

		const { pages } = materializeRangePages(wb, {
			format: "pptx",
			sheetId: sheet.id,
			columns: [0, 1, 2],
			rowStart: 1,
			rowEnd: 26,
			rowsPerPage: 10,
			includeHeaderRow: true,
		});

		assert.equal(pages.length, 3);
		assert.deepEqual(pages[0]?.headers, ["A", "B", "C"]);
		assert.equal(pages[0]?.rows.length, 10);
		assert.equal(pages[1]?.rows.length, 10);
		assert.equal(pages[2]?.rows.length, 5);
		assert.equal(pages[0]?.pageCount, 3);
		assert.equal(pages[2]?.rows[0]?.[0], "r21");
	});
});
