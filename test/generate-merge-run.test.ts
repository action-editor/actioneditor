import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	MissingRatioTemplateError,
	expandGenerateJobs,
	mergeLikedClipsWithRows,
	ensureFootageSlot,
	resolveJobClip,
	runMergeGenerate,
	type GenerateLikedClip,
} from "../lib/bulk-generate/run-merge";
import { applyRowToEdit, readClipMergeKey, withClipMergeKey } from "../lib/clip/merge";
import { applyForkFallbacks } from "../lib/bulk-generate/fork-row";
import { mergeFallback } from "../lib/bulk-generate/merge-keys";
import { compiledToEdit } from "../lib/template/components/build-edit";
import { compileScenes } from "../lib/template/components/recipes";
import { shotstackToOpenReel } from "../lib/template/converter";
import { normalizeMergeData } from "../lib/bulk-generate/merge-data";
import { readCaptionMeta, writeCaptionMeta } from "../lib/caption/srt";
import { readClipTiming, withClipTiming } from "../lib/clip/timing";
import { OPENREEL_EXT_MERGE_KEY, serializeExtensions } from "../lib/editor/extensions";
import {
	assignedRatios,
	missingRatioTemplates,
	type BulkGenerateConfig,
} from "../lib/bulk-generate/types";

const RATIOS = [
	{ id: "9:16", width: 1080, height: 1920 },
	{ id: "16:9", width: 1920, height: 1080 },
];

const CLIPS: GenerateLikedClip[] = [
	{ id: "c1", sourceUrl: "https://cdn.test/a.mp4", startSec: 0, endSec: 10, title: "Clip A" },
	{ id: "c2", sourceUrl: "https://cdn.test/b.mp4", startSec: 5, endSec: 20, title: "Clip B" },
	{ id: "c3", sourceUrl: "https://cdn.test/c.mp4", startSec: 0, endSec: 8, title: "Clip C" },
];

/* ── job expansion ────────────────────────────────────────────────── */

test("one job per non-ignored row, in table order", () => {
	const data = normalizeMergeData({
		rows: [
			{ id: "a", values: { FIRST_NAME: "Jane" } },
			{ id: "b", values: { FIRST_NAME: "Omar" }, ignored: true },
			{ id: "c", values: { TITLE: "Launch day" } },
		],
	});
	const jobs = expandGenerateJobs(data, { expand: "rows" }, CLIPS);
	assert.deepEqual(
		jobs.map((j) => j.row.id),
		["a", "c"],
	);
	// Queue title: first non-empty of TITLE, FIRST_NAME, then the row number.
	assert.deepEqual(
		jobs.map((j) => j.label),
		["Jane", "Launch day"],
	);
});

test("an empty table with no clips is still one fallback job", () => {
	const jobs = expandGenerateJobs({ rows: [] }, { expand: "rows" }, []);
	assert.equal(jobs.length, 1);
	assert.equal(jobs[0]?.row.values && Object.keys(jobs[0].row.values).length, 0);
});

test("liked clips alone are a run when the table is empty", () => {
	const jobs = expandGenerateJobs({ rows: [] }, { expand: "rows" }, CLIPS);
	assert.equal(jobs.length, 3);
	assert.deepEqual(
		jobs.map((j) => j.clip?.id),
		["c1", "c2", "c3"],
	);
});

test("clips×rows with no rows is still one video per clip", () => {
	const jobs = expandGenerateJobs({ rows: [] }, { expand: "clips×rows" }, CLIPS);
	assert.equal(jobs.length, 3);
	assert.deepEqual(
		jobs.map((j) => j.clip?.id),
		["c1", "c2", "c3"],
	);
});

test("multiplying runs clip 1 against every row, then clip 2", () => {
	const data = normalizeMergeData({
		rows: [
			{ id: "a", values: { FIRST_NAME: "Jane" } },
			{ id: "b", values: { FIRST_NAME: "Omar" } },
		],
	});
	const jobs = expandGenerateJobs(
		data,
		{ expand: "clips×rows", clipIds: ["c1", "c2"] },
		CLIPS,
	);
	assert.deepEqual(
		jobs.map((j) => `${j.clip?.id}/${j.row.id}`),
		["c1/a", "c1/b", "c2/a", "c2/b"],
	);
});

/* ── clip matching, first hit wins ────────────────────────────────── */

test("a pasted URL in the cell beats every clip-matching rule", () => {
	const data = normalizeMergeData({
		rows: [{ id: "a", values: { CLIP_SRC: "https://cdn.test/pasted.mp4" } }],
	});
	const [job] = expandGenerateJobs(data, {}, CLIPS);
	assert.equal(
		resolveJobClip(job, "CLIP_SRC", { defaultClipId: "c3" }, CLIPS),
		null,
	);
});

test("a per-row selector beats a cell index and the pinned default", () => {
	const data = normalizeMergeData({
		rows: [{ id: "a", values: { CLIP_SRC: "3" }, clipBindings: { CLIP_SRC: "c2" } }],
	});
	const [job] = expandGenerateJobs(data, {}, CLIPS);
	assert.equal(
		resolveJobClip(job, "CLIP_SRC", { defaultClipId: "c3" }, CLIPS)?.id,
		"c2",
	);
});

test("a clip number in the cell is 1-based into the liked-clip list", () => {
	const data = normalizeMergeData({ rows: [{ id: "a", values: { CLIP_SRC: "3" } }] });
	const [job] = expandGenerateJobs(data, {}, CLIPS);
	assert.equal(resolveJobClip(job, "CLIP_SRC", {}, CLIPS)?.id, "c3");

	const prefixed = normalizeMergeData({
		rows: [{ id: "a", values: { CLIP_SRC: "CLIP:2" } }],
	});
	assert.equal(
		resolveJobClip(expandGenerateJobs(prefixed, {}, CLIPS)[0], "CLIP_SRC", {}, CLIPS)?.id,
		"c2",
	);
});

