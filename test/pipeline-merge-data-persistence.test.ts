/**
 * pipeline-merge-data-persistence.test.ts
 *
 * The Merge Data table lives at
 * `pipeline_configs.generation_settings.bulkGenerate.mergeData` — a JSONB blob
 * shared by the pipeline's owner and every `editor` collaborator, saved by a
 * debounced autosave that sends the whole `bulkGenerate` object.
 *
 * That shape has one sharp edge: a tab which has been open a while holds an old
 * copy of the rows, so *any* save it makes would ship them back and delete rows
 * added elsewhere. Two things stop that — the client omits `mergeData` it did
 * not change, and the server merges `bulkGenerate` one level deep so an omitted
 * table means "keep what is stored" rather than "delete it". These tests pin
 * both halves, because the failure is silent and destroys user data.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createMergeRow } from "../lib/bulk-generate/merge-data";
import { bulkGenerateToSave, mergeBulkGeneratePatch } from "../lib/bulk-generate/template-groups";
import { normalizeBulkGenerate, type BulkGenerateConfig } from "../lib/bulk-generate/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/* ── Server: how a settings PATCH merges ──────────────────────────── */

/**
 * The merge the PATCH route performs, mirrored here so the rule is testable
 * without a database. Kept in lockstep by the source assertions below.
 */
function mergeSettings(
	prev: Record<string, unknown>,
	patch: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...prev, ...patch };
	if (patch.bulkGenerate && typeof patch.bulkGenerate === "object") {
		merged.bulkGenerate = mergeBulkGeneratePatch(
			(prev.bulkGenerate as Record<string, unknown>) ?? {},
			patch.bulkGenerate as Record<string, unknown>,
		);
	}
	return merged;
}

test("a save that omits mergeData keeps the stored rows", () => {
	const stored = {
		videoGeneration: true,
		bulkGenerate: {
			templatesByRatio: { "9:16": "tpl_a" },
			mergeData: {
				rows: [createMergeRow({ HEADLINE: "from another device" })],
			},
		},
	};

	// A tab saving only a reframe change: `mergeData` is absent from its patch.
	const next = mergeSettings(stored, {
		bulkGenerate: {
			templatesByRatio: { "9:16": "tpl_a" },
			reframe: { enabled: true, targetRatios: ["9:16"] },
		},
	});

	const bulk = next.bulkGenerate as BulkGenerateConfig;
	assert.equal(bulk.mergeData?.rows.length, 1);
	assert.equal(bulk.mergeData?.rows[0].values.HEADLINE, "from another device");
	// The keys it did send still land.
	assert.deepEqual(bulk.reframe?.targetRatios, ["9:16"]);
});

test("a save that includes mergeData replaces it wholesale, so deleting a row works", () => {
	const stored = {
		bulkGenerate: {
			mergeData: {
				rows: [createMergeRow({ A: "1" }), createMergeRow({ A: "2" })],
			},
		},
	};

	const next = mergeSettings(stored, {
		bulkGenerate: { mergeData: { rows: [createMergeRow({ A: "1" })] } },
	});

	// Row-level deep-merging would make deletion impossible; the table is
	// deliberately replaced as a unit by whoever is editing it.
	assert.equal(
		(next.bulkGenerate as BulkGenerateConfig).mergeData?.rows.length,
		1,
	);
});

test("other top-level settings still merge shallowly", () => {
	const next = mergeSettings(
		{ videoGeneration: true, imageGeneration: false },
		{ imageGeneration: true },
	);
	assert.equal(next.videoGeneration, true);
	assert.equal(next.imageGeneration, true);
});

/* ── Client: which rows a tab claims to own ───────────────────────── */

/** Client omit — same helper the drawer calls. */

test("a tab that never touched the table does not send rows back", () => {
	const fromDb: BulkGenerateConfig = {
		mergeData: { rows: [createMergeRow({ A: "1" })] },
	};
	// Loaded, then only a reframe toggle changed.
	const local: BulkGenerateConfig = {
		...fromDb,
		reframe: { enabled: true, targetRatios: ["9:16"] } as never,
	};

	const payload = bulkGenerateToSave(local, fromDb);
	assert.equal("mergeData" in payload, false);
	assert.equal("mergeData" in (payload.groups?.[0] ?? {}), false);
});

test("a tab that edited the table does send its rows", () => {
	const first = createMergeRow({ A: "1" });
	const fromDb: BulkGenerateConfig = { mergeData: { rows: [first] } };
	const local: BulkGenerateConfig = {
		mergeData: { rows: [first, createMergeRow({ A: "2" })] },
	};

	const payload = bulkGenerateToSave(local, fromDb);
	assert.equal(payload.groups?.[0]?.mergeData?.rows.length, 2);
});

test("clearing the table is an edit, not an omission", () => {
	const fromDb: BulkGenerateConfig = {
		mergeData: { rows: [createMergeRow({ A: "1" })] },
	};
	const payload = bulkGenerateToSave({ mergeData: { rows: [] } }, fromDb);
	// Deliberately emptying the table has to reach the server, or Delete all
	// would look like it worked and come back on the next load.
	assert.deepEqual(payload.groups?.[0]?.mergeData?.rows, []);
});

