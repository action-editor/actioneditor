/**
 * rename-merge-key.test.ts
 *
 * A merge key's name is simultaneously the binding marker on a clip, a
 * `{{ TOKEN }}` in the asset, the `edit.merge` fallback entry, the table column,
 * and every row's cell key. Renaming has to move all five together — miss one
 * and the template quietly stops matching its own spreadsheet, which is the
 * failure this whole model exists to prevent. These tests pin that, plus how an
 * old planner pipeline is read now that slides no longer generate.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MergeKeyRenameError,
	normalizeRename,
	renameMergeKeyInDefaults,
	renameMergeKeyInEdit,
	renameMergeKeyInMergeData,
	renameTokensInString,
} from "../lib/bulk-generate/rename-merge-key";
import {
	createMergeRow,
	mergeDataColumns,
	normalizeMergeData,
} from "../lib/bulk-generate/merge-data";
import { MERGE_CLIP_META_KEY } from "../lib/clip/merge";
import {
	LEGACY_CLIP_SRC_KEY,
	describeLegacyPlan,
	migrateLegacyPlan,
	readLegacyPlan,
} from "../lib/bulk-generate/migrate-legacy";
import type {
	BulkGenerateConfig,
	PlannerSlide,
} from "../lib/bulk-generate/types";

/* ── Validation ───────────────────────────────────────────────────── */

test("a rename is spelled by the same rule as a bind", () => {
	const plan = normalizeRename({ from: " first name ", to: "Given Name" });
	assert.equal(plan.from, "FIRST_NAME");
	assert.equal(plan.to, "GIVEN_NAME");
	assert.equal(plan.merge, false);
});

test("a name with nothing usable in it is refused, not silently dropped", () => {
	assert.throws(
		() => normalizeRename({ from: "HEADLINE", to: "!!!" }),
		(err: unknown) =>
			err instanceof MergeKeyRenameError && err.code === "invalid",
	);
});

test("plumbing keys cannot be renamed out from under the pipeline", () => {
	// CLIP_SRC and friends are read by name by the caption/footage path.
	assert.throws(
		() => normalizeRename({ from: "CLIP_SRC", to: "FOOTAGE" }),
		(err: unknown) =>
			err instanceof MergeKeyRenameError && err.code === "reserved",
	);
});

test("colliding with an existing field is refused unless merging is asked for", () => {
	assert.throws(
		() => normalizeRename({ from: "HOOK", to: "HEADLINE" }, ["HEADLINE"]),
		(err: unknown) =>
			err instanceof MergeKeyRenameError && err.code === "conflict",
	);
	// Combining two columns of customer data is not recoverable, so it has to be
	// explicit — but it is allowed.
	const plan = normalizeRename({ from: "HOOK", to: "HEADLINE", merge: true }, [
		"HEADLINE",
	]);
	assert.equal(plan.merge, true);
});

/* ── Edits ────────────────────────────────────────────────────────── */

test("tokens are rewritten whatever the spacing", () => {
	assert.equal(
		renameTokensInString("Hi {{FIRST_NAME}} and {{ first_name }}", "FIRST_NAME", "GIVEN_NAME"),
		"Hi {{ GIVEN_NAME }} and {{ GIVEN_NAME }}",
	);
	// Nothing to do is cheap and lossless.
	assert.equal(renameTokensInString("plain copy", "A", "B"), "plain copy");
});

function editWithBinding() {
	return {
		merge: [
			{ find: "FIRST_NAME", replace: "there" },
			{ find: "CLIP_SRC", replace: "" },
		],
		timeline: {
			tracks: [
				{
					clips: [
						{
							id: "clip-1",
							[MERGE_CLIP_META_KEY]: { key: "FIRST_NAME", kind: "text" },
							asset: { type: "title", text: "Hi {{ FIRST_NAME }}" },
						},
						{
							id: "clip-2",
							asset: { type: "video", src: "https://cdn/{{ FIRST_NAME }}.mp4" },
						},
					],
				},
			],
		},
	};
}

test("renaming an edit moves the marker, the tokens and the fallback entry", () => {
	const edit = editWithBinding();
	const result = renameMergeKeyInEdit(edit, "FIRST_NAME", "GIVEN_NAME");

	assert.deepEqual(result.clipIds, ["clip-1", "clip-2"]);
	const [clip1, clip2] = edit.timeline.tracks[0].clips;
	assert.equal(
		(clip1[MERGE_CLIP_META_KEY] as { key: string }).key,
		"GIVEN_NAME",
	);
	assert.equal(clip1.asset.text, "Hi {{ GIVEN_NAME }}");
	assert.equal(clip2.asset.src, "https://cdn/{{ GIVEN_NAME }}.mp4");

	// The fallback follows the name; losing it would make a blank cell render
	// empty rather than "there".
	const entry = edit.merge.find((m) => m.find === "GIVEN_NAME");
	assert.equal(entry?.replace, "there");
	assert.equal(
		edit.merge.some((m) => m.find === "FIRST_NAME"),
		false,
	);
	// An untouched plumbing key is left exactly as it was.
	assert.ok(edit.merge.some((m) => m.find === "CLIP_SRC"));
});