test("a persisted clip idea is enough when the liked-clip palette is empty", () => {
	const data = normalizeMergeData({
		rows: [
			{
				id: "a",
				values: {},
				clipBindings: { CLIP_SRC: "idea-1" },
				clipIdeas: {
					CLIP_SRC: {
						id: "idea-1",
						title: "Auto-detected clip",
						text: "Welcome everyone",
						startSec: 10,
						endSec: 26.3,
					},
				},
			},
		],
	});
	const [job] = expandGenerateJobs(data, {}, []);
	assert.match(job.label, /Auto-detected clip/);
	const resolved = resolveJobClip(job, "CLIP_SRC", {}, []);
	assert.equal(resolved?.id, "idea-1");
	assert.equal(resolved?.startSec, 10);
	assert.equal(resolved?.endSec, 26.3);
	assert.equal(resolved?.sourceUrl, undefined);
});

test("row snapshots fill in clip ideas the live palette does not have yet", () => {
	const data = normalizeMergeData({
		rows: [
			{
				id: "a",
				values: {},
				clipIdeas: {
					CLIP_SRC: {
						id: "idea-1",
						title: "Hook",
						startSec: 0,
						endSec: 8,
						sourceUrl: "https://cdn.test/parent.mp4",
					},
				},
			},
		],
	});
	const merged = mergeLikedClipsWithRows([], data);
	assert.equal(merged.length, 1);
	assert.equal(merged[0].sourceUrl, "https://cdn.test/parent.mp4");
});

test("the pinned default fills a row that resolved nothing else", () => {
	const data = normalizeMergeData({ rows: [{ id: "a", values: {} }] });
	const [job] = expandGenerateJobs(data, {}, CLIPS);
	assert.equal(
		resolveJobClip(job, "CLIP_SRC", { defaultClipId: "c1" }, CLIPS)?.id,
		"c1",
	);
	// Nothing pinned and nothing in the cell means the template's fallback runs.
	assert.equal(resolveJobClip(job, "CLIP_SRC", {}, CLIPS), null);
});

/* ── run order and timing resolution ──────────────────────────────── */

function stubFetch(edits: Record<string, unknown>) {
	const created: Array<{ name: string; edit: Record<string, unknown>; kind?: string; parentTemplateId?: string }> = [];
	let seq = 0;
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const url = String(input);
		if (!init || init.method !== "POST") {
			const id = url.split("?")[0].split("/").pop() ?? "";
			const edit = edits[id];
			if (!edit) return { ok: false, status: 404, json: async () => ({}) } as never;
			return { ok: true, status: 200, json: async () => ({ edit }) } as never;
		}
		const body = JSON.parse(String(init.body));
		created.push({
			name: body.name,
			edit: body.edit,
			kind: body.kind,
			parentTemplateId: body.parentTemplateId,
		});
		seq += 1;
		return { ok: true, status: 200, json: async () => ({ id: `out${seq}` }) } as never;
	}) as typeof fetch;
	return { created, restore: () => { globalThis.fetch = original; } };
}

const CONTEXT = { templatesApiBase: "/api/t", templatesApiQuery: "e=1" };

function elasticTemplate(label: string) {
	return {
		output: { size: { width: 1080, height: 1920 } },
		merge: [
			{ find: "HEADLINE", replace: "Big news" },
			{ find: "CLIP_SRC", replace: "https://cdn.test/fallback.mp4" },
		],
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "image", src: `https://cdn.test/${label}-intro.png` }, start: 0, length: 5 },
						withClipTiming(
							{ asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 5, length: 4 },
							{ length: "source", anchor: "start" },
							"src",
						),
						withClipTiming(
							{ asset: { type: "image", src: `https://cdn.test/${label}-cta.png` }, start: 0, length: 5 },
							{ length: "fixed", anchor: "end", fromEndSec: 5 },
							"outro",
						),
					],
				},
			],
		},
	};
}

test("generate finishes every size of one video before the next", async () => {
	const { created, restore } = stubFetch({
		t916: elasticTemplate("v"),
		t169: elasticTemplate("h"),
	});
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916", "16:9": "t169" },
			ratios: RATIOS,
			mergeData: normalizeMergeData({
				rows: [
					{ id: "a", values: { FIRST_NAME: "Jane" } },
					{ id: "b", values: { FIRST_NAME: "Omar" } },
				],
			}),
			baseName: "Camp",
		});
		assert.deepEqual(result.errors, []);
		assert.equal(result.jobCount, 2);
		// Not "all rows at 9:16, then all rows at 16:9".
		assert.deepEqual(created.map((c) => c.name), [
			"Camp — Jane — 9:16",
			"Camp — Jane — 16:9",
			"Camp — Omar — 9:16",
			"Camp — Omar — 16:9",
		]);
	} finally {
		restore();
	}
});

test("each size is created at that ratio's pixels, not the template's", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v"), t169: elasticTemplate("h") });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916", "16:9": "t169" },
			ratios: RATIOS,
			mergeData: normalizeMergeData({ rows: [{ id: "a", values: {} }] }),
			baseName: "Camp",
			measureDuration: async () => 30,
		});
		const sizes = created.map(
			(c) => (c.edit.output as { size: { width: number; height: number } }).size,
		);
		assert.deepEqual(sizes, [
			{ width: 1080, height: 1920 },
			{ width: 1920, height: 1080 },
		]);
	} finally {
		restore();
	}
});

