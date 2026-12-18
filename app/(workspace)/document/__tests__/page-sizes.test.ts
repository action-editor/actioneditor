import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	fromPoints,
	resolvePageSizePt,
	toPoints,
} from "../lib/model/page-sizes";

describe("document page sizes", () => {
	it("resolves letter portrait and landscape", () => {
		const portrait = resolvePageSizePt({
			kind: "preset",
			name: "letter",
			orientation: "portrait",
		});
		assert.equal(portrait.widthPt, 612);
		assert.equal(portrait.heightPt, 792);

		const landscape = resolvePageSizePt({
			kind: "preset",
			name: "letter",
			orientation: "landscape",
		});
		assert.equal(landscape.widthPt, 792);
		assert.equal(landscape.heightPt, 612);
	});

	it("converts custom mm sizes to points", () => {
		const widthPt = toPoints(210, "mm");
		const heightPt = toPoints(297, "mm");
		const size = resolvePageSizePt({
			kind: "custom",
			widthPt,
			heightPt,
			unit: "mm",
		});
		assert.ok(Math.abs(size.widthPt - 595.28) < 0.5);
		assert.ok(Math.abs(size.heightPt - 841.89) < 0.5);
		assert.ok(Math.abs(fromPoints(size.widthPt, "mm") - 210) < 0.05);
	});
});