test("renaming to the same name is a no-op rather than a rewrite", () => {
	const edit = editWithBinding();
	const result = renameMergeKeyInEdit(edit, "FIRST_NAME", "first name");
	assert.equal(result.touched, 0);
	assert.equal(edit.merge[0].find, "FIRST_NAME");
});

test("a template that never used the key reports nothing changed", () => {
	const edit = {
		merge: [{ find: "OTHER", replace: "x" }],
		timeline: { tracks: [{ clips: [{ id: "c", asset: { text: "static" } }] }] },
	};
	assert.equal(renameMergeKeyInEdit(edit, "FIRST_NAME", "GIVEN_NAME").touched, 0);
});

test("merging into an occupied key keeps whichever fallback has content", () => {
	const edit = {
		merge: [
			{ find: "HOOK", replace: "Watch this" },
			{ find: "HEADLINE", replace: "" },
		],
		timeline: { tracks: [] },
	};
	renameMergeKeyInEdit(edit, "HOOK", "HEADLINE", { merge: true });
	assert.equal(edit.merge.length, 1);
	assert.deepEqual(edit.merge[0], { find: "HEADLINE", replace: "Watch this" });
});

/* ── Merge data ───────────────────────────────────────────────────── */

test("renaming the table moves the column, every cell and every row binding", () => {
	const data = normalizeMergeData({
		columns: ["FIRST_NAME", "CTA"],
		rows: [
			{
				id: "r1",
				values: { FIRST_NAME: "Jane", CTA: "Join" },
				clipBindings: { FIRST_NAME: "clip_7" },
			},
			{ id: "r2", values: { FIRST_NAME: "", CTA: "Join" } },
		],
	});

	const next = renameMergeKeyInMergeData(data, "FIRST_NAME", "GIVEN_NAME");

	assert.deepEqual(next.columns, ["GIVEN_NAME", "CTA"]);
	assert.equal(next.rows[0].values.GIVEN_NAME, "Jane");
	assert.equal(next.rows[0].values.FIRST_NAME, undefined);
	assert.equal(next.rows[0].clipBindings?.GIVEN_NAME, "clip_7");
	// A blank cell stays blank rather than disappearing — blank is meaningful
	// (it is what asks for the fallback).
	assert.equal(next.rows[1].values.GIVEN_NAME, "");
});

test("renaming a column moves the clip-idea snapshot with the binding", () => {
	const data = normalizeMergeData({
		columns: ["CLIP_SRC"],
		rows: [
			{
				id: "r1",
				values: {},
				clipBindings: { CLIP_SRC: "idea-1" },
				clipIdeas: {
					CLIP_SRC: {
						id: "idea-1",
						title: "Hook",
						text: "Welcome everyone",
						startSec: 10,
						endSec: 26,
					},
				},
			},
		],
	});
	const next = renameMergeKeyInMergeData(data, "CLIP_SRC", "FOOTAGE");
	assert.equal(next.rows[0].clipBindings?.FOOTAGE, "idea-1");
	assert.equal(next.rows[0].clipIdeas?.FOOTAGE?.text, "Welcome everyone");
	assert.equal(next.rows[0].clipIdeas?.CLIP_SRC, undefined);
});

test("merging two columns prefers the destination's value per row", () => {
	const data = normalizeMergeData({
		columns: ["HOOK", "HEADLINE"],
		rows: [
			{ id: "r1", values: { HOOK: "from hook", HEADLINE: "from headline" } },
			{ id: "r2", values: { HOOK: "from hook", HEADLINE: "" } },
		],
	});

	const next = renameMergeKeyInMergeData(data, "HOOK", "HEADLINE", {
		merge: true,
	});

	assert.deepEqual(next.columns, ["HEADLINE"]);
	assert.equal(next.rows[0].values.HEADLINE, "from headline");
	// An empty destination is not a value, so the source fills it.
	assert.equal(next.rows[1].values.HEADLINE, "from hook");
});

test("renaming the always-present list dedupes rather than doubling up", () => {
	assert.deepEqual(
		renameMergeKeyInDefaults(["FIRST_NAME", "EMAIL"], "FIRST_NAME", "EMAIL"),
		["EMAIL"],
	);
});

/* ── Unused vs in-use columns ─────────────────────────────────────── */

test("a column no template binds is kept, listed, and marked apart from bound ones", () => {
	const data = normalizeMergeData({
		columns: ["LEFTOVER"],
		rows: [createMergeRow({ HEADLINE: "hi", LEFTOVER: "keep me" })],
	});

	// Bound keys come first; the table's own extras follow rather than vanish —
	// deleting a column has to be a deliberate act, not a side effect of
	// unbinding a clip.
	const columns = mergeDataColumns(data, ["HEADLINE"]);
	assert.equal(columns[0], "HEADLINE");
	assert.ok(columns.includes("LEFTOVER"));
	assert.equal(data.rows[0].values.LEFTOVER, "keep me");
});