test("timing resolves against the row's footage, and blanks keep fallbacks", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [{ id: "a", values: { CLIP_SRC: "https://cdn.test/row.mp4", HEADLINE: "" } }],
			}),
			baseName: "Camp",
			measureDuration: async (url) => (url === "https://cdn.test/row.mp4" ? 30 : 4),
		});

		const edit = created[0].edit as {
			merge: Array<{ find: string; replace: string }>;
			timeline: { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
		};
		const clips = edit.timeline.tracks[0].clips;
		// 5s intro + 30s footage + a 5s outro glued to the tail = 40s.
		assert.deepEqual([clips[0].start, clips[0].length], [0, 5]);
		assert.deepEqual([clips[1].start, clips[1].length], [5, 30]);
		assert.deepEqual([clips[2].start, clips[2].length], [35, 5]);
		// The row left HEADLINE blank, so the authored copy survives.
		assert.equal(edit.merge.find((m) => m.find === "HEADLINE")?.replace, "Big news");
		assert.equal(
			edit.merge.find((m) => m.find === "CLIP_SRC")?.replace,
			"https://cdn.test/row.mp4",
		);
	} finally {
		restore();
	}
});

/** A template as the publish guide has an AI app make it: footage bound to CLIP_SRC with a title over it. */
function footageTemplate(trims: number[] = [1.5]) {
	let at = 0;
	return {
		output: { size: { width: 1080, height: 1920 } },
		merge: [{ find: "CLIP_SRC", replace: "https://cdn.test/fallback.mp4" }],
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "text", text: "Watch this" }, start: 0, length: 4 }] },
				{
					clips: trims.map((trim, i) => {
						const clip = withClipTiming(
							{ asset: { type: "video", src: "{{ CLIP_SRC }}", ...(trim ? { trim } : {}) }, start: at, length: 5 },
							{ length: "source", anchor: "start" },
							`footage-${i}`,
						);
						at += 5;
						return clip;
					}),
				},
			],
		},
	};
}

async function footageOf(template: unknown, cell: string): Promise<Array<{ start: number; length: number; trim: number | undefined }>> {
	const { created, restore } = stubFetch({ t916: template });
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({ rows: [{ id: "a", values: { CLIP_SRC: cell, HEADLINE: "x" } }] }),
			baseName: "Camp",
			measureDuration: async (url) => (url === "https://cdn.test/row.mp4" ? 12 : 8),
		});
		assert.deepEqual(result.errors, []);
		const edit = created[0].edit as { timeline: { tracks: Array<{ clips: Array<{ start: number; length: number; asset: { trim?: number } }> }> } };
		return edit.timeline.tracks[1].clips.map((c) => ({ start: c.start, length: c.length, trim: c.asset.trim }));
	} finally {
		restore();
	}
}

test("a row's clip plays from its first second, under the title, whatever the template's own clip started at", async () => {
	assert.deepEqual(await footageOf(footageTemplate(), "https://cdn.test/row.mp4"), [{ start: 0, length: 12, trim: undefined }]);
});

test("a row without a clip, or with the template's own, keeps the template's in-point, and stops where the file does", async () => {
	for (const cell of ["", "https://cdn.test/fallback.mp4"]) {
		assert.deepEqual(await footageOf(footageTemplate(), cell), [{ start: 0, length: 6.5, trim: 1.5 }], cell || "blank");
	}
});

test("two cuts of one clip keep the time between them", async () => {
	const cuts = await footageOf(footageTemplate([1.5, 6.5]), "https://cdn.test/row.mp4");
	assert.deepEqual(cuts.map((c) => c.trim), [undefined, 5]);
	assert.deepEqual(cuts.map((c) => c.length), [12, 7]);
});

test("a template with no CLIP_SRC still plays the liked clip", async () => {
	const plain = {
		output: { size: { width: 1080, height: 1920 } },
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset: { type: "video", src: "https://cdn.test/authored.mp4" },
							start: 0,
							length: 5,
						},
					],
				},
			],
		},
	};
	const { created, restore } = stubFetch({ t916: plain });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: { rows: [] },
			likedClips: [CLIPS[0]],
			baseName: "Camp",
			measureDuration: async () => 10,
		});
		const edit = created[0].edit as {
			merge: Array<{ find: string; replace: string }>;
			timeline: { tracks: Array<{ clips: Array<{ asset: { src: string } }> }> };
		};
		assert.equal(
			edit.merge.find((m) => m.find === "CLIP_SRC")?.replace,
			CLIPS[0].sourceUrl,
		);
		assert.equal(
			edit.timeline.tracks[0].clips[0].asset.src,
			"{{ CLIP_SRC }}",
		);
	} finally {
		restore();
	}
});

test("a clip idea without a parent URL fails that job instead of inventing footage", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{
						id: "a",
						values: {},
						clipBindings: { CLIP_SRC: "idea-1" },
						clipIdeas: {
							CLIP_SRC: {
								id: "idea-1",
								title: "Hook",
								startSec: 10,
								endSec: 26,
							},
						},
					},
				],
			}),
			baseName: "Camp",
		});
		assert.equal(created.length, 0);
		assert.equal(result.errors.length, 1);
		assert.match(result.errors[0].message, /parent video/);
	} finally {
		restore();
	}
});

test("generate trims the parent source for a clip idea that has no clip file", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		const reframes: Array<{ sourceUrl: string; startSec: number; endSec: number }> = [];
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{
						id: "a",
						values: {},
						clipBindings: { CLIP_SRC: "idea-1" },
						clipIdeas: {
							CLIP_SRC: {
								id: "idea-1",
								title: "Hook",
								startSec: 10,
								endSec: 26.3,
								sourceUrl: "https://cdn.test/webinar.mp4",
							},
						},
					},
				],
			}),
			baseName: "Camp",
			measureDuration: async () => 16.3,
			reframeClip: async ({ sourceUrl, startSec, endSec }) => {
				reframes.push({ sourceUrl, startSec, endSec });
				return {
					urlsByRatio: { "9:16": "https://cdn.test/hook-916.mp4" },
					durationSec: endSec - startSec,
				};
			},
		});
		assert.deepEqual(reframes, [
			{
				sourceUrl: "https://cdn.test/webinar.mp4",
				startSec: 10,
				endSec: 26.3,
			},
		]);
		const edit = created[0].edit as {
			merge: Array<{ find: string; replace: string }>;
		};
		assert.equal(
			edit.merge.find((m) => m.find === "CLIP_SRC")?.replace,
			"https://cdn.test/hook-916.mp4",
		);
	} finally {
		restore();
	}
});

