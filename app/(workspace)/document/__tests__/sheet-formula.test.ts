import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateCellInput, recomputeSheet } from "../lib/sheet/formula/evaluate";
import type { SheetGrid } from "../lib/sheet/types";

describe("sheet formula engine", () => {
	it("evaluates literals and SUM ranges", () => {
		const cells = {
			A1: { input: "1" },
			A2: { input: "2" },
			A3: { input: "=SUM(A1:A2)" },
		};
		const getCell = (a1: string) => cells[a1 as keyof typeof cells];
		const a1 = evaluateCellInput("1", "A1", { getCell });
		const a3 = evaluateCellInput("=SUM(A1:A2)", "A3", { getCell });
		assert.equal(a1.value, 1);
		assert.equal(a3.value, 3);
	});

	it("detects cycles", () => {
		const cells = {
			A1: { input: "=A2" },
			A2: { input: "=A1" },
		};
		const sheet: SheetGrid = {
			id: "s",
			name: "Sheet1",
			cells,
			rowCount: 10,
			colCount: 10,
		};
		const next = recomputeSheet(sheet);
		assert.equal(next.A1?.error, "#CYCLE!");
	});

	it("supports IF and arithmetic", () => {
		const cells = {
			B1: { input: "10" },
			B2: { input: "=IF(B1>5, B1*2, 0)" },
		};
		const getCell = (a1: string) => cells[a1 as keyof typeof cells];
		const res = evaluateCellInput("=IF(B1>5, B1*2, 0)", "B2", { getCell });
		assert.equal(res.value, 20);
	});
});