/* ── Retired planner plans ────────────────────────────────────────── */

function slide(over: Partial<PlannerSlide> = {}): PlannerSlide {
	return {
		id: "s1",
		templateId: "tpl_base",
		title: "Slide",
		track: 0,
		repeats: false,
		minRepeats: 1,
		maxRepeats: 1,
		mergeFields: "",
		timingMode: "fixed",
		startTime: 0,
		minDuration: 5,
		maxDuration: 5,
		...over,
	} as PlannerSlide;
}

test("a pipeline with no slides has nothing to migrate", () => {
	assert.equal(readLegacyPlan({}).kind, "none");
});

test("an existing ratio assignment wins over an old plan", () => {
	const config: BulkGenerateConfig = {
		slides: [slide()],
		templatesByRatio: { "9:16": "tpl_new" },
		reframe: { enabled: true, targetRatios: ["9:16"] } as never,
	};
	assert.equal(readLegacyPlan(config).kind, "none");
});

test("one content template with per-ratio variants maps straight across", () => {
	const config: BulkGenerateConfig = {
		slides: [
			slide({ ratioTemplates: { "9:16": "tpl_vert", "16:9": "tpl_wide" } }),
			slide({ id: "band", kind: "clip", templateId: "" }),
		],
		reframe: { enabled: true, targetRatios: ["9:16", "16:9"] } as never,
	};

	const verdict = readLegacyPlan(config);
	assert.equal(verdict.kind, "mapped");
	if (verdict.kind !== "mapped") return;
	assert.deepEqual(verdict.templatesByRatio, {
		"9:16": "tpl_vert",
		"16:9": "tpl_wide",
	});
	// The clip band becomes a footage column instead of a lane.
	assert.deepEqual(verdict.addedColumns, [LEGACY_CLIP_SRC_KEY]);
	assert.deepEqual(verdict.unmappedRatios, []);
});

test("a base template is claimed for one ratio only, never reframed into the rest", () => {
	const config: BulkGenerateConfig = {
		slides: [slide()],
		reframe: { enabled: true, targetRatios: ["9:16", "16:9"] } as never,
	};

	const verdict = readLegacyPlan(config);
	assert.equal(verdict.kind, "mapped");
	if (verdict.kind !== "mapped") return;
	assert.deepEqual(verdict.templatesByRatio, { "9:16": "tpl_base" });
	// The whole point of one template per ratio is that each is laid out at that
	// size, so the other size is named as needing work rather than guessed.
	assert.deepEqual(verdict.unmappedRatios, ["16:9"]);
	assert.match(describeLegacyPlan(verdict) ?? "", /16:9 still needs a template/);
});

test("stacked templates are not flattened, and say why", () => {
	const config: BulkGenerateConfig = {
		slides: [
			slide({ id: "intro", templateId: "tpl_intro" }),
			slide({ id: "outro", templateId: "tpl_outro" }),
		],
		reframe: { enabled: true, targetRatios: ["9:16"] } as never,
	};

	const verdict = readLegacyPlan(config);
	assert.equal(verdict.kind, "manual");
	if (verdict.kind !== "manual") return;
	assert.equal(verdict.contentSlides, 2);
	assert.match(verdict.reason, /stacked 2 templates/);
	// Nothing is written, so generate still refuses until the user authors one.
	assert.equal(migrateLegacyPlan(config).config.templatesByRatio, undefined);
});

test("auto-managed caption and presenter slides do not count as stacking", () => {
	const config: BulkGenerateConfig = {
		slides: [
			slide(),
			slide({ id: "cap", kind: "caption", templateId: "tpl_cap" }),
			slide({ id: "pres", kind: "presenter", templateId: "tpl_pres" }),
		],
		reframe: { enabled: true, targetRatios: ["9:16"] } as never,
	};
	assert.equal(readLegacyPlan(config).kind, "mapped");
});

test("migrating adds the footage column without disturbing existing rows", () => {
	const config: BulkGenerateConfig = {
		slides: [slide(), slide({ id: "band", kind: "clip", templateId: "" })],
		reframe: { enabled: true, targetRatios: ["9:16"] } as never,
		mergeData: { rows: [createMergeRow({ HEADLINE: "keep" })] },
	};

	const { config: next } = migrateLegacyPlan(config);
	assert.deepEqual(next.templatesByRatio, { "9:16": "tpl_base" });
	assert.equal(next.mergeData?.rows[0].values.HEADLINE, "keep");
	assert.ok(next.mergeData?.columns?.includes(LEGACY_CLIP_SRC_KEY));
	assert.ok(next.defaultMergeFields?.includes(LEGACY_CLIP_SRC_KEY));
	// The old plan is left in the JSON: it is never read, and it is the only
	// record of what the user had if the mapping turns out to be wrong.
	assert.equal(next.slides?.length, 2);
});