test("omitting one group's table keeps the other group's stored rows", () => {
	const a = createMergeRow({ A: "keep" });
	const b = createMergeRow({ B: "other" });
	const stored: BulkGenerateConfig = normalizeBulkGenerate({
		groups: [
			{ id: "g1", name: "One", templatesByRatio: {}, mergeData: { rows: [a] } },
			{ id: "g2", name: "Two", templatesByRatio: {}, mergeData: { rows: [b] } },
		],
		selectedGroupId: "g1",
	});
	const local = {
		...stored,
		reframe: { enabled: true, targetRatios: ["9:16"] } as never,
	};
	const payload = bulkGenerateToSave(local, stored);
	const after = mergeSettings(
		{ bulkGenerate: stored },
		{ bulkGenerate: payload },
	).bulkGenerate as BulkGenerateConfig;
	assert.equal(
		after.groups?.find((g) => g.id === "g1")?.mergeData?.rows[0]?.values.A,
		"keep",
	);
	assert.equal(
		after.groups?.find((g) => g.id === "g2")?.mergeData?.rows[0]?.values.B,
		"other",
	);
});

test("the stale-tab scenario end to end: an old tab cannot delete new rows", () => {
	// Device A loads a pipeline with one row.
	const jane = createMergeRow({ NAME: "Jane" });
	const loadedByA: BulkGenerateConfig = {
		templatesByRatio: { "9:16": "tpl_a" },
		mergeData: { rows: [jane] },
	};

	// Device B adds a row. This is now what the database holds.
	const storedNow = {
		bulkGenerate: {
			...loadedByA,
			mergeData: { rows: [jane, createMergeRow({ NAME: "Sam" })] },
		},
	};

	// Device A, still showing one row, changes something unrelated and autosaves.
	const aSaves = bulkGenerateToSave(
		{
			...loadedByA,
			reframe: { enabled: true, targetRatios: ["1:1"] } as never,
		},
		loadedByA,
	);
	const after = mergeSettings(storedNow, { bulkGenerate: aSaves });

	const bulk = after.bulkGenerate as BulkGenerateConfig;
	assert.equal(bulk.mergeData?.rows.length, 2, "Sam's row survived A's save");
	assert.deepEqual(
		bulk.reframe?.targetRatios,
		["1:1"],
		"A's own change landed",
	);
});

/* ── The source really does this ──────────────────────────────────── */

test("the PATCH route merges bulkGenerate a level deeper, and the open drawer re-reads the settings", () => {
	const route = read("app/api/pipeline-configs/route.ts");
	assert.match(
		route,
		/mergeBulkGeneratePatch/,
		"bulkGenerate must merge groups so an omitted table is not deleted",
	);
	// Without a re-read the other device never learns, and its next save ships
	// stale rows: the omission guard only narrows that window, it does not close it.
	const drawer = read("packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx");
	assert.match(drawer, /useVisiblePoll\(\s*\(\) => \{\s*if \(saveWaitingRef\.current \|\| hydratingRef\.current\) return;\s*void reloadGenerationSettings\(\);/);
});

test("the drawer omits unchanged rows and keeps unsaved ones through a re-hydrate", () => {
	const drawer = read("packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx");
	assert.match(drawer, /bulkGenerate:\s*bulkGenerateToSave\(\)/);
	// A refetch (including the echo of our own save) must not overwrite a cell
	// that is still being typed.
	assert.match(drawer, /applyGenerateSlices\(gs,\s*true\)/);
	assert.match(drawer, /unsavedHere && local/);
	assert.match(drawer, /mergeData:\s*local\.mergeData/);
});

/* ── Drawer: switching pipelines must not write the tab's old copy ── */

test("switching pipelines reads the stored settings, and filling the drawer is not saved", () => {
	const drawer = read("packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx");
	// A switch reads the server before showing or saving anything.
	assert.match(drawer, /void fetchStoredPipelineConfig\(target\)/);
	// One read of the caller's list: own and shared pipelines alike, no experience id.
	assert.match(drawer, /async function fetchStoredPipelineConfig\(\n\tpipelineId: string,\n\): Promise/);
	assert.match(drawer, /initializedPipelineIdRef\.current = null;\n\t\thydratingPipelineIdRef\.current = pipelineId;/);
	// Filling state from stored settings does not trigger the autosave.
	assert.match(drawer, /if \(hydratingRef\.current && !saveWaitingRef\.current\) return;/);
	// An edit left waiting on the previous pipeline goes to that pipeline.
	assert.match(drawer, /flushPendingSave\(pipelineId\);\n\t\tsetFileTranscripts/);
	assert.match(drawer, /pendingSaveRef\.current = \{ pipelineId, run \};/);
});

test("only an explicit Save files the open template under the selected pipeline", () => {
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	assert.match(host, /if \(opts\?\.attach !== false\) \{\n\t\t\t\tawait attachSavedTemplateToPipeline/);
	assert.match(host, /autoSaveManager\.setProjectSaver\(async \(\) => \(await handleSave\(\{ attach: false, rethrow: true \}\)\) \?\? false\);/);
	const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.match(toolbar, /await hostSave\(\{ attach: false \}\);/);
});

test("a live refresh keeps files added elsewhere and this tab's own picks and removals", async () => {
	const { mergeSelectedFiles } = await import("../lib/pipeline/selected-files");
	const f = (id: string, name = id) => ({ fileId: id, sourceId: "s", provider: "Campaign", name }) as never;
	const known = { a: f("a"), b: f("b") };
	const local = { a: f("a", "renamed here"), c: f("c") }; // edited a, removed b, added c
	const stored = { a: f("a"), b: f("b"), d: f("d") }; // the MCP added d
	const merged = mergeSelectedFiles(local, known, stored);
	assert.deepEqual(Object.keys(merged).sort(), ["a", "c", "d"]);
	assert.equal((merged.a as { name: string }).name, "renamed here");
});
