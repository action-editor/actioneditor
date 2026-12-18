import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDelimitedText } from "../lib/sheet/parse-delimited";
import { visibleWindow } from "../lib/sheet/virtual-window";

describe("sheet CSV/TSV parse", () => {
	it("parses CSV into sparse A1 cells", () => {
		const text = "name,qty,price\napple,2,1.5\nbanana,5,0.75\n";
		const grid = parseDelimitedText(text, ",");
		assert.equal(grid.cells.A1?.input, "name");
		assert.equal(grid.cells.B2?.input, "2");
		assert.equal(grid.cells.C3?.input, "0.75");
		assert.ok(grid.rowCount >= 3);
		assert.ok(grid.colCount >= 3);
	});

	it("parses TSV", () => {
		const text = "a\tb\n1\t2\n";
		const grid = parseDelimitedText(text, "\t");
		assert.equal(grid.cells.A1?.input, "a");
		assert.equal(grid.cells.B2?.input, "2");
	});
});

describe("sheet grid virtualization window", () => {
	it("bounds a 10k-row window to a small mount set", () => {
		const win = visibleWindow(0, 28 * 24, 28, 10_000, 5);
		assert.ok(win.length < 50, `expected small window, got ${win.length}`);
		assert.equal(win.start, 0);

		const mid = visibleWindow(28 * 5000, 28 * 24, 28, 10_000, 5);
		assert.ok(mid.start > 4900);
		assert.ok(mid.end < 5100);
		assert.ok(mid.length < 50);
	});
});
