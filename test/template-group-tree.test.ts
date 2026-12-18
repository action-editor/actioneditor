/**
 * Folder / video tree: normalize, move, delete-promote, mixed placement.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	emptyTemplateGroup,
	normalizeBulkGenerate,
	type BulkGenerateConfig,
} from "../lib/bulk-generate/types";
import {
	createFolder,
	createFolderResult,
	deleteGroup,
	flattenVideosInTreeOrder,
	isFolder,
	mergeBulkGeneratePatch,
	moveGroup,
	moveGroupResult,
	placeGroupError,
	upsertGroup,
	visibleTreeNodes,
} from "../lib/bulk-generate/template-groups";
import { assignSavedTemplate } from "../lib/bulk-generate/assign-saved-template";
import { addIdeaTemplateGroups } from "../lib/bulk-generate/idea-template-groups";
import {
	assignedSlotsForNode,
	folderGenerateError,
	groupCheckState,
	seedFocusedGroup,
	toggleGroup,
} from "../lib/bulk-generate/generate-selection";

function video(
	id: string,
	name: string,
	opts: { parentId?: string; sortOrder?: number; templates?: Record<string, string> } = {},
): BulkGenerateConfig["groups"] extends (infer G)[] | undefined ? G : never {
	return {
		id,
		name,
		kind: "video",
		parentId: opts.parentId,
		sortOrder: opts.sortOrder,
		templatesByRatio: opts.templates ?? { "9:16": `tpl_${id}` },
	};
}

function folder(
	id: string,
	name: string,
	opts: { parentId?: string; sortOrder?: number } = {},
) {
	return {
		id,
		name,
		kind: "folder" as const,
		parentId: opts.parentId,
		sortOrder: opts.sortOrder,
		templatesByRatio: {},
	};
}

function mixed(): BulkGenerateConfig {
	return normalizeBulkGenerate({
		groups: [
			video("welcome", "Welcome", { sortOrder: 0 }),
			folder("week1", "Week 1", { sortOrder: 1 }),
			video("l1", "Lesson 1", { parentId: "week1", sortOrder: 0 }),
			video("l2", "Lesson 2", { parentId: "week1", sortOrder: 1 }),
			video("promo", "Promo", { sortOrder: 2 }),
		],
		selectedGroupId: "welcome",
	});
}

test("legacy groups stay video at root; no folder invented", () => {
	const next = normalizeBulkGenerate({
		groups: [{ id: "g1", name: "One", templatesByRatio: { "9:16": "a" } }],
		selectedGroupId: "g1",
	});
	assert.equal(next.groups?.[0]?.kind, "video");
	assert.equal(next.groups?.[0]?.parentId, undefined);
	assert.deepEqual(
		flattenVideosInTreeOrder(next.groups ?? []).map((g) => g.id),
		["g1"],
	);
});

test("zero-folder flatten matches today's sortOrder then name", () => {
	const next = normalizeBulkGenerate({
		groups: [
			{ id: "b", name: "Beta", sortOrder: 1, templatesByRatio: { "9:16": "b" } },
			{ id: "a", name: "Alpha", sortOrder: 0, templatesByRatio: { "9:16": "a" } },
		],
	});
	assert.deepEqual(
		flattenVideosInTreeOrder(next.groups ?? []).map((g) => g.id),
		["a", "b"],
	);
});

test("mixed tree flattens Welcome, Week1 lessons, then promo", () => {
	const ids = flattenVideosInTreeOrder(mixed().groups ?? []).map((g) => g.id);
	assert.deepEqual(ids, ["welcome", "l1", "l2", "promo"]);
});

test("folder generate order excludes root videos", () => {
	const ids = flattenVideosInTreeOrder(mixed().groups ?? [], "week1").map((g) => g.id);
	assert.deepEqual(ids, ["l1", "l2"]);
});

test("kind and parentId survive normalize reconstruct", () => {
	const next = normalizeBulkGenerate(mixed());
	const week = next.groups?.find((g) => g.id === "week1");
	const lesson = next.groups?.find((g) => g.id === "l1");
	assert.equal(week?.kind, "folder");
	assert.equal(lesson?.kind, "video");
	assert.equal(lesson?.parentId, "week1");
	assert.ok(isFolder(week));
});

test("invalid parentId (video or missing) is dropped", () => {
	const next = normalizeBulkGenerate({
		groups: [
			video("v1", "V1"),
			video("v2", "V2", { parentId: "v1" }),
			video("v3", "V3", { parentId: "gone" }),
		],
	});
	assert.equal(next.groups?.find((g) => g.id === "v2")?.parentId, undefined);
	assert.equal(next.groups?.find((g) => g.id === "v3")?.parentId, undefined);
});

test("cycle parentIds are dropped", () => {
	const next = normalizeBulkGenerate({
		groups: [
			folder("a", "A", { parentId: "b" }),
			folder("b", "B", { parentId: "a" }),
			video("v", "V"),
		],
	});
	assert.equal(next.groups?.find((g) => g.id === "a")?.parentId, undefined);
	assert.equal(next.groups?.find((g) => g.id === "b")?.parentId, undefined);
});

test("createFolder does not scoop existing root videos", () => {
	const start = normalizeBulkGenerate({
		groups: [video("welcome", "Welcome")],
		selectedGroupId: "welcome",
	});
	const next = createFolder(start, { name: "Week 1", id: "week1" });
	assert.equal(next.groups?.find((g) => g.id === "welcome")?.parentId, undefined);
	assert.equal(next.groups?.find((g) => g.id === "week1")?.kind, "folder");
	assert.equal(next.groups?.find((g) => g.id === "week1")?.parentId, undefined);
});

test("createFolder nests under selected folder", () => {
	const start = normalizeBulkGenerate({
		groups: [folder("week1", "Week 1"), video("welcome", "Welcome")],
		selectedGroupId: "week1",
	});
	const next = createFolder(start, { name: "Day 1", id: "day1" });
	assert.equal(next.groups?.find((g) => g.id === "day1")?.parentId, "week1");
});

test("moveGroup onto folder and back to root", () => {
	let cfg = mixed();
	cfg = moveGroup(cfg, "welcome", { parentId: "week1", index: 0 });
	assert.equal(cfg.groups?.find((g) => g.id === "welcome")?.parentId, "week1");
	assert.deepEqual(
		flattenVideosInTreeOrder(cfg.groups ?? [], "week1").map((g) => g.id),
		["welcome", "l1", "l2"],
	);
	cfg = moveGroup(cfg, "welcome", { parentId: null, index: 0 });
	assert.equal(cfg.groups?.find((g) => g.id === "welcome")?.parentId, undefined);
	assert.deepEqual(
		flattenVideosInTreeOrder(cfg.groups ?? []).map((g) => g.id),
		["welcome", "l1", "l2", "promo"],
	);
});

test("moveGroup refuses a folder into its descendant", () => {
	const cfg = normalizeBulkGenerate({
		groups: [
			folder("course", "Course"),
			folder("week1", "Week 1", { parentId: "course" }),
			video("l1", "L1", { parentId: "week1" }),
		],
	});
	const result = moveGroupResult(cfg, "course", { parentId: "week1" });
	assert.equal(result.ok, false);
});

test("moveGroup refuses nesting past max depth", () => {
	const cfg = normalizeBulkGenerate({
		groups: [
			folder("d1", "D1"),
			folder("d2", "D2", { parentId: "d1" }),
			folder("d3", "D3", { parentId: "d2" }),
			folder("d4", "D4", { parentId: "d3" }),
			folder("d5", "D5", { parentId: "d4" }),
			video("leaf", "Leaf", { parentId: "d4" }),
			video("extra", "Extra"),
		],
	});
	const result = moveGroupResult(cfg, "extra", { parentId: "d5" });
	assert.equal(result.ok, false);
});

test("delete folder promotes children; last video is refused", () => {
	const cfg = mixed();
	const after = deleteGroup(cfg, "week1");
	assert.equal(after.groups?.some((g) => g.id === "week1"), false);
	assert.equal(after.groups?.find((g) => g.id === "l1")?.parentId, undefined);
	assert.equal(after.groups?.find((g) => g.id === "l2")?.parentId, undefined);
	const only = normalizeBulkGenerate({
		groups: [folder("f", "F"), video("v", "V")],
	});
	assert.equal(deleteGroup(only, "v").groups?.some((g) => g.id === "v"), true);
});

test("upsert keeps kind and parentId", () => {
	const start = mixed();
	const lesson = start.groups!.find((g) => g.id === "l1")!;
	const next = upsertGroup(start, { ...lesson, name: "Lesson 1b" });
	assert.equal(next.groups?.find((g) => g.id === "l1")?.parentId, "week1");
	assert.equal(next.groups?.find((g) => g.id === "l1")?.kind, "video");
});

test("folder checkbox toggles only descendant slots", () => {
	const groups = mixed().groups ?? [];
	const week = groups.find((g) => g.id === "week1")!;
	const selected = toggleGroup(new Set(), week, groups);
	assert.equal(groupCheckState(selected, week, groups), "all");
	assert.ok(selected.has("l1\u001f9:16"));
	assert.ok(selected.has("l2\u001f9:16"));
	assert.equal(selected.has("welcome\u001f9:16"), false);
	assert.equal(selected.has("promo\u001f9:16"), false);
	assert.deepEqual(
		assignedSlotsForNode(week, groups).map((s) => s.groupId).sort(),
		["l1", "l2"],
	);
});

test("MCP-style create folder then subfolder then lesson", () => {
	let cfg = normalizeBulkGenerate({
		groups: [video("welcome", "Welcome")],
		selectedGroupId: "welcome",
	});
	cfg = upsertGroup(
		cfg,
		emptyTemplateGroup({ id: "week1", name: "Week 1", kind: "folder" }),
		true,
	);
	cfg = upsertGroup(
		cfg,
		emptyTemplateGroup({
			id: "day1",
			name: "Day 1",
			kind: "folder",
			parentId: "week1",
		}),
		true,
	);
	cfg = upsertGroup(
		cfg,
		emptyTemplateGroup({
			id: "l1",
			name: "Lesson 1",
			kind: "video",
			parentId: "day1",
			templatesByRatio: { "9:16": "tpl" },
		}),
		true,
	);
	assert.equal(cfg.groups?.find((g) => g.id === "week1")?.parentId, undefined);
	assert.equal(cfg.groups?.find((g) => g.id === "week1")?.sortOrder, 1);
	assert.equal(cfg.groups?.find((g) => g.id === "welcome")?.sortOrder, 0);
	assert.equal(cfg.groups?.find((g) => g.id === "day1")?.parentId, "week1");
	assert.equal(cfg.groups?.find((g) => g.id === "l1")?.parentId, "day1");
	assert.deepEqual(
		flattenVideosInTreeOrder(cfg.groups ?? [], "week1").map((g) => g.id),
		["l1"],
	);
	assert.deepEqual(
		flattenVideosInTreeOrder(cfg.groups ?? []).map((g) => g.id),
		["welcome", "l1"],
	);
});

test("updating a folder without kind keeps it a folder", () => {
	let cfg = createFolder(
		normalizeBulkGenerate({ groups: [video("v", "V")] }),
		{ id: "f", name: "F" },
	);
	const prev = cfg.groups?.find((g) => g.id === "f");
	const kind = prev?.kind === "folder" ? "folder" : "video";
	cfg = upsertGroup(
		cfg,
		emptyTemplateGroup({ ...prev, name: "F2", kind }),
	);
	assert.equal(cfg.groups?.find((g) => g.id === "f")?.kind, "folder");
	assert.equal(cfg.groups?.find((g) => g.id === "f")?.name, "F2");
});

test("collapsed folder hides descendants unless a filter is on", () => {
	const groups = mixed().groups ?? [];
	const collapsed = visibleTreeNodes(groups, "", new Set());
	assert.deepEqual(
		collapsed.map((g) => g.id),
		["welcome", "week1", "promo"],
	);
	const expanded = visibleTreeNodes(groups, "", new Set(["week1"]));
	assert.deepEqual(
		expanded.map((g) => g.id),
		["welcome", "week1", "l1", "l2", "promo"],
	);
	const filtered = visibleTreeNodes(groups, "Lesson 2", new Set());
	assert.deepEqual(
		filtered.map((g) => g.id),
		["week1", "l2"],
	);
});

test("last video cannot become a folder", () => {
	const only = normalizeBulkGenerate({
		groups: [video("v", "V"), folder("f", "F")],
	});
	assert.ok(placeGroupError(only, { id: "v", kind: "folder" }));
	const onlyVideo = only.groups?.find((g) => g.id === "v");
	assert.equal(
		upsertGroup(only, emptyTemplateGroup({ ...onlyVideo, kind: "folder" }))
			.groups?.find((g) => g.id === "v")?.kind,
		"video",
	);
	const two = normalizeBulkGenerate({
		groups: [video("v1", "V1"), video("v2", "V2")],
	});
	assert.equal(placeGroupError(two, { id: "v1", kind: "folder" }), null);
});

test("nesting under a video or missing parent is refused", () => {
	const cfg = mixed();
	assert.match(
		placeGroupError(cfg, { id: "promo", kind: "video", parentId: "welcome" }) ?? "",
		/folder/,
	);
	assert.match(
		placeGroupError(cfg, { id: "promo", kind: "video", parentId: "gone" }) ?? "",
		/not found/,
	);
});

test("createFolder at max depth does not silently root", () => {
	const cfg = normalizeBulkGenerate({
		groups: [
			folder("d1", "D1"),
			folder("d2", "D2", { parentId: "d1" }),
			folder("d3", "D3", { parentId: "d2" }),
			folder("d4", "D4", { parentId: "d3" }),
			folder("d5", "D5", { parentId: "d4" }),
			video("leaf", "Leaf", { parentId: "d4" }),
		],
		selectedGroupId: "d5",
	});
	const result = createFolderResult(cfg, { name: "Too deep", parentId: "d5" });
	assert.equal(result.ok, false);
	const silent = createFolder(cfg, { name: "Too deep", parentId: "d5" });
	assert.equal(
		silent.groups?.some((g) => g.name === "Too deep"),
		false,
	);
	const inferred = createFolderResult(cfg, { name: "Also deep" });
	assert.equal(inferred.ok, false);
});

test("folderGenerateError refuses empty slots on descendants", () => {
	const groups = normalizeBulkGenerate({
		groups: [
			folder("week1", "Week 1"),
			video("l1", "Lesson 1", { parentId: "week1", templates: {} }),
			video("l2", "Lesson 2", { parentId: "week1" }),
		],
	}).groups ?? [];
	assert.match(folderGenerateError(groups, "week1") ?? "", /Lesson 1/);
	assert.equal(folderGenerateError(groups, "missing"), "That folder has no video groups.");
	const assigned = normalizeBulkGenerate({
		groups: [
			folder("week1", "Week 1"),
			video("l1", "Lesson 1", { parentId: "week1" }),
		],
	}).groups ?? [];
	assert.equal(folderGenerateError(assigned, "week1"), null);
});

test("mergeBulkGeneratePatch keeps kind/parentId when an old tab omits them", () => {
	const prev = mixed();
	const flattened = (prev.groups ?? []).map((g) => ({
		id: g.id,
		name: g.name,
		sortOrder: g.sortOrder,
		templatesByRatio: { ...g.templatesByRatio },
	}));
	const next = mergeBulkGeneratePatch(prev, { groups: flattened });
	assert.equal(next.groups?.find((g) => g.id === "week1")?.kind, "folder");
	assert.equal(next.groups?.find((g) => g.id === "l1")?.parentId, "week1");
	assert.deepEqual(
		flattenVideosInTreeOrder(next.groups ?? []).map((g) => g.id),
		["welcome", "l1", "l2", "promo"],
	);
});

test("mergeBulkGeneratePatch explicit parentId null promotes to root", () => {
	const prev = mixed();
	const incoming = (prev.groups ?? []).map((g) =>
		g.id === "l1" ? { ...g, parentId: null } : g,
	);
	const next = mergeBulkGeneratePatch(prev, { groups: incoming });
	assert.equal(next.groups?.find((g) => g.id === "l1")?.parentId, undefined);
});

test("assignSavedTemplate at max depth still creates a root group", () => {
	const cfg = normalizeBulkGenerate({
		groups: [
			folder("d1", "D1"),
			folder("d2", "D2", { parentId: "d1" }),
			folder("d3", "D3", { parentId: "d2" }),
			folder("d4", "D4", { parentId: "d3" }),
			folder("d5", "D5", { parentId: "d4" }),
			video("leaf", "Leaf", { parentId: "d4" }),
		],
		selectedGroupId: "d5",
	});
	const result = assignSavedTemplate(cfg, {
		templateId: "tpl_new",
		name: "Saved",
		ratioId: "9:16",
	});
	assert.equal(result.action, "new-group");
	const created = result.bulk.groups?.find((g) => g.id === result.groupId);
	assert.ok(created);
	assert.equal(created?.parentId, undefined);
	assert.equal(created?.templatesByRatio["9:16"], "tpl_new");
});

test("addIdeaTemplateGroups at max depth still creates a root group", () => {
	const cfg = normalizeBulkGenerate({
		groups: [
			folder("d1", "D1"),
			folder("d2", "D2", { parentId: "d1" }),
			folder("d3", "D3", { parentId: "d2" }),
			folder("d4", "D4", { parentId: "d3" }),
			folder("d5", "D5", { parentId: "d4" }),
			video("leaf", "Leaf", { parentId: "d4" }),
		],
		selectedGroupId: "d5",
	});
	const next = addIdeaTemplateGroups(cfg, [
		{
			fileId: "f1",
			startSec: 0,
			endSec: 5,
			title: "Idea",
		},
	]);
	const idea = next.groups?.find((g) => g.name === "Idea");
	assert.ok(idea);
	assert.equal(idea?.parentId, undefined);
});

test("seedFocusedGroup on a folder selects descendant slots only", () => {
	const groups = mixed().groups ?? [];
	const seeded = seedFocusedGroup(new Set(), groups, "week1");
	assert.ok(seeded.has("l1\u001f9:16"));
	assert.ok(seeded.has("l2\u001f9:16"));
	assert.equal(seeded.has("welcome\u001f9:16"), false);
	assert.equal(seeded.has("promo\u001f9:16"), false);
});
