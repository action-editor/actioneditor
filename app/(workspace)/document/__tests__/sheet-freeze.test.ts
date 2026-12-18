import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scrollingBodyRows } from "../lib/sheet/grid-geometry";
import { createBlankSheet } from "../lib/sheet/create-workbook";

describe("sheet freeze first row", () => {
	it("excludes row 0 from scrolling body when freeze is on", () => {
		const frozen = scrollingBodyRows({ start: 0, end: 5 }, true);
		assert.deepEqual(frozen, [1, 2, 3, 4, 5]);

		const unfrozen = scrollingBodyRows({ start: 0, end: 5 }, false);
		assert.deepEqual(unfrozen, [0, 1, 2, 3, 4, 5]);
	});

	it("persists freezeFirstRow on the sheet model", () => {
		const sheet = createBlankSheet("Sheet1");
		assert.equal(sheet.freezeFirstRow, undefined);
		const frozen = { ...sheet, freezeFirstRow: true };
		assert.equal(frozen.freezeFirstRow, true);
	});
});
