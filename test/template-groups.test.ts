/**
 * Template groups: migrate-on-read, selected-group generate,
 * per-group merge persist.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assignedRatios,
	missingRatioTemplates,
	normalizeBulkGenerate,
	type BulkGenerateConfig,
	type TemplateGroup,
} from "../lib/bulk-generate/types";
import {
	addPipelineRatio,
	bulkGenerateToSave,
	deleteGroup,
	duplicateTemplateGroup,
	emptySlotsForPipelineRatios,
	groupHasMergeFields,
	boundKeysForGroup,
	findTemplateGroupForTemplate,
	mergeBulkGeneratePatch,
	pipelineRatioIds,
	ratioVariantsForGroup,
	ratioVariantsForTemplate,
	removePipelineRatio,
	templateIdsInGroup,
	upsertGroup,
} from "../lib/bulk-generate/template-groups";
import { createMergeRow, normalizeMergeData } from "../lib/bulk-generate/merge-data";
import { resolveRowTemplate } from "../lib/bulk-generate/row-templates";
import { applyForkFallbacks, existingRowForks, writeRowForks } from "../lib/bulk-generate/fork-row";
import { forkPipelineRowInDb } from "../lib/bulk-generate/fork-row-db";
import {
	lineageHistoryPrefix,
	lineageFromRow,
	undoMergeApply,
	redoMergeApply,
} from "../lib/bulk-generate/lineage";
import { MAX_PERSISTED_HISTORY_ENTRIES, serializeHistory } from "../packages/actioneditor-editor/stores/history-persistence";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";

test("normalizeBulkGenerate wraps root templatesByRatio + mergeData into one group", () => {
	const row = createMergeRow({ HEADLINE: "Hi" });
	const raw: BulkGenerateConfig = {
		templatesByRatio: { "9:16": "tpl_a" },
		mergeData: { rows: [row] },
	};
	const next = normalizeBulkGenerate(raw);
	assert.equal(next.groups?.length, 1);
	assert.equal(next.groups?.[0]?.templatesByRatio["9:16"], "tpl_a");
	assert.equal(next.groups?.[0]?.mergeData?.rows[0]?.values.HEADLINE, "Hi");
	assert.equal(next.selectedGroupId, next.groups?.[0]?.id);
	assert.equal(next.templatesByRatio?.["9:16"], "tpl_a");
});

test("missingRatioTemplates and assignedRatios use the selected group only", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "VSL",
				templatesByRatio: { "16:9": "long" },
			},
		],
		selectedGroupId: "g1",
		reframe: { enabled: true, targetRatios: ["9:16", "16:9"] } as never,
	});
	assert.deepEqual(assignedRatios(config), [{ ratioId: "16:9", templateId: "long" }]);
	assert.deepEqual(missingRatioTemplates(config), []);
});

test("an empty group reports none assigned", () => {
	const config = normalizeBulkGenerate({
		groups: [{ id: "g1", name: "Empty", templatesByRatio: {} }],
		selectedGroupId: "g1",
	});
	assert.deepEqual(missingRatioTemplates(config), ["none"]);
	assert.deepEqual(assignedRatios(config), []);
});

test("groupHasMergeFields is false until a group template has a bound key", () => {
	const group = {
		id: "g1",
		name: "Post",
		templatesByRatio: { "9:16": "tpl" },
	};
	assert.equal(groupHasMergeFields(group, {}), false);
	assert.equal(groupHasMergeFields(group, { tpl: ["HEADLINE"] }), true);
});

test("resolveRowTemplate prefers the row override", () => {
	assert.equal(
		resolveRowTemplate({ "9:16": "master" }, { templatesByRatio: { "9:16": "fork" } }, "9:16"),
		"fork",
	);
	assert.equal(resolveRowTemplate({ "9:16": "master" }, {}, "9:16"), "master");
});

test("normalizeMergeData keeps row templatesByRatio", () => {
	const data = normalizeMergeData({
		rows: [
			{
				id: "r1",
				values: { HEADLINE: "x" },
				templatesByRatio: { "9:16": "fork_a" },
			},
		],
	});
	assert.equal(data.rows[0]?.templatesByRatio?.["9:16"], "fork_a");
});

test("bulkGenerateToSave omits only the unchanged group's mergeData", () => {
	const a = createMergeRow({ A: "1" });
	const b = createMergeRow({ B: "2" });
	const fromDb = normalizeBulkGenerate({
		groups: [
			{ id: "g1", name: "One", templatesByRatio: {}, mergeData: { rows: [a] } },
			{ id: "g2", name: "Two", templatesByRatio: {}, mergeData: { rows: [b] } },
		],
		selectedGroupId: "g1",
	});
	const local = normalizeBulkGenerate({
		...fromDb,
		reframe: { enabled: true, targetRatios: ["9:16"] } as never,
	});
	const payload = bulkGenerateToSave(local, fromDb);
	const g1 = payload.groups?.find((g) => g.id === "g1");
	const g2 = payload.groups?.find((g) => g.id === "g2");
	assert.equal("mergeData" in (g1 ?? {}), false);
	assert.equal("mergeData" in (g2 ?? {}), false);
});

test("a tab that changed one group's rows still writes that mergeData", () => {
	const a = createMergeRow({ A: "1" });
	const fromDb = normalizeBulkGenerate({
		groups: [
			{ id: "g1", name: "One", templatesByRatio: {}, mergeData: { rows: [a] } },
		],
		selectedGroupId: "g1",
	});
	const extra = createMergeRow({ A: "2" });
	const local = upsertGroup(fromDb, {
		...fromDb.groups![0]!,
		mergeData: { rows: [a, extra] },
	});
	const payload = bulkGenerateToSave(local, fromDb);
	assert.equal(payload.groups?.[0]?.mergeData?.rows.length, 2);
});

test("mergeBulkGeneratePatch folds root templatesByRatio into one group", () => {
	const prev = normalizeBulkGenerate({
		groups: [
			{ id: "g1", name: "One", templatesByRatio: { "9:16": "a" } },
			{ id: "g2", name: "Two", templatesByRatio: { "16:9": "b" } },
		],
		selectedGroupId: "g1",
	});
	const next = mergeBulkGeneratePatch(prev, { templatesByRatio: { "9:16": "a2" } }, "g1");
	assert.equal(next.groups?.find((g) => g.id === "g1")?.templatesByRatio["9:16"], "a2");
	assert.equal(next.groups?.find((g) => g.id === "g2")?.templatesByRatio["16:9"], "b");
});

test("deleteGroup refuses the last group and does not drop other groups' maps", () => {
	const one = normalizeBulkGenerate({
		groups: [{ id: "g1", name: "Only", templatesByRatio: { "9:16": "a" } }],
	});
	assert.equal(deleteGroup(one, "g1").groups?.length, 1);
	const two = normalizeBulkGenerate({
		groups: [
			{ id: "g1", name: "One", templatesByRatio: { "9:16": "a" } },
			{ id: "g2", name: "Two", templatesByRatio: { "16:9": "b" } },
		],
		selectedGroupId: "g1",
	});
	const after = deleteGroup(two, "g1");
	assert.equal(after.groups?.length, 1);
	assert.equal(after.groups?.[0]?.id, "g2");
	assert.equal(after.groups?.[0]?.templatesByRatio["16:9"], "b");
});

test("pipelineRatioIds unions group slots; add/remove apply to every group", () => {
	const start = normalizeBulkGenerate({
		groups: [
			{ id: "g1", name: "One", templatesByRatio: { "9:16": "a" } },
			{ id: "g2", name: "Two", templatesByRatio: { "16:9": "b" } },
		],
		selectedGroupId: "g1",
	});
	assert.deepEqual(pipelineRatioIds(start), ["9:16", "16:9"]);
	const added = addPipelineRatio(start, "1:1");
	assert.equal(added.groups?.find((g) => g.id === "g1")?.templatesByRatio["1:1"], "");
	assert.equal(added.groups?.find((g) => g.id === "g2")?.templatesByRatio["1:1"], "");
	assert.equal(added.groups?.find((g) => g.id === "g1")?.templatesByRatio["9:16"], "a");
	const again = addPipelineRatio(added, "1:1");
	assert.equal(again.groups?.find((g) => g.id === "g1")?.templatesByRatio["1:1"], "");
	const removed = removePipelineRatio(added, "16:9");
	assert.equal(
		Object.prototype.hasOwnProperty.call(
			removed.groups?.find((g) => g.id === "g2")?.templatesByRatio ?? {},
			"16:9",
		),
		false,
	);
	assert.equal(removed.groups?.find((g) => g.id === "g1")?.templatesByRatio["9:16"], "a");
	assert.deepEqual(pipelineRatioIds(removed), ["9:16", "1:1"]);
	assert.deepEqual(emptySlotsForPipelineRatios(removed), { "9:16": "", "1:1": "" });
});

test("duplicateTemplateGroup clones slots and merge rows onto a new group", () => {
	const start = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_a", "16:9": "tpl_b", "1:1": "" },
				mergeData: {
					rows: [
						{
							id: "row1",
							values: { HEADLINE: "Hi" },
							templatesByRatio: { "9:16": "tpl_fork" },
						},
					],
				},
			},
		],
		selectedGroupId: "g1",
	});
	assert.deepEqual(templateIdsInGroup(start.groups![0]!).sort(), [
		"tpl_a",
		"tpl_b",
		"tpl_fork",
	]);
	const next = duplicateTemplateGroup(start, "g1", {
		newGroupId: "g1_copy",
		name: "Hook copy",
		clonedTemplateIds: {
			tpl_a: "tpl_a2",
			tpl_b: "tpl_b2",
			tpl_fork: "tpl_fork2",
		},
	});
	assert.equal(next.groups?.length, 2);
	assert.equal(next.selectedGroupId, "g1_copy");
	const copy = next.groups?.find((g) => g.id === "g1_copy");
	const original = next.groups?.find((g) => g.id === "g1");
	assert.equal(copy?.name, "Hook copy");
	assert.deepEqual(copy?.templatesByRatio, {
		"9:16": "tpl_a2",
		"16:9": "tpl_b2",
		"1:1": "",
	});
	assert.deepEqual(original?.templatesByRatio, {
		"9:16": "tpl_a",
		"16:9": "tpl_b",
		"1:1": "",
	});
	assert.equal(copy?.mergeData?.rows.length, 1);
	assert.notEqual(copy?.mergeData?.rows[0]?.id, "row1");
	assert.equal(copy?.mergeData?.rows[0]?.values.HEADLINE, "Hi");
	assert.equal(copy?.mergeData?.rows[0]?.templatesByRatio?.["9:16"], "tpl_fork2");
});

test("normalize and duplicate keep a group's webhook, not its ingest token", () => {
	const start = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_a" },
				apiExport: {
					enabled: true,
					endpointUrl: "https://hook.example.com/x",
					fields: ["FIRST_NAME", "VIDEO_URL"],
					useServerProxy: true,
				},
				ingestToken: "secret_token_value",
			},
		],
		selectedGroupId: "g1",
	});
	assert.equal(start.groups?.[0]?.apiExport?.endpointUrl, "https://hook.example.com/x");
	assert.equal(start.groups?.[0]?.ingestToken, "secret_token_value");
	const next = duplicateTemplateGroup(start, "g1", {
		newGroupId: "g1_copy",
		name: "Hook copy",
		clonedTemplateIds: { tpl_a: "tpl_a2" },
	});
	const copy = next.groups?.find((g) => g.id === "g1_copy");
	assert.equal(copy?.apiExport?.endpointUrl, "https://hook.example.com/x");
	assert.equal(copy?.ingestToken, undefined);
	assert.equal(next.groups?.find((g) => g.id === "g1")?.ingestToken, "secret_token_value");
});

test("boundKeysForGroup unions template keys then default columns", () => {
	const group = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "Hook",
				templatesByRatio: { "9:16": "a", "16:9": "b" },
				defaultMergeFields: ["EMAIL", "FIRST_NAME"],
			},
		],
	}).groups![0]!;
	assert.deepEqual(boundKeysForGroup(group, { a: ["HEADLINE"], b: ["HEADLINE", "CTA"] }), [
		"HEADLINE",
		"CTA",
		"EMAIL",
		"FIRST_NAME",
	]);
	assert.equal(groupHasMergeFields(group, { a: ["HEADLINE"] }), true);
	assert.equal(groupHasMergeFields(group, { a: [], b: [] }), false);
});

test("ratioVariantsForTemplate lists every assigned size in the same group", () => {
	const pipelines = [
		{
			id: "pipe",
			generation_settings: {
				bulkGenerate: {
					groups: [
						{
							id: "g1",
							name: "Hook",
							templatesByRatio: {
								"9:16": "tpl_v",
								"16:9": "tpl_h",
								"1:1": "",
							},
							mergeData: {
								rows: [
									{
										id: "row1",
										values: {},
										templatesByRatio: { "9:16": "tpl_v_fork" },
									},
								],
							},
						},
					],
					selectedGroupId: "g1",
				},
			},
		},
	];
	assert.deepEqual(ratioVariantsForTemplate(pipelines, { templateId: "tpl_v" }), [
		{ ratio: "9:16", templateId: "tpl_v" },
		{ ratio: "16:9", templateId: "tpl_h" },
	]);
	assert.deepEqual(
		ratioVariantsForTemplate(pipelines, { templateId: "tpl_v_fork" }),
		[
			{ ratio: "9:16", templateId: "tpl_v_fork" },
			{ ratio: "16:9", templateId: "tpl_h" },
		],
	);
	assert.equal(
		findTemplateGroupForTemplate(pipelines, {
			templateId: "missing",
			templateGroupId: "g1",
			pipelineId: "pipe",
		})?.id,
		"g1",
	);
	assert.deepEqual(
		ratioVariantsForGroup(
			findTemplateGroupForTemplate(pipelines, {
				templateId: "missing",
				templateGroupId: "g1",
			})!,
		),
		[
			{ ratio: "9:16", templateId: "tpl_v" },
			{ ratio: "16:9", templateId: "tpl_h" },
		],
	);
	assert.deepEqual(ratioVariantsForTemplate(pipelines, { templateId: "nope" }), []);
});

test("editor save nextStep asks which pipeline when the template was not auto-attached", async () => {
	const { nextStepAfterEditorSave } = await import("../lib/mcp/workflow");
	const step = nextStepAfterEditorSave("tpl_new", "Portrait", undefined, {
		ratioId: "9:16",
	});
	assert.equal(step.tool, "pipeline_list");
	assert.match(step.label, /not on a pipeline/i);
	assert.match(step.askUser ?? "", /pipeline_list/);
	const alt = step.alternatives?.find(
		(a) => a.tool === "pipeline_set_generate_section",
	);
	assert.ok(alt, "still offers pipeline_set_generate_section once they name one");
	const bulk = (alt?.args as { bulkGenerate?: Record<string, unknown> })
		?.bulkGenerate;
	assert.deepEqual(bulk?.templatesByRatio, { "9:16": "tpl_new" });
	assert.equal(bulk?.reframe, undefined);
	assert.equal(JSON.stringify(alt?.args).includes("targetRatios"), false);
	const wide = nextStepAfterEditorSave("tpl_wide", "Wide", undefined, { ratioId: "16:9" });
	const wideAlt = wide.alternatives?.find(
		(a) => a.tool === "pipeline_set_generate_section",
	);
	assert.deepEqual(
		(wideAlt?.args as { bulkGenerate?: { templatesByRatio?: Record<string, string> } })
			?.bulkGenerate?.templatesByRatio,
		{ "16:9": "tpl_wide" },
	);
});

test("editor save nextStep skips assign when the template was auto-attached", async () => {
	const { nextStepAfterEditorSave } = await import("../lib/mcp/workflow");
	const step = nextStepAfterEditorSave("tpl_new", "Portrait", undefined, {
		ratioId: "9:16",
		assignedPipelineId: "pipe_1",
	});
	// Saved and filed is the end of what was asked: generating is offered in
	// alternatives, never named as the step to follow.
	assert.equal(step.tool, undefined);
	const generate = step.alternatives?.find((a) => a.tool === "generate_run");
	assert.deepEqual(generate?.args, { pipelineId: "pipe_1", mode: "all" });
	assert.match(step.remaining ?? "", /not pipeline_set_generate_section/);
	assert.ok(!/social/i.test(step.askUser ?? ""), "a save does not ask where to post");
});

test("assignSavedTemplate makes a new group and leaves Default empty", async () => {
	const { assignSavedTemplate, findGroupContainingTemplate } = await import(
		"../lib/bulk-generate/assign-saved-template"
	);
	const { normalizeBulkGenerate, DEFAULT_GROUP_ID } = await import(
		"../lib/bulk-generate/types"
	);
	const start = normalizeBulkGenerate(undefined);
	const first = assignSavedTemplate(start, {
		templateId: "tpl_new",
		name: "Portrait hook",
		ratioId: "9:16",
	});
	assert.equal(first.action, "new-group");
	assert.equal(first.group.name, "Portrait hook");
	assert.deepEqual(first.group.templatesByRatio, { "9:16": "tpl_new" });
	assert.equal(first.bulk.selectedGroupId, first.groupId);
	const def = first.bulk.groups?.find((g) => g.id === DEFAULT_GROUP_ID);
	assert.ok(def);
	assert.equal(Object.values(def.templatesByRatio).filter(Boolean).length, 0);

	const again = assignSavedTemplate(first.bulk, {
		templateId: "tpl_new",
		name: "Portrait hook",
		ratioId: "9:16",
	});
	assert.equal(again.action, "unchanged");
	assert.equal(again.groupId, first.groupId);
	assert.equal(again.bulk.groups?.length, first.bulk.groups?.length);
	assert.equal(findGroupContainingTemplate(again.bulk, "tpl_new")?.id, first.groupId);

	const other = assignSavedTemplate(first.bulk, {
		templateId: "tpl_wide",
		name: "Portrait hook",
		ratioId: "16:9",
	});
	assert.equal(other.action, "new-group");
	assert.equal(other.group.name, "Portrait hook 2");
	assert.equal(other.bulk.groups?.length, (first.bulk.groups?.length ?? 0) + 1);
});

test("an edit put away by itself joins its pipeline without becoming what a generate renders", async () => {
	const { assignSavedTemplate } = await import("../lib/bulk-generate/assign-saved-template");
	const chosen = assignSavedTemplate(undefined, { templateId: "tpl_chosen", name: "Launch", ratioId: "9:16" });
	const draft = { templateId: "tpl_draft", name: "My edit", ratioId: "9:16", keepSelection: true };

	const joined = assignSavedTemplate(chosen.bulk, draft);
	assert.deepEqual([joined.action, joined.group.name, joined.selected], ["new-group", "My edit", false]);
	assert.ok(joined.bulk.groups?.some((g) => g.id === joined.groupId), "it is on the pipeline");
	assert.equal(joined.bulk.selectedGroupId, chosen.groupId, "the chosen template stays");
	// Put away again: already there, and still not the chosen one.
	const again = assignSavedTemplate(joined.bulk, draft);
	assert.deepEqual([again.action, again.selected, again.bulk.selectedGroupId], ["unchanged", false, chosen.groupId]);
	// Saved on purpose, it is chosen as before.
	assert.equal(assignSavedTemplate(joined.bulk, { ...draft, keepSelection: false }).bulk.selectedGroupId, joined.groupId);
	// A pipeline that has nothing to render yet takes the draft, so it is not left empty.
	const first = assignSavedTemplate(undefined, draft);
	assert.deepEqual([first.selected, first.bulk.selectedGroupId], [true, first.groupId]);
});

test("slotTemplateName and picker meta distinguish groups that share a stored name", async () => {
	const {
		slotTemplateName,
		templatePickerMeta,
		templateSlotUses,
	} = await import("../lib/bulk-generate/assign-saved-template");
	assert.equal(slotTemplateName("Hook", "9:16"), "Hook — 9:16");
	assert.equal(slotTemplateName("  ", "16:9"), "Untitled — 16:9");

	// Annotated, or the one group that carries both ratios widens the others to
	// `"16:9"?: undefined` and the array stops matching Record<string, string>.
	const groups: Pick<TemplateGroup, "name" | "kind" | "templatesByRatio">[] = [
		{ name: "Hook", kind: "video", templatesByRatio: { "9:16": "tpl_a" } },
		{ name: "Lesson 2", kind: "video", templatesByRatio: { "9:16": "tpl_b" } },
		{
			name: "Shared",
			kind: "video",
			templatesByRatio: { "9:16": "tpl_c", "16:9": "tpl_c" },
		},
	];
	assert.deepEqual(templatePickerMeta("New Pipeline — 9:16", templateSlotUses(groups, "tpl_a")), {
		title: "Hook — 9:16",
		hint: "New Pipeline — 9:16",
	});
	assert.deepEqual(templatePickerMeta("New Pipeline — 9:16", templateSlotUses(groups, "tpl_b")), {
		title: "Lesson 2 — 9:16",
		hint: "New Pipeline — 9:16",
	});
	assert.deepEqual(templatePickerMeta("Wide", templateSlotUses(groups, "tpl_c")), {
		title: "Wide",
		hint: "Shared — 9:16 · Shared — 16:9",
	});
	assert.deepEqual(templatePickerMeta("Unassigned", templateSlotUses(groups, "tpl_none")), {
		title: "Unassigned",
	});

	const bulk = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/editor/BulkGenerateSection.tsx"),
		"utf8",
	);
	assert.match(bulk, /slotTemplateName\(/);
	assert.match(bulk, /templateMetaById=\{templateMetaById\}/);
	assert.doesNotMatch(bulk, /pipelineName \|\| "Generate"/);
});

test("ratioIdFromShotstackEdit reads output.size", async () => {
	const { ratioIdFromShotstackEdit } = await import(
		"../lib/bulk-generate/assign-saved-template"
	);
	assert.equal(
		ratioIdFromShotstackEdit({ output: { size: { width: 1920, height: 1080 } } }),
		"16:9",
	);
	assert.equal(ratioIdFromShotstackEdit({}), "9:16");
});

test("pickForkId prefers the canvas ratio", async () => {
	const { pickForkId } = await import("../lib/bulk-generate/row-templates");
	assert.equal(
		pickForkId({ "9:16": "a", "16:9": "b" }, 1080, 1920),
		"a",
	);
	assert.equal(pickForkId({ "16:9": "b" }, 1920, 1080), "b");
});

test("review publish nextStep is not queue_auto_schedule", async () => {
	const { nextStepAfterGenerateBatch } = await import("../lib/mcp/workflow");
	const afterReview = nextStepAfterGenerateBatch(
		[{ queueItemId: "q1" }],
		"review",
	);
	assert.ok(afterReview);
	assert.notEqual(afterReview.tool, "queue_auto_schedule");
	assert.match(afterReview.remaining ?? "", /not queue_auto_schedule/);
	const afterPost = nextStepAfterGenerateBatch(
		[{ queueItemId: "q1" }],
		"next_slot",
	);
	assert.ok(afterPost);
	assert.match(afterPost.remaining ?? "", /queue_auto_schedule/);
	assert.doesNotMatch(afterPost.remaining ?? "", /not queue_auto_schedule/);
});

test("fork helper is idempotent when every ratio already has a fork", () => {
	const row = createMergeRow({ HEADLINE: "Hi" });
	row.templatesByRatio = { "9:16": "fork_a" };
	assert.deepEqual(existingRowForks(row, { "9:16": "master" }), { "9:16": "fork_a" });
	assert.equal(existingRowForks(createMergeRow(), { "9:16": "master" }), null);
	const next = writeRowForks(
		normalizeBulkGenerate({
			groups: [{ id: "g1", name: "G", templatesByRatio: { "9:16": "m" }, mergeData: { rows: [row] } }],
			selectedGroupId: "g1",
		}),
		"g1",
		row.id,
		undefined,
	);
	assert.equal(
		next.groups?.[0]?.mergeData?.rows.find((r) => r.id === row.id)?.templatesByRatio,
		undefined,
	);
});

test("a row that has its own template for the shape asked gets no other, one that was deleted is made again, and it is told whether anybody has saved one", async () => {
	const row = createMergeRow({ TITLE: "From the row" });
	const own = { id: "own-tall", user_id: "user-1", name: "Spring — row", kind: "fork", edit: {}, created_at: "2026-11-02T10:00:00.000Z", updated_at: "2026-12-01T10:00:00.000Z" };
	const master = (id: string) => ({ id, user_id: "user-1", name: "Spring", kind: "master", edit: { merge: [{ find: "TITLE", replace: "Hello" }] }, updated_at: "2026-11-01T10:00:00.000Z" });
	const rowWith = (templatesByRatio: Record<string, string>) => ({
		groups: [{ id: "g1", name: "Spring", templatesByRatio: { "9:16": "tall", "1:1": "square" }, mergeData: { rows: [{ ...row, templatesByRatio }] } }],
		selectedGroupId: "g1",
	});
	const db = fakeTables({
		pipeline_configs: [{ id: "pipe-1", generation_settings: { bulkGenerate: rowWith({ "9:16": "own-tall", "1:1": "deleted" }) } }],
		shotstack_templates: [master("tall"), master("square"), own],
		user_avatars: [],
		// The database's own clock is another than the server's.
	}, {}, { shotstack_templates: { created_at: "2027-01-01T00:00:00.000Z" } });
	const env = { PUBLIC_SUPABASE_URL: process.env.PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
	const realFetch = globalThis.fetch;
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service-role" });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => fakeRest(db, new Request(input, init))) as typeof fetch;
	try {
		const fork = (ratioId?: string) => forkPipelineRowInDb({ supabase: db.client, userId: "user-1", pipelineId: "pipe-1", groupId: "g1", rowId: row.id, ratioId });
		const before = { id: "own-tall", name: "Spring — row", updatedAt: own.updated_at, untouched: false };
		// The person is asked about that one first, and may say no. For a shape the group does not have, any does.
		const asBefore = structuredClone(db.tables);
		for (const shape of ["9:16", "4:5"]) {
			const { templatesByRatio, templates } = await fork(shape);
			assert.deepEqual([templatesByRatio, templates], [{ "9:16": "own-tall" }, [before]]);
		}
		assert.deepEqual(db.tables, asBefore);
		const first = await fork("1:1");
		const { "1:1": made } = first.templatesByRatio;
		assert.deepEqual(first.templatesByRatio, { "9:16": "own-tall", "1:1": made });
		const saved = db.tables.shotstack_templates.find(({ id }) => id === made);
		assert.deepEqual([saved?.kind, saved?.merge_row_id, saved?.parent_template_id], ["fork", row.id, "square"]);
		assert.deepEqual(first.templates, [before, { id: made, name: "Spring — row", updatedAt: saved?.updated_at, untouched: true }]);
		// Asked again: both are the row's by now, and nothing is made.
		const again = await fork();
		assert.deepEqual([again.templatesByRatio, again.templates], [first.templatesByRatio, first.templates]);
		Object.assign(saved ?? {}, { updated_at: "2027-01-02T10:00:00.000Z" });
		assert.deepEqual((await fork("1:1")).templates.map(({ id, untouched }) => [id, untouched]), [["own-tall", false], [made, false]]);
		assert.equal(db.tables.shotstack_templates.length, 4);
	} finally {
		globalThis.fetch = realFetch;
		for (const [name, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("fork fallbacks keep {{KEY}} bindings", () => {
	const edit = {
		merge: [{ find: "HEADLINE", replace: "Big news" }],
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "html", html: "{{HEADLINE}}" }, start: 0, length: 5 },
					],
				},
			],
		},
	};
	const next = applyForkFallbacks(edit, { HEADLINE: "Ship faster" });
	const merge = next.merge as Array<{ find: string; replace: string }>;
	assert.equal(merge.find((m) => m.find === "HEADLINE")?.replace, "Ship faster");
	assert.match(JSON.stringify(next.timeline), /\{\{HEADLINE\}\}/);
});

test("undo merge-apply stays on the fork and updates lineage.applied", () => {
	const lineage = lineageFromRow({
		parentTemplateId: "m1",
		parentName: "Master 9:16",
		values: { HEADLINE: "Ship faster", CTA: "Go" },
		fallbacks: { HEADLINE: "Big news", CTA: "Learn more" },
	});
	const undone = undoMergeApply(lineage, "HEADLINE");
	assert.equal(undone.cell?.from, "Big news");
	assert.equal(undone.cell?.value, "Ship faster");
	assert.deepEqual(
		(undone.lineage.applied ?? []).map((c) => c.key),
		["CTA"],
	);
	assert.equal(undone.lineage.parentTemplateId, "m1");
	const redone = redoMergeApply(undone.lineage, undone.cell!);
	assert.deepEqual(
		(redone.applied ?? []).map((c) => c.key),
		["CTA", "HEADLINE"],
	);
});

test("serializeHistory truncates the tail and never sees lineage", () => {
	const persist = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/stores/history-persistence.ts"),
		"utf8",
	);
	assert.equal(persist.includes("lineageHistoryPrefix"), false);
	assert.match(persist, /MAX_PERSISTED_HISTORY_ENTRIES/);
	const many = Array.from({ length: MAX_PERSISTED_HISTORY_ENTRIES + 10 }, (_, i) => ({
		type: "text",
		action: "update",
		timestamp: i,
		clipId: `c${i}`,
		clipData: { text: "x" },
		previousClipData: { text: "y" },
	}));
	const json = serializeHistory(many as never);
	const parsed = JSON.parse(json) as unknown[];
	assert.ok(parsed.length <= MAX_PERSISTED_HISTORY_ENTRIES);
});

test("lineage prefix is never stored in EDIT_HISTORY", () => {
	const persist = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/stores/history-persistence.ts"),
		"utf8",
	);
	assert.equal(persist.includes("lineageHistoryPrefix"), false);
	const prefix = lineageHistoryPrefix(
		lineageFromRow({
			parentTemplateId: "m1",
			parentName: "Master 9:16",
			values: { HEADLINE: "Ship faster" },
		}),
	);
	assert.equal(prefix[0]?.kind, "fork-origin");
	assert.equal(prefix[1]?.kind, "merge-apply");
	assert.equal(prefix.every((r) => r.source === "lineage"), true);
});

test("template_list defaults to authoring", () => {
	const src = readFileSync(join(process.cwd(), "lib/mcp/tools/templates.ts"), "utf8");
	assert.match(src, /kindArg/);
	assert.match(src, /authoring/);
	assert.match(src, /parentTemplateId/);
});

test("addIdeaTemplateGroups makes one group per idea and inherits wrap templates", async () => {
	const { addIdeaTemplateGroups, ideaTemplateGroupId, isIdeaTemplateGroupId } =
		await import("../lib/bulk-generate/idea-template-groups");
	const start: BulkGenerateConfig = {
		groups: [
			{
				id: "default",
				name: "Default",
				templatesByRatio: {},
			},
			{
				id: "wrap",
				name: "Clip wrap",
				templatesByRatio: { "9:16": "tpl_wrap" },
			},
		],
		selectedGroupId: "default",
		masterGroupId: "wrap",
	};
	const next = addIdeaTemplateGroups(start, [
		{
			fileId: "file_a",
			provider: "HighLevel",
			sourceName: "Longform.mp4",
			startSec: 12,
			endSec: 40,
			title: "The hook",
			text: "I typed press Q",
		},
		{
			fileId: "file_a",
			provider: "HighLevel",
			sourceName: "Longform.mp4",
			startSec: 90,
			endSec: 120,
			title: "The payoff",
		},
	]);
	const ideaGroups = (next.groups ?? []).filter((g) => isIdeaTemplateGroupId(g.id));
	assert.equal(ideaGroups.length, 2);
	assert.equal(ideaGroups[0]?.name, "The hook");
	assert.equal(ideaGroups[0]?.templatesByRatio["9:16"], "tpl_wrap");
	assert.equal(ideaGroups[0]?.mergeData?.rows?.length, 1);
	assert.equal(ideaGroups[1]?.name, "The payoff");
	assert.equal(
		ideaGroups[0]?.id,
		ideaTemplateGroupId("file_a", 12, 40),
	);
	const again = addIdeaTemplateGroups(next, [
		{
			fileId: "file_a",
			provider: "HighLevel",
			startSec: 12,
			endSec: 40,
			title: "The hook (renamed by model)",
		},
	]);
	const hook = (again.groups ?? []).find(
		(g) => g.id === ideaTemplateGroupId("file_a", 12, 40),
	);
	assert.equal(hook?.name, "The hook");
	assert.equal(hook?.templatesByRatio["9:16"], "tpl_wrap");
	assert.equal((again.groups ?? []).filter((g) => isIdeaTemplateGroupId(g.id)).length, 2);
	assert.equal((again.groups ?? []).some((g) => g.id === "default"), true);
	assert.equal((again.groups ?? []).some((g) => g.id === "wrap"), true);
});

test("normalize and duplicate preserve componentScenes and ratioSync", () => {
	const scenes = [{ kind: "title", values: { TITLE: "Hi" } }];
	const start = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_a", "16:9": "tpl_b" },
				componentScenes: scenes,
				ratioSync: { "9:16": { autoUpdate: true }, "16:9": { autoUpdate: false } },
			},
		],
		selectedGroupId: "g1",
	});
	assert.equal(start.groups?.[0]?.componentScenes?.[0]?.kind, "title");
	assert.equal(start.groups?.[0]?.ratioSync?.["9:16"]?.autoUpdate, true);
	assert.equal(start.groups?.[0]?.ratioSync?.["16:9"]?.autoUpdate, false);
	const next = duplicateTemplateGroup(start, "g1", {
		newGroupId: "g1_copy",
		name: "Hook copy",
		clonedTemplateIds: { tpl_a: "tpl_a2", tpl_b: "tpl_b2" },
	});
	const copy = next.groups?.find((g) => g.id === "g1_copy");
	assert.equal(copy?.componentScenes?.[0]?.values.TITLE, "Hi");
	assert.equal(copy?.ratioSync?.["9:16"]?.autoUpdate, true);
	assert.equal(copy?.ratioSync?.["16:9"]?.autoUpdate, false);
});

test("missing ratioSync is grandfathered off", async () => {
	const { ratioAutoUpdate } = await import("../lib/bulk-generate/types");
	const group = normalizeBulkGenerate({
		groups: [{ id: "g1", name: "Old", templatesByRatio: { "9:16": "a", "16:9": "b" } }],
	}).groups![0]!;
	assert.equal(ratioAutoUpdate(group, "9:16"), false);
	assert.equal(ratioAutoUpdate(group, "16:9"), false);
	assert.equal(ratioAutoUpdate({ ...group, ratioSync: { "16:9": { autoUpdate: true } } }, "16:9"), true);
});

test("assignSavedTemplate seeds empty pipeline sizes and turns auto-update on for the source", async () => {
	const { assignSavedTemplate } = await import("../lib/bulk-generate/assign-saved-template");
	const { ratioAutoUpdate } = await import("../lib/bulk-generate/types");
	const start = normalizeBulkGenerate({
		groups: [
			{ id: "default", name: "Default", templatesByRatio: { "9:16": "", "16:9": "" } },
		],
	});
	const first = assignSavedTemplate(start, {
		templateId: "tpl_new",
		name: "Portrait hook",
		ratioId: "9:16",
	});
	assert.equal(first.group.templatesByRatio["9:16"], "tpl_new");
	assert.equal(first.group.templatesByRatio["16:9"], "");
	assert.equal(ratioAutoUpdate(first.group, "9:16"), true);
	assert.equal(ratioAutoUpdate(first.group, "16:9"), false);
});

test("pipeline_set_generate_section subset write does not invent siblings", () => {
	const prev = normalizeBulkGenerate({
		groups: [
			{ id: "g1", name: "One", templatesByRatio: { "9:16": "a", "16:9": "" } },
		],
		selectedGroupId: "g1",
	});
	const next = mergeBulkGeneratePatch(prev, { templatesByRatio: { "9:16": "a2" } }, "g1");
	const group = next.groups?.find((g) => g.id === "g1");
	assert.equal(group?.templatesByRatio["9:16"], "a2");
	assert.equal(group?.templatesByRatio["16:9"], "");
	assert.equal(Object.keys(group?.templatesByRatio ?? {}).includes("1:1"), false);
});

test("Generate UI exposes Make and Auto-update from group", () => {
	const src = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/editor/generate/RatioTemplates.tsx"),
		"utf8",
	);
	assert.match(src, /t\("autoUpdate"\)/);
	assert.match(src, /t\("make", \{ ratio: ratioId \}\)/);
	assert.match(src, /onAdaptToRatio/);
	assert.match(src, /t\("forkRatio", \{ ratio: ratioId \}\)/);
	const en = readFileSync(join(process.cwd(), "lib/i18n/messages/en/pipelineGenerate.json"), "utf8");
	assert.match(en, /"autoUpdate": "Auto-update from group"/);
	assert.match(en, /"make": "Make \{ratio\}"/);
	assert.match(en, /"forkRatio": "Fork \{ratio\}"/);
});

test("editor save nextStep mentions adapted siblings", async () => {
	const { nextStepAfterEditorSave } = await import("../lib/mcp/workflow");
	const step = nextStepAfterEditorSave("tpl_new", "Portrait", undefined, {
		ratioId: "9:16",
		assignedPipelineId: "pipe_1",
		adapted: [{ ratio: "16:9", templateId: "tpl_wide" }],
	});
	assert.match(step.remaining ?? "", /16:9 \(tpl_wide\)/);
	assert.match(step.remaining ?? "", /every assigned size/);
});
