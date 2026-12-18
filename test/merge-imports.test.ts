import assert from "node:assert/strict";
import { test } from "node:test";
import { createMergeRow } from "../lib/bulk-generate/merge-data";
import {
	LEGACY_IMPORT_CREATED_AT,
	LEGACY_IMPORT_ID,
	addMergeImport,
	applyGroupMergeState,
	composeMergeData,
	composeMergeDataForIds,
	mergeImportsKey,
	createMergeImport,
	deleteMergeImport,
	ensureGroupMergeImports,
	renameKeyInImports,
	writeMergeDataInPlace,
	writeRowThroughImports,
} from "../lib/bulk-generate/merge-imports";
import { writeRowForks } from "../lib/bulk-generate/fork-row";
import {
	bulkGenerateToSave,
	duplicateTemplateGroup,
	mergeBulkGeneratePatch,
} from "../lib/bulk-generate/template-groups";
import {
	normalizeBulkGenerate,
	type BulkGenerateConfig,
} from "../lib/bulk-generate/types";

test("legacy mergeData wraps once with a stable import id", () => {
	const row = createMergeRow({ FIRST_NAME: "Ada" });
	const first = ensureGroupMergeImports({
		mergeData: { rows: [row] },
	});
	assert.equal(first.length, 1);
	assert.equal(first[0]!.id, LEGACY_IMPORT_ID);
	assert.equal(first[0]!.createdAt, LEGACY_IMPORT_CREATED_AT);
	assert.equal(first[0]!.label, "Current table");
	assert.equal(first[0]!.data.rows[0]!.values.FIRST_NAME, "Ada");

	const wrapAgain = ensureGroupMergeImports({
		mergeData: { rows: [row] },
	});
	assert.equal(mergeImportsKey(first), mergeImportsKey(wrapAgain));

	const again = ensureGroupMergeImports({
		mergeImports: first,
		mergeData: { rows: [createMergeRow({ FIRST_NAME: "Other" })] },
	});
	assert.equal(again[0]!.id, LEGACY_IMPORT_ID);
	assert.equal(again[0]!.data.rows[0]!.values.FIRST_NAME, "Ada");
});

test("empty table does not mint a Current table import", () => {
	assert.deepEqual(ensureGroupMergeImports({ mergeData: { rows: [] } }), []);
});

test("compose concatenates selected imports and skips unchecked", () => {
	const a = createMergeImport({
		label: "A",
		selected: true,
		data: { rows: [createMergeRow({ NAME: "Ann" })], columns: ["NAME"] },
	});
	const b = createMergeImport({
		label: "B",
		selected: false,
		data: { rows: [createMergeRow({ NAME: "Bob" })] },
	});
	const c = createMergeImport({
		label: "C",
		selected: true,
		data: { rows: [createMergeRow({ EMAIL: "c@x.com" })], columns: ["EMAIL"] },
	});
	const composed = composeMergeData([a, b, c]);
	assert.equal(composed.rows.length, 2);
	assert.equal(composed.rows[0]!.values.NAME, "Ann");
	assert.equal(composed.rows[1]!.values.EMAIL, "c@x.com");
	assert.ok(composed.columns?.includes("NAME"));
	assert.ok(composed.columns?.includes("EMAIL"));
});

test("normalizeBulkGenerate wraps a legacy group table", () => {
	const cfg = normalizeBulkGenerate({
		groups: [
			{
				id: "default",
				name: "Default",
				templatesByRatio: {},
				mergeData: { rows: [createMergeRow({ CITY: "Paris" })] },
			},
		],
	});
	const g = cfg.groups![0]!;
	assert.equal(g.mergeImports?.length, 1);
	assert.equal(g.mergeImports![0]!.id, LEGACY_IMPORT_ID);
	assert.equal(g.mergeData!.rows[0]!.values.CITY, "Paris");
});