test("an unreadable row clip keeps the template default", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [{ id: "a", values: { CLIP_SRC: "https://cdn.test/dead.mp4" } }],
			}),
			baseName: "Camp",
			measureDuration: async (url) =>
				url === "https://cdn.test/dead.mp4" ? undefined : 4,
		});

		const edit = created[0].edit as {
			merge: Array<{ find: string; replace: string }>;
		};
		assert.equal(
			edit.merge.find((m) => m.find === "CLIP_SRC")?.replace,
			"https://cdn.test/fallback.mp4",
			"a dead cell must not paint over the authored fallback",
		);
	} finally {
		restore();
	}
});

test("a target ratio with no template is an error, never a silent reframe", async () => {
	const { restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		await assert.rejects(
			runMergeGenerate({
				context: CONTEXT,
				templatesByRatio: { "9:16": "t916" },
				ratios: RATIOS,
				mergeData: normalizeMergeData({ rows: [{ id: "a", values: {} }] }),
				baseName: "Camp",
			}),
			(err: unknown) => {
				assert.ok(err instanceof MissingRatioTemplateError);
				assert.deepEqual(err.ratios, ["16:9"]);
				assert.match(err.message, /Assign a template for 16:9/);
				return true;
			},
		);
	} finally {
		restore();
	}
});

test("one failing size fails that output, not the batch", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			// The 16:9 id points at nothing, so loading its edit throws.
			templatesByRatio: { "9:16": "t916", "16:9": "missing" },
			ratios: RATIOS,
			mergeData: normalizeMergeData({ rows: [{ id: "a", values: {} }, { id: "b", values: {} }] }),
			baseName: "Camp",
		});
		assert.equal(created.length, 2, "both 9:16 outputs still got made");
		assert.equal(result.errors.length, 2);
		assert.match(result.errors[0].message, /could not be loaded/);
	} finally {
		restore();
	}
});

test("jobRange slices the job list, not the raw rows", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{ id: "a", values: { FIRST_NAME: "Jane" } },
					{ id: "b", values: { FIRST_NAME: "Omar" }, ignored: true },
					{ id: "c", values: { FIRST_NAME: "Sam" } },
				],
			}),
			baseName: "Camp",
			// Job 2 is Sam: ignored rows are not jobs at all.
			jobRange: { from: 2, to: 2 },
		});
		assert.deepEqual(created.map((c) => c.name), ["Camp — Sam — 9:16"]);
	} finally {
		restore();
	}
});

/* ── config helpers ───────────────────────────────────────────────── */

test("missingRatioTemplates and assignedRatios follow the selected group, not pipeline targetRatios", () => {
	const config: BulkGenerateConfig = {
		templatesByRatio: { "16:9": "b", "9:16": "a" },
		reframe: { enabled: true, targetRatios: ["9:16", "16:9", "1:1"] } as never,
	};
	assert.deepEqual(missingRatioTemplates(config), []);
	assert.deepEqual(assignedRatios(config), [
		{ ratioId: "16:9", templateId: "b" },
		{ ratioId: "9:16", templateId: "a" },
	]);
});

/* ── the planner is gone ──────────────────────────────────────────── */

test("no planner component survives for the Generate tab or the worker to mount", () => {
	for (const file of [
		"packages/actioneditor-editor/editor/BulkGeneratePlanner.tsx",
		"packages/actioneditor-editor/editor/VerticalPlanner.tsx",
	]) {
		assert.equal(
			existsSync(join(process.cwd(), file)),
			false,
			`${file} still exists — the Generate tab has one path now`,
		);
	}

	// And nothing reaches for them, so a stale import cannot resurrect the old
	// timeline behind a banner.
	for (const file of [
		"packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx",
		"app/(embeds)/worker/worker-planner-mount.tsx",
		"packages/actioneditor-editor/editor/BulkGenerateSection.tsx",
	]) {
		const src = readFileSync(join(process.cwd(), file), "utf8");
		assert.equal(
			/BulkGeneratePlanner|VerticalPlanner/.test(src),
			false,
			`${file} still references the retired planner`,
		);
	}
});

test("a row with unfinished AI hops still renders the authored template", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{ id: "a", values: { AI_PROMPT: "Walk across the kitchen" } },
					{ id: "b", values: { FIRST_NAME: "Omar" } },
				],
			}),
			baseName: "Camp",
		});
		assert.equal(result.errors.length, 0);
		assert.equal(created.length, 2);
		assert.deepEqual(
			created.map((c) => c.name),
			["Camp — row 1 — 9:16", "Camp — Omar — 9:16"],
		);
	} finally {
		restore();
	}
});

test("ready hops skip prepareRowAi and expand onto CLIP_SRC", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	let prepared = 0;
	try {
		const { hashMergeAiSpec, resolveMergeAiSpec } = await import(
			"../lib/bulk-generate/merge-ai-spec"
		);
		const draft = normalizeMergeData({
			rows: [
				{
					id: "a",
					values: { AI_PROMPT: "Walk", AI_IMAGE: "https://cdn.test/s.jpg" },
				},
			],
		});
		const spec = resolveMergeAiSpec(draft.rows[0]);
		assert.ok(spec);
		draft.rows[0].aiContent = {
			specHash: hashMergeAiSpec(spec),
			status: "ready",
			hops: [
				{ url: "https://cdn.test/h0.mp4", durationSec: 4, status: "done" },
				{ url: "https://cdn.test/h1.mp4", durationSec: 5, status: "done" },
			],
		};
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: draft,
			baseName: "Camp",
			measureDuration: async (url) =>
				url.includes("h0") ? 4 : url.includes("h1") ? 5 : 4,
			prepareRowAi: async (row) => {
				prepared += 1;
				return row;
			},
		});
		assert.deepEqual(result.errors, []);
		assert.equal(prepared, 0);
		const clips = (
			created[0].edit as {
				timeline: {
					tracks: Array<{
						clips: Array<{
							asset: { src: string };
							start: number;
							length: number;
						}>;
					}>;
				};
			}
		).timeline.tracks[0].clips;
		const videos = clips.filter((c) =>
			typeof c.asset?.src === "string" && c.asset.src.includes("/h"),
		);
		assert.equal(videos.length, 2);
		assert.equal(videos[0].asset.src, "https://cdn.test/h0.mp4");
		assert.equal(videos[1].asset.src, "https://cdn.test/h1.mp4");
		// After the 5 s intro, one straight after the other: there was black between them.
		assert.deepEqual(videos.map((v) => [v.start, v.length]), [[5, 4], [9, 5]]);
	} finally {
		restore();
	}
});

