import assert from "node:assert/strict";
import { test } from "node:test";
import type { TemplateGroup } from "../lib/bulk-generate/types";
import {
	assignedSlots,
	countSelectedVideos,
	generateCtaHint,
	generateCtaLabel,
	groupCheckState,
	parseSlotKey,
	pruneGenerateSelection,
	runConfigSnapshot,
	ratioCheckState,
	seedFocusedGroup,
	selectAllSlots,
	slotKey,
	slotsFromGenerateArgs,
	toggleGroup,
	toggleRatio,
	toggleSlot,
	withAssignedSlot,
} from "../lib/bulk-generate/generate-selection";

function group(
	id: string,
	templatesByRatio: Record<string, string>,
	name = id,
): Pick<TemplateGroup, "id" | "name" | "templatesByRatio"> {
	return { id, name, templatesByRatio };
}

const hooks = group("hooks", { "9:16": "a", "16:9": "b" }, "Hooks");
const vsl = group("vsl", { "9:16": "c", "16:9": "" }, "VSL");
const empty = group("empty", { "9:16": "", "16:9": "" }, "Empty");

test("slotKey round-trips group and ratio ids that contain colons", () => {
	const key = slotKey("g:1", "9:16");
	assert.deepEqual(parseSlotKey(key), { groupId: "g:1", ratioId: "9:16" });
});

test("assignedSlots skips empty ratio slots", () => {
	assert.deepEqual(assignedSlots([hooks, vsl, empty]), [
		{ groupId: "hooks", ratioId: "9:16" },
		{ groupId: "hooks", ratioId: "16:9" },
		{ groupId: "vsl", ratioId: "9:16" },
	]);
});

test("toggleGroup selects then clears every assigned slot", () => {
	let selected = toggleGroup(new Set(), hooks);
	assert.equal(groupCheckState(selected, hooks), "all");
	assert.equal(groupCheckState(selected, vsl), "none");
	selected = toggleGroup(selected, hooks);
	assert.equal(groupCheckState(selected, hooks), "none");
});

test("toggleRatio only touches groups that have that size assigned", () => {
	const selected = toggleRatio(new Set(), [hooks, vsl, empty], "9:16");
	assert.equal(ratioCheckState(selected, [hooks, vsl, empty], "9:16"), "all");
	assert.equal(ratioCheckState(selected, [hooks, vsl, empty], "16:9"), "none");
	assert.ok(selected.has(slotKey("vsl", "9:16")));
	assert.equal(selected.has(slotKey("vsl", "16:9")), false);
});

test("ratioCheckState is some when only one group is checked", () => {
	const selected = toggleSlot(new Set(), "hooks", "9:16");
	assert.equal(ratioCheckState(selected, [hooks, vsl], "9:16"), "some");
	assert.equal(groupCheckState(selected, hooks), "some");
});

test("toggleSlot flips a single assigned pair", () => {
	let selected = toggleSlot(new Set(), "hooks", "16:9");
	assert.ok(selected.has(slotKey("hooks", "16:9")));
	selected = toggleSlot(selected, "hooks", "16:9");
	assert.equal(selected.size, 0);
});

test("pruneGenerateSelection drops unassigned and deleted slots", () => {
	const selected = new Set([
		slotKey("hooks", "9:16"),
		slotKey("hooks", "16:9"),
		slotKey("gone", "9:16"),
		slotKey("vsl", "16:9"),
	]);
	const next = pruneGenerateSelection(selected, [hooks, vsl]);
	assert.deepEqual([...next].sort(), [slotKey("hooks", "16:9"), slotKey("hooks", "9:16")].sort());
});

test("seedFocusedGroup fills an empty selection from the focused group", () => {
	const seeded = seedFocusedGroup(new Set(), [hooks, vsl], "vsl");
	assert.deepEqual([...seeded], [slotKey("vsl", "9:16")]);
	const kept = seedFocusedGroup(new Set([slotKey("hooks", "9:16")]), [hooks, vsl], "vsl");
	assert.deepEqual([...kept], [slotKey("hooks", "9:16")]);
});

test("seedFocusedGroup on a folder covers descendant videos only", () => {
	const week = {
		id: "week1",
		name: "Week 1",
		kind: "folder" as const,
		templatesByRatio: {},
	};
	const lesson = {
		id: "l1",
		name: "Lesson 1",
		kind: "video" as const,
		parentId: "week1",
		templatesByRatio: { "9:16": "a" },
	};
	const welcome = group("welcome", { "9:16": "b" }, "Welcome");
	const seeded = seedFocusedGroup(new Set(), [welcome, week, lesson], "week1");
	assert.deepEqual([...seeded], [slotKey("l1", "9:16")]);
});

