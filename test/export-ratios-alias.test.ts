import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyExportRatiosAliasToBulk,
	patchIncludesExportRatios,
} from "../lib/bulk-generate/export-ratios";

test("patchIncludesExportRatios is true only when the key is on the patch", () => {
	assert.equal(patchIncludesExportRatios({ exportRatios: ["9:16"] }), true);
	assert.equal(patchIncludesExportRatios({ exportRatios: [] }), true);
	assert.equal(patchIncludesExportRatios({ reframe: { targetRatios: ["16:9"] } }), false);
});

test("applyExportRatiosAliasToBulk copies a non-empty list onto targetRatios", () => {
	const next = applyExportRatiosAliasToBulk(
		{
			exportRatios: ["9:16", "16:9"],
			reframe: { enabled: false, targetRatios: ["1:1"], outputQuality: "1080p" },
		},
		true,
	);
	assert.equal("exportRatios" in next, false);
	const reframe = next.reframe as { enabled: boolean; targetRatios: string[]; outputQuality: string };
	assert.equal(reframe.enabled, true);
	assert.deepEqual(reframe.targetRatios, ["9:16", "16:9"]);
	assert.equal(reframe.outputQuality, "1080p");
});

test("empty exportRatios drops the alias and leaves targetRatios alone", () => {
	const next = applyExportRatiosAliasToBulk(
		{
			exportRatios: [],
			reframe: { enabled: true, targetRatios: ["9:16", "16:9"] },
		},
		true,
	);
	assert.equal("exportRatios" in next, false);
	assert.deepEqual((next.reframe as { targetRatios: string[] }).targetRatios, [
		"9:16",
		"16:9",
	]);
});

test("unrelated writes do not fold leftover exportRatios", () => {
	const bulk = {
		exportRatios: ["9:16"],
		reframe: { enabled: true, targetRatios: ["9:16", "16:9"] },
		slides: [{ id: "s1" }],
	};
	const next = applyExportRatiosAliasToBulk(bulk, false);
	assert.deepEqual(next, bulk);
});