/** What Generate makes of a template for a row with these AI shots, or with this file; each is called by its name and its seconds. */
async function madeFor(template: unknown, { shots = [], file = "" }: { shots?: string[]; file?: string }) {
	const { hashMergeAiSpec, resolveMergeAiSpec } = await import("../lib/bulk-generate/merge-ai-spec");
	const urlOf = (name: string) => `https://cdn.test/${name}.mp4`;
	const secondsOf = (url: string) => Number(/-(\d+)\.mp4$/.exec(url)?.[1] ?? 4);
	const values = file ? { CLIP_SRC: urlOf(file) } : { AI_PROMPT: "Walk", AI_IMAGE: "https://cdn.test/s.jpg" };
	const mergeData = normalizeMergeData({ rows: [{ id: "a", values }] });
	const spec = file ? null : resolveMergeAiSpec(mergeData.rows[0]);
	if (spec) {
		const hops = shots.map(urlOf).map((url) => ({ url, durationSec: secondsOf(url), status: "done" as const }));
		mergeData.rows[0].aiContent = { specHash: hashMergeAiSpec(spec), status: "ready", hops };
	}
	const { created, restore } = stubFetch({ t916: structuredClone(template) });
	try {
		const { errors } = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData,
			baseName: "Camp",
			measureDuration: async (url) => secondsOf(url),
		});
		assert.deepEqual(errors, []);
	} finally {
		restore();
	}
	return created[0].edit as {
		merge: Array<{ find: string; replace: string }>;
		timeline: { tracks: Array<{ clips: Array<{ id?: string; start: number; length: number; asset: { src?: string; text?: string; trim?: number; volume?: number } }> }> };
	};
}

test("a row's own template, saved with the shots of an AI scene, gets the row's in the place of those, and not before them", async () => {
	// An intro, the row's footage, a clip of the author's own after it, a title over each, and an outro with a caption.
	const template = elasticTemplate("v");
	const ownClip = { asset: { type: "video", src: "https://cdn.test/own-3.mp4" }, start: 9, length: 3 };
	template.timeline.tracks[0].clips.splice(2, 0, withClipTiming(ownClip, { length: "source", anchor: "after", afterClipId: "src" }, "own"));
	const title = (text: string, start: number) => ({ asset: { type: "text", text }, start, length: 2 });
	template.timeline.tracks.push({ clips: [title("Over it", 6), title("Over the author's own", 10)] } as never);
	writeCaptionMeta(template, 0, 3, { words: [{ text: "Bye", start: 0, end: 1 }] } as never);
	const videoOf = ({ merge, timeline }: Awaited<ReturnType<typeof madeFor>>) => {
		const plays = merge.find((m) => m.find === "CLIP_SRC")?.replace;
		const fileOf = ({ src, text }: { src?: string; text?: string }) => (src === "{{ CLIP_SRC }}" ? plays : (src ?? text));
		return {
			clips: timeline.tracks.map(({ clips }) => clips.map(({ id, start, length, asset }) => [id, start, length, fileOf(asset)])),
			follows: timeline.tracks.flatMap(({ clips }) => clips.map((clip) => readClipTiming(clip)?.afterClipId)),
			plays,
			caption: timeline.tracks[0].clips.map((_, i) => readCaptionMeta({ merge }, 0, i)?.words?.[0].text),
		};
	};

	const own = await madeFor(template, { shots: ["a-4", "b-5", "c-3"] });
	assert.deepEqual(
		own.timeline.tracks[0].clips.map(({ start, asset }) => [start, asset.src?.split("/").at(-1)]),
		[[0, "v-intro.png"], [5, "a-4.mp4"], [9, "b-5.mp4"], [14, "c-3.mp4"], [17, "own-3.mp4"], [20, "v-cta.png"]],
	);
	// As the editor saves it: the clip the table fills has the token, and the first shot is the fallback.
	own.timeline.tracks[0].clips[1].asset.src = "{{ CLIP_SRC }}";
	for (const row of [
		{ shots: ["a-4", "b-5", "c-3"] },
		{ shots: ["d-4", "e-2", "f-6"] },
		{ shots: ["d-1", "e-2", "f-3", "g-4"] },
		{ shots: ["d-4", "e-5"] },
		{ shots: ["d-8"] },
		{ file: "d-8" },
	]) {
		assert.deepEqual(videoOf(await madeFor(own, row)), videoOf(await madeFor(template, row)), JSON.stringify(row));
	}

	// What was cut off one of them goes with it. A copy put after the outro is a clip of the person's own.
	const { clips } = own.timeline.tracks[0];
	clips.splice(4, 0, { ...clips[3], id: "cut", start: 15, length: 2, asset: { ...clips[3].asset, trim: 1 } });
	clips[3].length = 1;
	clips.push(withClipTiming({ ...clips[2], id: "copy", start: 25 }, null));
	const made = await madeFor(own, { shots: ["d-4", "e-5"] });
	assert.deepEqual(
		made.timeline.tracks.map((track) => track.clips.map(({ asset }) => asset.src?.split("/").at(-1) ?? asset.text)),
		[["v-intro.png", "d-4.mp4", "e-5.mp4", "own-3.mp4", "v-cta.png", "b-5.mp4"], ["Over it", "Over the author's own"]],
	);
});

