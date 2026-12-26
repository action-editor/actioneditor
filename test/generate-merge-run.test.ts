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
import { readClipMergeKey, withClipMergeKey } from "../lib/clip/merge";
import { normalizeMergeData } from "../lib/bulk-generate/merge-data";
import { withClipTiming } from "../lib/clip/timing";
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
