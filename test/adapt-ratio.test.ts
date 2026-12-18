/**
 * Infer scenes from a Shotstack edit and plan sibling-ratio adapt.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ideaTemplateGroupId } from "../lib/bulk-generate/idea-template-groups";
import { normalizeBulkGenerate } from "../lib/bulk-generate/types";
import {
	applyAdaptToGroup,
	firstAssignedSource,
	planAdaptTargets,
	setGroupRatioAutoUpdate,
	shouldSkipGroupAdapt,
} from "../lib/template/components/adapt-ratio";
import { copyCaptionAndPresenterTracks } from "../lib/template/components/copy-overlays";
import { inferScenesFromEdit } from "../lib/template/components/infer-scenes";
import { nearestComponentRatio } from "../lib/template/components/nearest-ratio";

test("a 9:16 edit with video + title becomes split_media_start", () => {
	const inferred = inferScenesFromEdit({
		timeline: {
			tracks: [
				{
					clips: [
						{
							start: 0,
							length: 8,
							asset: { type: "video", src: "{{ CLIP_SRC }}" },
						},
					],
				},
				{
					clips: [
						{
							start: 0,
							length: 8,
							asset: {
								type: "text",
								text: "Ship faster",
								font: { size: 72 },
							},
						},
					],
				},
			],
		},
		output: { size: { width: 1080, height: 1920 } },
	});
	assert.equal(inferred.confidence, "high");
	assert.equal(inferred.scenes.length, 1);
	assert.equal(inferred.scenes[0]?.kind, "split_media_start");
	assert.equal(inferred.scenes[0]?.values.TITLE, "Ship faster");
	assert.equal(inferred.scenes[0]?.values.CLIP_SRC ?? inferred.scenes[0]?.values.MEDIA, "{{ CLIP_SRC }}");
});

test("html with visible text is a title, not an overlay", () => {
	const inferred = inferScenesFromEdit({
		timeline: {
			tracks: [
				{
					clips: [
						{
							start: 0,
							length: 8,
							asset: { type: "video", src: "{{ CLIP_SRC }}" },
						},
					],
				},
				{
					clips: [
						{
							start: 0,
							length: 8,
							asset: {
								type: "html",
								html: "<p>Ship faster</p>",
								font: { size: 72 },
							},
						},
					],
				},
			],
		},
	});
	assert.equal(inferred.confidence, "high");
	assert.equal(inferred.scenes[0]?.kind, "split_media_start");
	assert.equal(inferred.scenes[0]?.values.TITLE, "Ship faster");
});

test("infer copies merge tokens and skips empty edits", () => {
	const empty = inferScenesFromEdit({ timeline: { tracks: [] } });
	assert.equal(empty.confidence, "low");
	assert.deepEqual(empty.scenes, []);
});

test("nearestComponentRatio maps odd sizes onto the catalog", () => {
	assert.equal(nearestComponentRatio("9:16"), "9:16");
	assert.equal(nearestComponentRatio("16:9"), "16:9");
	assert.equal(nearestComponentRatio("21:9"), "16:9");
	assert.equal(nearestComponentRatio("4:3"), "16:9");
	assert.equal(nearestComponentRatio("3:4"), "4:5");
	assert.equal(nearestComponentRatio("1:1"), "1:1");
});

test("planAdaptTargets fills empty slots and skips filled or unchecked", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_a", "16:9": "", "1:1": "tpl_sq" },
				ratioSync: { "1:1": { autoUpdate: false } },
			},
		],
		selectedGroupId: "g1",
	});
	const group = config.groups![0]!;
	const fill = planAdaptTargets(config, group, { mode: "fill-missing" });
	assert.deepEqual(
		fill.map((t) => t.ratio),
		["16:9"],
	);
	assert.equal(fill[0]?.existingId, "");
	assert.equal(firstAssignedSource(group)?.templateId, "tpl_a");
	const stale = planAdaptTargets(
		normalizeBulkGenerate({
			groups: [
				{
					id: "g1",
					name: "Hook",
					templatesByRatio: { "16:9": "" },
				},
			],
		}),
		normalizeBulkGenerate({
			groups: [
				{
					id: "g1",
					name: "Hook",
					templatesByRatio: { "16:9": "" },
				},
			],
		}).groups![0]!,
		{
			mode: "make",
			ratio: "16:9",
			fromRatio: "9:16",
			sourceTemplateId: "tpl_ui",
		},
	);
	assert.equal(stale[0]?.ratio, "16:9");
	assert.equal(stale[0]?.fromRatio, "9:16");

	const make = planAdaptTargets(config, group, {
		mode: "make",
		ratio: "16:9",
		fromRatio: "9:16",
	});
	assert.equal(make[0]?.ratio, "16:9");

	const skipFilled = planAdaptTargets(config, group, {
		mode: "make",
		ratio: "1:1",
	});
	assert.deepEqual(skipFilled, []);

	const recomposed = planAdaptTargets(
		config,
		{
			...group,
			ratioSync: {
				"9:16": { autoUpdate: true },
				"1:1": { autoUpdate: false },
				"16:9": { autoUpdate: true },
			},
			templatesByRatio: { "9:16": "tpl_a", "16:9": "tpl_w", "1:1": "tpl_sq" },
		},
		{ mode: "recompose-from", fromRatio: "9:16", skipRatio: "9:16" },
	);
	assert.deepEqual(
		recomposed.map((t) => t.ratio),
		["16:9"],
	);
	assert.equal(recomposed[0]?.existingId, "tpl_w");
});

test("recompose PATCHes the same sibling id", () => {
	const group = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "Hook",
				templatesByRatio: { "9:16": "tpl_a", "16:9": "tpl_w" },
			},
		],
	}).groups![0]!;
	const next = applyAdaptToGroup(group, {
		scenes: [{ kind: "title", values: { TITLE: "Hi" } }],
		templatesByRatio: { "16:9": "tpl_w" },
		enableAutoUpdate: ["16:9"],
	});
	assert.equal(next.templatesByRatio["16:9"], "tpl_w");
	assert.equal(next.templatesByRatio["9:16"], "tpl_a");
	assert.equal(next.ratioSync?.["16:9"]?.autoUpdate, true);
	assert.equal(next.componentScenes?.[0]?.kind, "title");
});

test("idea groups without scenes are not auto-adapted", () => {
	const id = ideaTemplateGroupId("file_a", 12, 40);
	const group = normalizeBulkGenerate({
		groups: [
			{
				id,
				name: "The hook",
				templatesByRatio: { "9:16": "tpl_wrap", "16:9": "" },
			},
		],
	}).groups![0]!;
	assert.equal(shouldSkipGroupAdapt(group), true);
	const config = normalizeBulkGenerate({ groups: [group], selectedGroupId: id });
	assert.deepEqual(planAdaptTargets(config, group, { mode: "fill-missing" }), []);
	assert.deepEqual(
		planAdaptTargets(config, group, {
			mode: "fill-missing",
			sourceTemplateId: "tpl_wrap",
		}),
		[],
	);
	assert.equal(
		shouldSkipGroupAdapt({
			...group,
			componentScenes: [{ kind: "footage", values: { CLIP_SRC: "{{ CLIP_SRC }}" } }],
		}),
		false,
	);
});

test("setGroupRatioAutoUpdate and copy caption/presenter overlays", () => {
	const group = normalizeBulkGenerate({
		groups: [{ id: "g1", name: "Hook", templatesByRatio: { "9:16": "a" } }],
	}).groups![0]!;
	const flagged = setGroupRatioAutoUpdate(group, "9:16", true);
	assert.equal(flagged.ratioSync?.["9:16"]?.autoUpdate, true);

	const source = {
		timeline: {
			tracks: [
				{
					clips: [
						{
							id: "presenter-overlay-0",
							start: 0,
							length: 5,
							asset: { type: "video", src: "{{ PRESENTER_OVERLAY }}" },
						},
					],
				},
				{
					clips: [
						{
							start: 0,
							length: 5,
							asset: { type: "caption", text: "hello" },
						},
					],
				},
			],
		},
		merge: [{ find: "{{ PRESENTER_OVERLAY }}", replace: "" }],
	};
	const composed = {
		timeline: { tracks: [{ clips: [{ start: 0, length: 4, asset: { type: "text", text: "Hi" } }] }] },
		merge: [],
	};
	const next = copyCaptionAndPresenterTracks(source, composed);
	const tracks = (next.timeline as { tracks: Array<{ clips: unknown[] }> }).tracks;
	assert.ok(tracks.length >= 2);
	const merge = next.merge as Array<{ find?: string }>;
	assert.ok(merge.some((m) => String(m.find).includes("PRESENTER")));
});

test("blank and clone helpers size custom ratios", async () => {
	const { blankEditForRatio, cloneEditToRatio, canvasSizeForRatio } =
		await import("../lib/template/components/adapt-ratio");
	const blank = blankEditForRatio("2:3", "Blank 2:3", "1080p");
	const size = (blank.output as { size: { width: number; height: number } }).size;
	assert.equal(size.width > 0, true);
	assert.equal(size.height > 0, true);
	assert.equal(Math.abs(size.width / size.height - 2 / 3) < 0.02, true);
	const cloned = cloneEditToRatio(
		{
			timeline: { tracks: [{ clips: [] }] },
			output: { format: "mp4", size: { width: 1080, height: 1920 } },
		},
		"16:9",
		"1080p",
	);
	const clonedSize = (cloned.output as { size: { width: number; height: number } })
		.size;
	assert.equal(clonedSize.width > clonedSize.height, true);
	const auto = canvasSizeForRatio("2:3", "auto");
	assert.equal(auto.width > 0 && auto.height > 0, true);
});

test("fill-missing without a source still plans empty slots", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "g1",
				name: "Hook",
				templatesByRatio: { "9:16": "", "16:9": "" },
			},
		],
	});
	const fill = planAdaptTargets(config, config.groups![0]!, {
		mode: "fill-missing",
	});
	assert.deepEqual(
		fill.map((t) => t.ratio).sort(),
		["16:9", "9:16"],
	);
	assert.equal(fill.every((t) => !t.enableAutoUpdate), true);
});

test("a graphic scene keeps its MotionSpec across ratios and gets ratio-aware rests", async () => {
	const { compileScenes, flattenScenes } = await import("../lib/template/components");
	const scenes = [
		{
			kind: "floating_clip",
			values: { MEDIA: "https://example.test/a.jpg" },
			motion: { MOTION: { enter: "drop", rest: "pip-bl" } },
		},
	];
	const zones: Record<string, { x: number; y: number; w: number; h: number }> = {};
	for (const ratio of ["9:16", "16:9"] as const) {
		const atomic = await flattenScenes(scenes as never, ratio);
		const compiled = compileScenes(atomic, ratio, {});
		const media = compiled.scenes[0]?.clips.find((c) => c.kind === "media" || c.kind === "video");
		assert.ok(media, `${ratio}: the media piece is compiled`);
		assert.equal(media?.motion?.enter, "drop", `${ratio}: the knob rides along`);
		assert.equal(media?.motion?.rest, "pip-bl");
		if (media) zones[ratio] = media.zone;
	}
	// The same rest lands in a different box per ratio: the recipe, not the
	// clone, decides where pip-bl is on a landscape canvas.
	assert.notDeepEqual(zones["9:16"], zones["16:9"]);
	assert.ok((zones["16:9"]?.w ?? 1) < (zones["9:16"]?.w ?? 0), "landscape pip is narrower as a fraction of width");
});

test("buildAdaptedEdit carries the pipeline Look onto the adapted size's graphics", async () => {
	const { buildAdaptedEdit, deckLookOf } = await import("../lib/template/components/adapt-ratio");
	assert.equal(deckLookOf({ look: "punchy" }), "punchy");
	assert.equal(deckLookOf({ look: "neon" }), undefined);
	assert.equal(deckLookOf(null), undefined);
	const scenes = [{ kind: "floating_clip", values: { MEDIA: "https://example.test/a.jpg" } }];
	const specOf = async (deckLook?: "punchy") => {
		const edit = (await buildAdaptedEdit({ scenes: scenes as never, ratio: "16:9", ...(deckLook ? { deckLook } : {}) })) as {
			timeline: { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
		};
		const media = edit.timeline.tracks.flatMap((t) => t.clips).find((c) => (c.asset as { type: string }).type === "image");
		return (media?.openreelMotion as { spec?: { enter?: string; speed?: string } } | undefined)?.spec;
	};
	const punchy = await specOf("punchy");
	const plain = await specOf();
	// The kind keeps the knobs that define it (a floating clip flies in from the
	// left in every Look); the Look decides the ones it leaves open, like speed.
	assert.equal(punchy?.enter, "fly-left");
	assert.equal(punchy?.speed, "fast", "punchy is fast");
	assert.notEqual(plain?.speed, "fast", "without a Look the clean timing stands");
});