test("withAssignedSlot adds the new size only when the group was fully selected", () => {
	const full = new Set([slotKey("hooks", "9:16"), slotKey("hooks", "16:9")]);
	const next = withAssignedSlot(full, group("hooks", { "9:16": "a", "16:9": "b", "1:1": "c" }), "1:1");
	assert.ok(next.has(slotKey("hooks", "1:1")));

	const partial = new Set([slotKey("hooks", "9:16")]);
	const skipped = withAssignedSlot(
		partial,
		group("hooks", { "9:16": "a", "16:9": "b", "1:1": "c" }),
		"1:1",
	);
	assert.equal(skipped.has(slotKey("hooks", "1:1")), false);
});

test("selectAllSlots is every assigned slot, not empty ones", () => {
	const all = selectAllSlots([hooks, vsl, empty]);
	assert.equal(all.size, 3);
});

test("countSelectedVideos multiplies jobs by selected sizes per group", () => {
	const selected = new Set([
		slotKey("hooks", "9:16"),
		slotKey("hooks", "16:9"),
		slotKey("vsl", "9:16"),
	]);
	assert.equal(countSelectedVideos(selected, { hooks: 3, vsl: 2 }), 3 * 2 + 2 * 1);
	assert.equal(countSelectedVideos(selected, { hooks: 3, vsl: 0 }), 3 * 2 + 1 * 1);
});

test("generateCtaLabel includes the video count from rows × selected sizes", () => {
	assert.equal(generateCtaLabel(0), "Generate All Selected Templates");
	assert.equal(generateCtaLabel(1), "Generate All Selected Templates (1 video)");
	assert.equal(generateCtaLabel(6), "Generate All Selected Templates (6 videos)");
});

test("generateCtaHint names skipped groups and empty selection", () => {
	assert.equal(
		generateCtaHint({
			hasCtx: true,
			generating: false,
			selected: new Set(),
			groups: [hooks],
			jobCountByGroup: { hooks: 3 },
			videoCount: 0,
		}),
		"Select a group or size",
	);
	assert.equal(
		generateCtaHint({
			hasCtx: true,
			generating: false,
			selected: new Set([slotKey("hooks", "9:16")]),
			groups: [hooks],
			jobCountByGroup: { hooks: 0 },
			videoCount: 0,
		}),
		"Assign a template on a selected size",
	);
	assert.equal(
		generateCtaHint({
			hasCtx: true,
			generating: false,
			selected: new Set([
				slotKey("hooks", "9:16"),
				slotKey("vsl", "9:16"),
			]),
			groups: [hooks, vsl],
			jobCountByGroup: { hooks: 3, vsl: 0 },
			videoCount: 4,
		}),
		null,
	);
});

test("slotsFromGenerateArgs reads slots or expands groupIds", () => {
	assert.deepEqual(
		slotsFromGenerateArgs(
			{ slots: [{ groupId: "hooks", ratioId: "9:16" }] },
			[hooks, vsl],
		),
		[{ groupId: "hooks", ratioId: "9:16" }],
	);
	assert.deepEqual(
		slotsFromGenerateArgs({ groupIds: ["vsl"] }, [hooks, vsl]),
		[{ groupId: "vsl", ratioId: "9:16" }],
	);
	assert.equal(slotsFromGenerateArgs({}, [hooks]), undefined);
});

test("run snapshot: a new group that is not the focused one changes it, so the page waits for it", () => {
	const before = {
		selectedGroupId: "default",
		groups: [group("default", { "9:16": "" })],
	};
	const after = {
		selectedGroupId: "default",
		groups: [...before.groups, group("idea_a_0_10", { "9:16": "tpl-1" })],
	};
	assert.notEqual(runConfigSnapshot(before), runConfigSnapshot(after));
	assert.equal(runConfigSnapshot(after), runConfigSnapshot(JSON.parse(JSON.stringify(after))));
	// A template assigned to another group counts as well.
	const assigned = {
		selectedGroupId: "default",
		groups: [before.groups[0], group("idea_a_0_10", { "9:16": "tpl-2" })],
	};
	assert.notEqual(runConfigSnapshot(after), runConfigSnapshot(assigned));
});

test("run wiring: the page waits on the whole snapshot, and a slot run with no group here says so", async () => {
	const { readFileSync } = await import("node:fs");
	const section = readFileSync("packages/actioneditor-editor/editor/BulkGenerateSection.tsx", "utf8");
	assert.match(section, /if \(landed\(normalizeBulkGenerate\(configRef\.current\)\)\) return;/);
	assert.match(section, /await waitForConfig\(\(c\) => runConfigSnapshot\(c\) === want\)/);
	const run = readFileSync("packages/actioneditor-editor/editor/generate/use-generate-run.ts", "utf8");
	assert.match(run, /if \(targets\.length === 0\) \{\s+const none = /);
});