test("in-place mergeData does not spawn an import when one is selected", () => {
	const existing = createMergeImport({
		label: "CSV",
		source: "csv",
		selected: true,
		data: { rows: [createMergeRow({ A: "1" })] },
	});
	const next = applyGroupMergeState(
		{ mergeImports: [existing] },
		{ mergeData: { rows: [createMergeRow({ A: "2" })] } },
	);
	assert.equal(next.mergeImports.length, 1);
	assert.equal(next.mergeImports[0]!.id, existing.id);
	assert.equal(next.mergeImports[0]!.data.rows[0]!.values.A, "2");
});

test("addImport appends a new mcp snapshot", () => {
	const existing = createMergeImport({
		label: "CSV",
		source: "csv",
		data: { rows: [createMergeRow({ A: "1" })] },
	});
	const next = applyGroupMergeState(
		{ mergeImports: [existing] },
		{
			addImport: true,
			mergeData: { rows: [createMergeRow({ A: "9" })] },
		},
	);
	assert.equal(next.mergeImports.length, 2);
	assert.equal(next.mergeImports[1]!.source, "mcp");
	assert.equal(next.mergeImports[1]!.data.rows[0]!.values.A, "9");
});

test("writeMergeDataInPlace with many selected uses a Manual import", () => {
	const a = createMergeImport({
		label: "A",
		source: "csv",
		selected: true,
		data: { rows: [createMergeRow({ A: "1" })] },
	});
	const b = createMergeImport({
		label: "B",
		source: "csv",
		selected: true,
		data: { rows: [createMergeRow({ B: "2" })] },
	});
	const next = writeMergeDataInPlace([a, b], {
		rows: [createMergeRow({ C: "3" })],
	});
	assert.equal(next.filter((i) => i.selected).length, 1);
	const manual = next.find((i) => i.source === "manual");
	assert.ok(manual);
	assert.equal(manual!.data.rows[0]!.values.C, "3");
	assert.equal(next.find((i) => i.id === a.id)?.selected, false);
});

test("deleteImport and selectImportIds", () => {
	const a = createMergeImport({ label: "A", selected: true });
	const b = createMergeImport({ label: "B", selected: true });
	const afterDelete = applyGroupMergeState(
		{ mergeImports: [a, b] },
		{ deleteImportId: a.id },
	);
	assert.equal(afterDelete.mergeImports.length, 1);
	assert.equal(afterDelete.mergeImports[0]!.id, b.id);

	const afterSelect = applyGroupMergeState(
		{ mergeImports: [a, b] },
		{ selectImportIds: [b.id] },
	);
	assert.equal(afterSelect.mergeImports.find((i) => i.id === a.id)?.selected, false);
	assert.equal(afterSelect.mergeImports.find((i) => i.id === b.id)?.selected, true);
});

test("composeMergeDataForIds ignores checkbox state", () => {
	const a = createMergeImport({
		label: "A",
		selected: false,
		data: { rows: [createMergeRow({ N: "1" })] },
	});
	const b = createMergeImport({
		label: "B",
		selected: true,
		data: { rows: [createMergeRow({ N: "2" })] },
	});
	const composed = composeMergeDataForIds([a, b], [a.id]);
	assert.equal(composed.rows.length, 1);
	assert.equal(composed.rows[0]!.values.N, "1");
});

test("writeRowThroughImports and writeRowForks land on the source import", () => {
	const row = createMergeRow({ X: "1" });
	const imp = createMergeImport({
		label: "A",
		data: { rows: [row] },
	});
	const patched = writeRowThroughImports([imp], row.id, (r) => ({
		...r,
		ignored: true,
	}));
	assert.equal(patched[0]!.data.rows[0]!.ignored, true);

	const cfg: BulkGenerateConfig = {
		groups: [
			{
				id: "default",
				name: "Default",
				templatesByRatio: { "9:16": "tpl_m" },
				mergeImports: [imp],
				mergeData: composeMergeData([imp]),
			},
		],
		selectedGroupId: "default",
	};
	const forked = writeRowForks(cfg, "default", row.id, { "9:16": "tpl_fork" });
	const owner = forked.groups![0]!.mergeImports!.find((i) => i.id === imp.id);
	assert.equal(owner!.data.rows[0]!.templatesByRatio?.["9:16"], "tpl_fork");
});