test("a row's own template keeps the shots it was saved with as somebody left them, until the row has others", async () => {
	const template = elasticTemplate("v");
	const follows = { length: "fixed", anchor: "after", afterClipId: "src" } as const;
	template.timeline.tracks[0].clips.splice(2, 0, withClipTiming({ asset: { type: "image", src: "https://cdn.test/card.png" }, start: 9, length: 2 }, follows, "card"));
	const shots = ["a-4", "b-5", "c-3"];
	const own = await madeFor(template, { shots });
	const { clips } = own.timeline.tracks[0];
	// As the editor saves it: the clip the table fills has the token, and the card comes after that clip, by name.
	const [, first, second, third, card] = clips;
	first.asset.src = "{{ CLIP_SRC }}";
	Object.assign(card, withClipTiming(card, follows));
	const shown = ({ timeline }: { timeline: (typeof own)["timeline"] }) =>
		timeline.tracks[0].clips.map(({ start, length, asset }) => [start, length, asset.src?.split("/").at(-1), asset.volume]);
	assert.deepEqual(shown(own).map(([start]) => start), [0, 5, 9, 14, 17, 19]);
	assert.deepEqual(shown(await madeFor(own, { shots })), shown(own));
	assert.deepEqual(shown(await madeFor(own, {})), shown(own), "the row has no shots at the moment");

	// The second quieter and cut, another file in the place of the third, and a copy of that right behind it.
	Object.assign(second, { length: 3, asset: { ...second.asset, volume: 0.2 } });
	third.asset.src = "https://cdn.test/mine-3.mp4";
	clips.push(withClipTiming({ ...third, id: "copy", start: 17 }, null));
	const scene = { id: "preview-scene-src", mode: "i2v" as const, clipIds: [], segments: [], rowShots: shots.map((name) => `https://cdn.test/${name}.mp4`) };
	own.merge.push({ find: OPENREEL_EXT_MERGE_KEY, replace: serializeExtensions({ v: 1, aiScenes: { [scene.id]: scene } }) });
	assert.deepEqual(shown(await madeFor(own, { shots })), shown(own), "what was done to them");
	const without = structuredClone(own);
	without.timeline.tracks[0].clips.splice(1, 1);
	assert.deepEqual(shown(await madeFor(without, { shots })), shown(without), "without the first of them");
	// It has others now: they play in the place of them all, and the copy, a clip of the person's own, goes on right behind them.
	assert.deepEqual(
		shown(await madeFor(own, { shots: ["d-4", "e-2"] })).map(([start, , file]) => [start, file]),
		[[0, "v-intro.png"], [5, "d-4.mp4"], [9, "e-2.mp4"], [11, "card.png"], [14, "v-cta.png"], [11, "mine-3.mp4"]],
	);

	// A new one has the row's file from the start, and is laid out for it nevertheless: as long as the shot is.
	const fresh = elasticTemplate("v");
	fresh.merge[1].replace = "https://cdn.test/f-7.mp4";
	fresh.timeline.tracks[0].clips.splice(1, 1, { asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 5, length: 4 });
	assert.deepEqual(shown(await madeFor(fresh, { shots: ["f-7"] })).map(([start, length]) => [start, length]), [[0, 5], [5, 7], [12, 5]]);
});

test("invalid AI_STORYLINE JSON skips that row instead of using flat columns", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{
						id: "a",
						values: {
							AI_STORYLINE: "{ not json",
							AI_PROMPT: "Walk across the kitchen",
						},
					},
					{ id: "b", values: { FIRST_NAME: "Omar" } },
				],
			}),
			baseName: "Camp",
			prepareRowAi: async (row) => row,
		});
		assert.equal(created.length, 1);
		assert.equal(created[0].name, "Camp — Omar — 9:16");
		assert.match(result.errors[0].message, /not valid JSON/);
	} finally {
		restore();
	}
});

test("a failed hop still renders the authored template and continues the batch", async () => {
	const { created, restore } = stubFetch({ t916: elasticTemplate("v") });
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{
						id: "a",
						values: { AI_PROMPT: "Walk" },
						aiContent: {
							specHash: "stale",
							status: "error",
							error: "A hop failed; this row's video was skipped",
						},
					},
					{ id: "b", values: { FIRST_NAME: "Omar" } },
				],
			}),
			baseName: "Camp",
			prepareRowAi: async (row) => row,
		});
		assert.equal(result.errors.length, 0);
		assert.equal(created.length, 2);
		assert.ok(created.some((c) => c.name === "Camp — Omar — 9:16"));
	} finally {
		restore();
	}
});

test("generate POSTs kind instance and loads a row fork", async () => {
	const { created, restore } = stubFetch({
		t916: elasticTemplate("v"),
		fork916: elasticTemplate("fork"),
	});
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{
						id: "row-a",
						values: { HEADLINE: "Hi" },
						templatesByRatio: { "9:16": "fork916" },
					},
				],
			}),
			baseName: "Camp",
			pipelineId: "pipe-1",
			groupId: "g1",
		});
		assert.equal(created[0]?.kind, "instance");
		assert.equal(created[0]?.parentTemplateId, "fork916");
	} finally {
		restore();
	}
});

/* ── a template of building blocks nobody has opened ─────────────── */

/** A deck as the composer stores it: words and files on the clips, and their field beside them as a marker alone. */
function composedDeck() {
	const { scenes } = compileScenes(
		[
			{ kind: "title", values: { TITLE: "The template's title", SUBTITLE: "The template's line" } },
			{ kind: "full_bleed", values: { TITLE: "Its picture", MEDIA: "https://cdn.test/authored.png" } },
			{ kind: "footage_title", values: { TITLE: "Its footage", CLIP_SRC: "https://cdn.test/talk.mp4" }, sourceIn: 12 },
		] as never,
		"9:16",
	);
	return compiledToEdit(scenes, "9:16") as never;
}

