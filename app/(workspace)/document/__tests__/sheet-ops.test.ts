import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recomputeSheet } from "../lib/sheet/formula/evaluate";
import {
	setColWidth,
	setRowHeight,
	shiftCells,
} from "../lib/sheet/sheet-ops";
import type { SheetGrid } from "../lib/sheet/types";

describe("sheet row/col ops", () => {
	it("shifts cells and rewrites formula refs on row insert", () => {
		const cells = shiftCells(
			{
				A1: { input: "1" },
				A2: { input: "2" },
				A3: { input: "=SUM(A1:A2)" },
			},
			{ rowInsertAt: 1, count: 1 },
		);
		assert.equal(cells.A1?.input, "1");
		assert.equal(cells.A2, undefined); // gap inserted
		assert.equal(cells.A3?.input, "2");
		assert.equal(cells.A4?.input, "=SUM(A1:A3)");
	});

	it("marks deleted formula refs as #REF!", () => {
		const cells = shiftCells(
			{
				A1: { input: "10" },
				B1: { input: "=A1" },
			},
			{ colDeleteAt: 0, count: 1 },
		);
		assert.equal(cells.A1?.input, "=#REF!");
	});

	it("persists col/row sizes on the sheet model", () => {
		const sheet: SheetGrid = {
			id: "s",
			name: "Sheet1",
			cells: {},
			rowCount: 20,
			colCount: 10,
		};
		const withCol = setColWidth(sheet, 2, 160);
		const withRow = setRowHeight(withCol, 4, 40);
		assert.equal(withRow.colWidths?.[2], 160);
		assert.equal(withRow.rowHeights?.[4], 40);
		const recomputed = recomputeSheet(withRow);
		assert.deepEqual(recomputed, withRow.cells);
	});
});
