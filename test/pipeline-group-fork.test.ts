import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	keepStoredForkedSlots,
	mergeBulkGeneratePatch,
	ownerGroupIdForTemplate,
	shouldForkGroupSlot,
	templateIdSharedWithOtherGroup,
} from "../lib/bulk-generate/template-groups";
import { normalizeBulkGenerate } from "../lib/bulk-generate/types";

const shared = normalizeBulkGenerate({
	groups: [
		{
			id: "wrap",
			name: "ForgeGUI Short",
			templatesByRatio: { "9:16": "tpl_shared" },
		},
		{
			id: "idea_a_1_2",
			name: "Hook",
			templatesByRatio: { "9:16": "tpl_shared" },
		},
	],
	masterGroupId: "wrap",
});

test("owner / default wrap does not clone; a shared idea slot does", () => {
	assert.equal(ownerGroupIdForTemplate(shared, "tpl_shared"), "wrap");
	assert.equal(shouldForkGroupSlot(shared, "wrap", "9:16"), false);
	assert.equal(shouldForkGroupSlot(shared, "idea_a_1_2", "9:16"), true);
	assert.equal(
		templateIdSharedWithOtherGroup(shared, "idea_a_1_2", "tpl_shared"),
		true,
	);
	const unique = normalizeBulkGenerate({
		...shared,
		groups: shared.groups?.map((g) =>
			g.id === "idea_a_1_2"
				? { ...g, templatesByRatio: { "9:16": "tpl_fork" } }
				: g,
		),
	});
	assert.equal(shouldForkGroupSlot(unique, "idea_a_1_2", "9:16"), false);
});

test("unset default wrap still forks a non-owner shared slot", () => {
	const noMaster = normalizeBulkGenerate({
		groups: [
			{
				id: "first",
				name: "First",
				templatesByRatio: { "9:16": "tpl_shared" },
			},
			{
				id: "idea_b_1_2",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_shared" },
			},
		],
	});
	assert.equal(noMaster.masterGroupId, undefined);
	assert.equal(ownerGroupIdForTemplate(noMaster, "tpl_shared"), "first");
	assert.equal(shouldForkGroupSlot(noMaster, "first", "9:16"), false);
	assert.equal(shouldForkGroupSlot(noMaster, "idea_b_1_2", "9:16"), true);
});

test("stale PATCH keeps a forked slot id over an older shared id", () => {
	const stored = normalizeBulkGenerate({
		groups: [
			{
				id: "wrap",
				name: "Wrap",
				templatesByRatio: { "9:16": "tpl_shared" },
			},
			{
				id: "idea_a_1_2",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_fork" },
			},
		],
		masterGroupId: "wrap",
	});
	const kept = keepStoredForkedSlots(
		{ "9:16": "tpl_fork" },
		{ "9:16": "tpl_shared" },
		stored.groups ?? [],
		"idea_a_1_2",
	);
	assert.equal(kept["9:16"], "tpl_fork");
	const merged = mergeBulkGeneratePatch(stored, {
		groups: [
			{
				id: "wrap",
				name: "Wrap",
				templatesByRatio: { "9:16": "tpl_shared" },
			},
			{
				id: "idea_a_1_2",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_shared" },
			},
		],
	});
	const idea = merged.groups?.find((g) => g.id === "idea_a_1_2");
	assert.equal(idea?.templatesByRatio["9:16"], "tpl_fork");
});

test("stale drawer PATCH does not blank a composed idea wrap", () => {
	const stored = normalizeBulkGenerate({
		groups: [
			{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "tpl_shared" } },
			{
				id: "idea_a_1_2",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_composed" },
			},
		],
	});
	const merged = mergeBulkGeneratePatch(stored, {
		groups: [
			{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "tpl_shared" } },
			{
				id: "idea_a_1_2",
				name: "Hook",
				templatesByRatio: { "9:16": "" },
			},
		],
	});
	assert.equal(
		merged.groups?.find((g) => g.id === "idea_a_1_2")?.templatesByRatio["9:16"],
		"tpl_composed",
	);
});

test("explicit null unsets default wrap; omitted key keeps it", () => {
	const prev = normalizeBulkGenerate({
		groups: [
			{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } },
			{ id: "idea_a_1_2", name: "Hook", templatesByRatio: { "9:16": "t" } },
		],
		masterGroupId: "wrap",
	});
	const kept = mergeBulkGeneratePatch(prev, {
		groups: prev.groups ?? [],
	});
	assert.equal(kept.masterGroupId, "wrap");
	const cleared = mergeBulkGeneratePatch(prev, {
		groups: prev.groups ?? [],
		masterGroupId: null,
	});
	assert.equal(cleared.masterGroupId, undefined);
});

test("open editor and MCP go through pipeline-group-fork", () => {
	const section = readFileSync(
		new URL(
			"../packages/actioneditor-editor/editor/BulkGenerateSection.tsx",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(section, /requestGroupSlotFork/);
	assert.match(section, /toast\.success\(td\("wrapCopied"\)\)/);
	assert.match(
		readFileSync(new URL("../lib/i18n/messages/en/editorDialogs.json", import.meta.url), "utf8"),
		/"wrapCopied": "Copied this wrap so edits stay on this clip\."/,
	);
	const handlers = readFileSync(
		new URL(
			"../packages/actioneditor-editor/services/mcp-relay-handlers.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(handlers, /ensureGroupSlotForkFromArgs/);
	assert.match(handlers, /editorBegin[\s\S]*ensureGroupSlotForkFromArgs/);
	assert.match(
		handlers,
		/editorSaveTemplate[\s\S]*ensureGroupSlotForkFromArgs/,
	);
	const route = readFileSync(
		new URL("../app/api/pipeline-group-fork/route.ts", import.meta.url),
		"utf8",
	);
	assert.match(route, /forkGroupSlotInDb/);
	assert.match(route, /assertPipelineAccess/);
});