/** What the editor shows of an edit, by field: the words of a title, the file of a picture or video. */
function shownByField(edit: unknown): Record<string, string> {
	const log = console.log;
	console.log = () => {}; // The converter logs every clip.
	try {
		const project = shotstackToOpenReel(edit as never, { projectName: "t", projectId: "t" }) as any;
		const files = new Map(project.mediaLibrary.items.map((item: any) => [item.id, item.originalUrl]));
		const out: Record<string, string> = {};
		for (const text of Object.values(project._shotstack.textClipData) as any[]) out[text.mergeKey] = text.text;
		for (const clip of project.timeline.tracks.flatMap((t: any) => t.clips)) if (clip.mergeKey) out[clip.mergeKey] = String(files.get(clip.mediaId));
		return out;
	} finally {
		console.log = log;
	}
}

test("each row's words and files reach a template of building blocks that nobody has opened", async () => {
	const { created, restore } = stubFetch({ t916: composedDeck() });
	try {
		const result = await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: normalizeMergeData({
				rows: [
					{ id: "a", values: { S1_TITLE: "First", S1_SUBTITLE: " ", S2_MEDIA: "https://cdn.test/row-a.png", S3_CLIP_SRC: "https://cdn.test/row-a.mp4" } },
					{ id: "b", values: { S1_TITLE: "Second", S1_SUBTITLE: "Its own line" } },
				],
			}),
			baseName: "Camp",
			measureDuration: async () => 30,
		});
		assert.deepEqual(result.errors, []);
		const [a, b] = created.map((c) => shownByField(c.edit));
		assert.equal(a.S1_TITLE, "First");
		assert.equal(a.S1_SUBTITLE, "The template's line", "an empty cell keeps the template's words");
		assert.equal(a.S2_MEDIA, "https://cdn.test/row-a.png");
		assert.equal(a.S3_CLIP_SRC, "https://cdn.test/row-a.mp4");
		assert.equal(a.S2_TITLE, "Its picture", "a field that is no column");
		assert.equal(b.S1_TITLE, "Second");
		assert.equal(b.S1_SUBTITLE, "Its own line");
		assert.equal(b.S2_MEDIA, "https://cdn.test/authored.png");
		assert.equal(b.S3_CLIP_SRC, "https://cdn.test/talk.mp4");
		const footage = (n: number) => (created[n].edit as any).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.asset.type === "video").asset;
		assert.equal(footage(0).trim, undefined, "the row's own file plays from its start");
		assert.equal(footage(1).trim, 12, "the template's footage from where it was cut");
		for (const { edit } of created) {
			const names = (edit.merge as Array<{ find: string }>).map((m) => m.find);
			assert.deepEqual(names, [...new Set(names)]);
			assert.ok(names.every((name) => /^S\d_[A-Z_]+$/.test(name)), `one entry a field: ${names}`);
		}
	} finally {
		restore();
	}
});

test("a row's own template of such a deck opens with the row's words, and the deck itself stays as it was", () => {
	const deck = composedDeck();
	const before = structuredClone(deck);
	const fork = applyForkFallbacks(deck, { s1_title: "The row's title" });
	assert.equal(shownByField(fork).S1_TITLE, "The row's title");
	assert.equal(shownByField(fork).S2_TITLE, "Its picture");
	assert.equal(mergeFallback(fork as never, "S1_TITLE"), "The row's title");
	assert.equal(mergeFallback(deck, "S1_TITLE"), "The template's title", "its name is written with braces there");
	assert.deepEqual(deck, before);
});

test("a caption takes the row's words as they are, and words that already hold a field are left alone", () => {
	const caption = withClipMergeKey({ start: 0, length: 5, asset: { type: "caption", text: "authored" } }, "S1_CAPTIONS");
	const mixed = withClipMergeKey({ start: 0, length: 5, asset: { type: "text", text: "Hi {{ NAME }}" } }, "NAME");
	const unbound = { start: 0, length: 5, asset: { type: "text", text: "Static" } };
	const empty = withClipMergeKey({ start: 0, length: 5, asset: { type: "image" } }, "S1_MEDIA");
	const kept = withClipMergeKey({ start: 0, length: 5, asset: { type: "text", text: "Kept" } }, "S2_TITLE");
	const edit = { timeline: { tracks: [{ clips: [caption, mixed, unbound, empty, kept] }] } };
	applyRowToEdit(edit, { S1_CAPTIONS: "Said in the row", NAME: "Ada", S1_MEDIA: "https://cdn.test/a.png", S2_TITLE: "  " });
	assert.deepEqual(
		edit.timeline.tracks[0].clips.map((c) => (c.asset as { text?: string; src?: string }).text ?? (c.asset as { src?: string }).src),
		["Said in the row", "Hi {{ NAME }}", "Static", "{{ S1_MEDIA }}", "Kept"],
		"the last one's cell is empty, and nothing here says what its field shows by default",
	);
});

test("the generate path never calls the slide combiner", () => {
	// combineTemplatesForRow stacked several templates into one edit per row.
	// One template per ratio means there is nothing to combine, and reaching for
	// it again would quietly reintroduce planner semantics.
	for (const file of [
		"lib/bulk-generate/run-merge.ts",
		"packages/actioneditor-editor/editor/generate/use-generate-run.ts",
		"packages/actioneditor-editor/editor/BulkGenerateSection.tsx",
	]) {
		const src = readFileSync(join(process.cwd(), file), "utf8");
		assert.equal(
			/combineTemplatesForRow|prefetchSlideEdits|runBulkGenerate/.test(
				src.replace(/^\s*\*.*$/gm, ""),
			),
			false,
			`${file} calls the retired slide-stacking engine`,
		);
	}
});