test("renameKeyInImports updates every import", () => {
	const a = createMergeImport({
		data: { rows: [createMergeRow({ FIRST_NAME: "A" })], columns: ["FIRST_NAME"] },
	});
	const b = createMergeImport({
		data: { rows: [createMergeRow({ FIRST_NAME: "B" })], columns: ["FIRST_NAME"] },
	});
	const next = renameKeyInImports([a, b], "FIRST_NAME", "GIVEN");
	assert.equal(next[0]!.data.rows[0]!.values.GIVEN, "A");
	assert.equal(next[1]!.data.rows[0]!.values.GIVEN, "B");
});

test("omitting mergeImports on a reframe PATCH keeps history", () => {
	const imp = createMergeImport({
		label: "Keep",
		data: { rows: [createMergeRow({ A: "1" })] },
	});
	const stored = normalizeBulkGenerate({
		groups: [
			{
				id: "default",
				name: "Default",
				templatesByRatio: { "9:16": "tpl_a" },
				mergeImports: [imp],
			},
		],
	});
	const next = mergeBulkGeneratePatch(stored, {
		templatesByRatio: { "9:16": "tpl_a" },
		reframe: { enabled: true, targetRatios: ["9:16"] },
	});
	assert.equal(next.groups![0]!.mergeImports?.length, 1);
	assert.equal(next.groups![0]!.mergeImports![0]!.label, "Keep");
});

test("bulkGenerateToSave omits unchanged mergeImports", () => {
	const imp = createMergeImport({
		data: { rows: [createMergeRow({ A: "1" })] },
	});
	const cfg = normalizeBulkGenerate({
		groups: [
			{
				id: "default",
				name: "Default",
				templatesByRatio: {},
				mergeImports: [imp],
			},
		],
	});
	const payload = bulkGenerateToSave(cfg, cfg);
	assert.equal("mergeImports" in (payload.groups![0] ?? {}), false);
	assert.equal("mergeData" in (payload.groups![0] ?? {}), false);
});

test("duplicateTemplateGroup clones mergeImports", () => {
	const row = createMergeRow({ A: "1" });
	row.templatesByRatio = { "9:16": "tpl_old" };
	const imp = createMergeImport({
		label: "Src",
		data: { rows: [row] },
	});
	const cfg = normalizeBulkGenerate({
		groups: [
			{
				id: "default",
				name: "Default",
				templatesByRatio: { "9:16": "tpl_old" },
				mergeImports: [imp],
			},
		],
	});
	const dup = duplicateTemplateGroup(cfg, "default", {
		newGroupId: "grp_copy",
		name: "Copy",
		clonedTemplateIds: { tpl_old: "tpl_new" },
	});
	const copy = dup.groups!.find((g) => g.id === "grp_copy");
	assert.ok(copy?.mergeImports?.length);
	assert.equal(copy!.mergeImports![0]!.label, "Src");
	assert.notEqual(copy!.mergeImports![0]!.id, imp.id);
	assert.equal(
		copy!.mergeImports![0]!.data.rows[0]!.templatesByRatio?.["9:16"],
		"tpl_new",
	);
});

test("CSV addMergeImport selectOnly unchecks prior imports", () => {
	const old = createMergeImport({
		label: "Old",
		selected: true,
		data: { rows: [createMergeRow({ A: "old" })] },
	});
	const created = createMergeImport({
		source: "csv",
		label: "New",
		data: { rows: [createMergeRow({ A: "new" })] },
	});
	const next = addMergeImport([old], created, { selectOnly: true });
	assert.equal(next.find((i) => i.id === old.id)?.selected, false);
	assert.equal(next[1]!.selected, true);
	assert.equal(composeMergeData(next).rows[0]!.values.A, "new");
});

test("deleteMergeImport then compose is empty when none remain selected", () => {
	const a = createMergeImport({
		selected: true,
		data: { rows: [createMergeRow({ A: "1" })] },
	});
	const next = deleteMergeImport([a], a.id);
	assert.deepEqual(composeMergeData(next).rows, []);
});