test("a composed deck keeps its own slide clips out of the footage slot", () => {
	const keyed = (key: string, src: string, start: number) =>
		withClipMergeKey({ start, length: 5, asset: { type: "video", src } }, key, key);
	const deck = {
		timeline: {
			tracks: [
				{ clips: [keyed("S1_CLIP_SRC", "https://cdn.test/talk.mp4", 0)] },
				{ clips: [keyed("S4_CLIP_SRC", "https://cdn.test/ai-shot.mp4", 34)] },
			],
		},
	};
	ensureFootageSlot(deck as never);
	assert.equal(deck.timeline.tracks.length, 2);
	assert.equal(readClipMergeKey(deck.timeline.tracks[0].clips[0]), "S1_CLIP_SRC");
	assert.equal(deck.timeline.tracks[0].clips[0].asset.src, "https://cdn.test/talk.mp4");

	const placeholder = {
		timeline: {
			tracks: [
				{ clips: [keyed("S1_TITLE", "", 0)].map((c) => ({ ...c, asset: { type: "text" } })) },
				{ clips: [keyed("S2_CLIP_SRC", "", 5)] },
			],
		},
	};
	ensureFootageSlot(placeholder as never);
	assert.equal(readClipMergeKey(placeholder.timeline.tracks[1].clips[0]), "CLIP_SRC");

	const legacy = {
		timeline: { tracks: [{ clips: [{ start: 0, length: 8, asset: { type: "video", src: "https://cdn.test/old.mp4" } }] }] },
	};
	ensureFootageSlot(legacy as never);
	assert.equal(readClipMergeKey(legacy.timeline.tracks[0].clips[0]), "CLIP_SRC");
});

test("footage added to a template without a video lies behind its text and in front of its Background", () => {
	const text = { clips: [{ id: "title", start: 0, length: 4, asset: { type: "text", text: "Hi" } }] };
	const background = (id: string) => ({ clips: [{ id, start: 0, length: 4, asset: { type: "image", src: `https://cdn.test/${id}.png` }, openreelBackground: { presetId: "p" } }] });
	const order = (tracks: unknown[]) => {
		const edit = { timeline: { tracks: structuredClone(tracks) as Array<{ clips: Array<{ id: string }> }> } };
		ensureFootageSlot(edit as never);
		return edit.timeline.tracks.map((track) => track.clips[0].id);
	};
	assert.deepEqual(order([text, background("bg")]), ["title", "footage", "bg"], "behind the Background nobody would see it");
	assert.deepEqual(order([text, background("bg-1"), background("bg-2")]), ["title", "footage", "bg-1", "bg-2"]);
	assert.deepEqual(order([text]), ["title", "footage"]);
	assert.deepEqual(order([background("bg")]), ["footage", "bg"]);
});

test("a row with no footage renders an unbound template as authored", async () => {
	// ForgeGUI's shape: a background video and text over it. Binding it anyway made
	// the video length: source, which starts after every fixed clip: 0 to 32 s of
	// footage became 32 to 66.55 s, with text on black for the first 32 seconds.
	const authored = {
		output: { size: { width: 1080, height: 1920 } },
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "text", text: "Hello" }, start: 0, length: 32 }] },
				{ clips: [{ asset: { type: "video", src: "https://cdn.test/bg.mp4" }, start: 0, length: 32 }] },
			],
		},
	};
	const { created, restore } = stubFetch({ t916: authored });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: { rows: [] },
			baseName: "Camp",
			measureDuration: async () => 34.55,
		});
		const edit = created[0].edit as any;
		const video = edit.timeline.tracks[1].clips[0];
		assert.equal(video.asset.src, "https://cdn.test/bg.mp4");
		assert.equal(video.start, 0);
		assert.equal(video.length, 32);
		assert.equal(readClipMergeKey(video), null);
		assert.equal((edit.merge ?? []).some((m: { find: string }) => m.find === "CLIP_SRC"), false);
	} finally {
		restore();
	}
});

test("a row's footage lands in an unbound video where it sits, beside other clips", async () => {
	const authored = {
		output: { size: { width: 1080, height: 1920 } },
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "text", text: "Hello" }, start: 0, length: 32 }] },
				{ clips: [{ asset: { type: "video", src: "https://cdn.test/bg.mp4" }, start: 0, length: 32 }] },
			],
		},
	};
	const { created, restore } = stubFetch({ t916: authored });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: { rows: [{ id: "a", values: { CLIP_SRC: "https://cdn.test/row.mp4" } }] },
			baseName: "Camp",
			measureDuration: async () => 60,
		});
		const edit = created[0].edit as any;
		const video = edit.timeline.tracks[1].clips[0];
		assert.equal(video.asset.src, "{{ CLIP_SRC }}");
		assert.equal(video.start, 0, "the opening is not black");
		assert.equal(video.length, 32, "longer footage is trimmed to the authored length");
		assert.equal(
			edit.merge.find((m: { find: string }) => m.find === "CLIP_SRC")?.replace,
			"https://cdn.test/row.mp4",
		);
	} finally {
		restore();
	}
});

test("footage for a template with no video goes behind its clips, as long as they are", async () => {
	const authored = {
		output: { size: { width: 1080, height: 1920 } },
		timeline: { tracks: [{ clips: [{ asset: { type: "text", text: "Hello" }, start: 0, length: 12 }] }] },
	};
	const { created, restore } = stubFetch({ t916: authored });
	try {
		await runMergeGenerate({
			context: CONTEXT,
			templatesByRatio: { "9:16": "t916" },
			ratios: [RATIOS[0]],
			mergeData: { rows: [{ id: "a", values: { CLIP_SRC: "https://cdn.test/row.mp4" } }] },
			baseName: "Camp",
			measureDuration: async () => 60,
		});
		const tracks = (created[0].edit as any).timeline.tracks;
		assert.equal(tracks[0].clips[0].asset.type, "text", "the text stays in front");
		const video = tracks[1].clips[0];
		assert.equal(video.asset.src, "{{ CLIP_SRC }}");
		assert.equal(video.start, 0);
		assert.equal(video.length, 12);
	} finally {
		restore();
	}
});
