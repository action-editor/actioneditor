import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build, type Plugin } from "esbuild";
import { parseMergeTableWrite, writeMergeTable } from "../../lib/bulk-generate/table-write";
import { type BulkGenerateConfig, normalizeBulkGenerate } from "../../lib/bulk-generate/types";
import { HF_STUDIO_RUNTIME_URL } from "../../lib/compute/hf-studio";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Video runs on a machine's page, which opens a pipeline once and then stays open for days. An AI
 * app selects sources, likes clips and imports tables between its runs: each run has to work from
 * the pipeline as it is stored then, leave its table on the pipeline, and say why when it made
 * nothing. The site is played here; the section, the run and its handlers are the real ones.
 */

let bundle: SpecBundle;

/** The renderer the run hands each video to. Everything else in use-generate-run.ts keeps the real one. */
const RENDERER = [
	/load-template-into-store$/,
	/render\/export-strategy$/,
	/render\/probe$/,
	/fonts\/web-fonts$/,
	/media\/hydrate-project-blobs$/,
	/editor\/automation$/,
	/editor\/export-bridge$/,
	/bulk-generate\/reframe-clip$/,
	/services\/ai-recipe-jobs$/,
];
const fakeRenderer: Plugin = {
	name: "fake-renderer",
	setup(b) {
		b.onResolve({ filter: /.*/ }, (args) =>
			args.importer.endsWith(`${path.sep}use-generate-run.ts`) && RENDERER.some((name) => name.test(args.path))
				? { path: path.join(import.meta.dirname, "worker-generate-renderer.ts") }
				: undefined,
		);
	},
};

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "worker-generate-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		loader: { ".css": "text", ".wasm": "empty" },
		logLevel: "silent",
		plugins: [fakeRenderer],
		...specBundleOutput("worker-generate"),
	});
	bundle = specBundle(result.outputFiles);
});

type Idea = { start_sec: number; end_sec: number; title: string; liked?: boolean };
type Source = { fileId: string; provider: string; name: string; url: string };

/** The site as far as a run asks it. `settings` is the pipeline's stored generation_settings. */
interface Site {
	settings: { bulkGenerate: BulkGenerateConfig; selectedFiles: Record<string, Source>; agent?: Record<string, unknown> };
	ideas: Record<string, Idea[]>;
	created: Array<{ name: string; edit: string }>;
	queued: Array<Record<string, unknown>>;
	/** Answer the next PATCH of the pipeline with this status. */
	failSave?: number;
	/** Reads that answer 500, by path. */
	down?: string;
	/** More pipelines of the same person, by id, each with its own settings. */
	others?: Record<string, { name: string; settings: Site["settings"] }>;
	/** How often the pipelines were read. */
	reads?: number;
	/** What was sent to have a cloned voice made on Hugging Face's cards. They have no minutes left here. */
	studio?: Array<Record<string, unknown>>;
}

const TEMPLATE = {
	output: { size: { width: 1080, height: 1920 } },
	merge: [
		{ find: "HEADLINE", replace: "Big news" },
		{ find: "CLIP_SRC", replace: "https://files.test/fallback.mp4" },
	],
	timeline: {
		tracks: [
			{ clips: [{ asset: { type: "text", text: "{{ HEADLINE }}" }, start: 0, length: 10 }] },
			{ clips: [{ asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 0, length: 10 }] },
		],
	},
};

function newSite(): Site {
	return {
		settings: {
			selectedFiles: {},
			agent: { posting: { publish: "review" } },
			bulkGenerate: normalizeBulkGenerate({
				selectedGroupId: "g1",
				groups: [
					{ id: "g1", name: "Shorts", templatesByRatio: { "9:16": "t1" } },
					{ id: "g2", name: "Names", templatesByRatio: { "9:16": "t1" } },
				],
			}),
		},
		ideas: {},
		created: [],
		queued: [],
	};
}

async function openPage(page: Page, site: Site, { empty = false } = {}): Promise<void> {
	await gotoHarness(page);
	if (empty) await page.evaluate(() => void Object.assign(window, { __noPipeline: true }));
	await page.route(`${HARNESS_ORIGIN}/api/**`, async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		const method = request.method();
		const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
		if (site.down === url.pathname && method === "GET") return json({ error: "away" }, 500);
		if (url.pathname === "/api/pipeline-configs") {
			if (method === "PATCH") {
				if (site.failSave) return json({ error: "the database is away" }, site.failSave);
				const write = parseMergeTableWrite((request.postDataJSON() as { mergeTable?: unknown }).mergeTable);
				const next = write && writeMergeTable(site.settings.bulkGenerate, write);
				if (!next) return json({ error: "bad write" }, 400);
				site.settings.bulkGenerate = next;
				return json({ ok: true });
			}
			site.reads = (site.reads ?? 0) + 1;
			const all = { "pipe-1": { name: "Mine", settings: site.settings }, ...site.others };
			return json({
				configs: Object.entries(all).map(([id, { name, settings }]) => ({ id, name, generation_settings: settings, source_kit: { selectedFiles: settings.selectedFiles } })),
			});
		}
		if (url.pathname === "/api/external-transcripts") {
			const ids = (url.searchParams.get("fileIds") ?? "").split(",");
			return json({
				items: Object.fromEntries(ids.filter((id) => site.ideas[id]).map((id) => [id, { clip_analysis_status: "done", clip_analysis_json: site.ideas[id] }])),
			});
		}
		if (url.pathname === "/api/editor/shotstack-templates/t1") return json({ id: "t1", name: "Short", edit: TEMPLATE });
		if (url.pathname === "/api/editor/shotstack-templates" && method === "POST") {
			const body = request.postDataJSON() as { name: string; edit: unknown };
			site.created.push({ name: body.name, edit: JSON.stringify(body.edit) });
			return json({ id: `made-${site.created.length}` });
		}
		if (url.pathname === "/api/pipeline-queue" && method === "POST") {
			site.queued.push(request.postDataJSON() as Record<string, unknown>);
			return json({ item: { id: `queue-${site.queued.length}` } });
		}
		if (url.pathname.startsWith("/api/cloned-voices/")) return json({ voice: { referenceAudioUrl: `${HARNESS_ORIGIN}/ana.wav` } });
		if (url.pathname === "/api/compute/huggingface/studio") {
			(site.studio ??= []).push(request.postDataJSON() as Record<string, unknown>);
			return json({ error: "No graphics-card minutes are left." }, 409);
		}
		return json({ error: "not here" }, 404);
	});
	await addSpecBundle(page, bundle);
	if (!empty) await page.waitForFunction(() => (window as unknown as { __ready: () => boolean }).__ready());
}

type Answer = { result?: Record<string, unknown>; error?: string };
const call = (page: Page, tool: string, args: Record<string, unknown> = {}) =>
	page.evaluate(
		([name, sent]) => (window as unknown as { __call: (t: string, a: unknown) => Promise<Answer> }).__call(name as string, sent),
		[tool, { pipelineId: "pipe-1", ...args }] as const,
	);
const talk: Source = { fileId: "talk", provider: "HighLevel", name: "Talk.mp4", url: "https://files.test/talk.mp4" };

test("a source selected and a clip liked after the page opened are in the next run, and an empty run says what is missing", async ({ page }) => {
	const site = newSite();
	await openPage(page, site);

	const nothing = await call(page, "generate_videos_from_clips");
	expect(nothing.error).toContain("no video or audio file selected as a source");

	// The AI app selects a file; its ideas are there, none liked.
	site.settings.selectedFiles = { talk };
	site.ideas.talk = [
		{ start_sec: 5, end_sec: 15, title: "The opening" },
		{ start_sec: 40, end_sec: 50, title: "The answer" },
	];
	const unliked = await call(page, "generate_videos_from_clips");
	expect(unliked.error).toContain("none of the 2 clip ideas on this pipeline's selected files is liked");
	expect(site.created).toEqual([]);

	site.ideas.talk[1].liked = true;
	const one = await call(page, "generate_videos_from_clips");
	expect(one.error).toBeUndefined();
	expect(one.result).toMatchObject({ ok: true, jobs: 1, count: 1, errors: [] });
	expect(site.created.map((c) => c.name)).toEqual(["Mine — The answer — 9:16"]);
	expect(site.created[0].edit).toContain("https://files.test/talk.mp4");

	// Both liked now, one asked for by its id beside one that is not liked here.
	site.ideas.talk[0].liked = true;
	const chosen = await call(page, "generate_videos_from_clips", { clipIds: ["HighLevel:talk:5000-15000", "HighLevel:gone:1-2"] });
	expect(chosen.result).toMatchObject({ ok: true, jobs: 1, count: 1 });
	expect((chosen.result?.errors as string[]).join()).toContain("HighLevel:gone:1-2 is not a liked clip");
	expect(site.created.map((c) => c.name)).toEqual(["Mine — The answer — 9:16", "Mine — The opening — 9:16"]);

	const wrong = await call(page, "generate_videos_from_clips", { clipIds: ["HighLevel:gone:1-2"] });
	expect(wrong.error).toContain("the chosen clip is not a liked clip on this pipeline's selected files");
	expect(wrong.error).toContain("HighLevel:talk:5000-15000 (The opening)");
	expect(site.queued).toHaveLength(2);
});

test("a page opened for no pipeline opens the one a run is for, then another, and says when one is not there", async ({ page }) => {
	const site = newSite();
	const other = newSite();
	for (const [s, title] of [[site, "Mine first"], [other, "Theirs first"]] as const) {
		s.settings.selectedFiles = { talk };
		s.ideas.talk = [{ start_sec: 5, end_sec: 15, title, liked: true }];
	}
	site.others = { "pipe-2": { name: "Second", settings: other.settings } };
	await openPage(page, site, { empty: true });
	const open = (id: string) => page.evaluate((p) => (window as unknown as { __open: (p: string) => Promise<boolean> }).__open(p), id);
	const run = (pipelineId: string) => call(page, "generate_videos_from_clips", { pipelineId });
	expect((await run("pipe-1")).error).toBe("no handler for generate_videos_from_clips");
	expect(site.reads ?? 0).toBe(0);
	// The page is not loaded again for any of this: a mark on it stays.
	await page.evaluate(() => void Object.assign(window, { __mark: "here" }));

	expect(await open("pipe-1")).toBe(true);
	expect((await run("pipe-1")).result).toMatchObject({ ok: true, count: 1 });
	expect(await open("pipe-2")).toBe(true);
	expect((await run("pipe-2")).result).toMatchObject({ ok: true, count: 1 });
	expect(site.created.map((c) => c.name)).toEqual(["Mine — Mine first — 9:16", "Second — Mine first — 9:16"]);
	expect((await run("pipe-1")).error).toContain("A different pipeline's Generate tab is targeted");

	// One that was deleted, and one that could not be read: the next still opens.
	expect(await open("gone")).toBe(false);
	site.down = "/api/pipeline-configs";
	expect(await open("pipe-1")).toBe(false);
	site.down = undefined;
	expect(await open("pipe-1")).toBe(true);
	expect((await run("pipe-1")).result).toMatchObject({ ok: true, count: 1 });
	expect(await page.evaluate(() => (window as unknown as { __mark?: string }).__mark)).toBe("here");
});

test("a run whose clips cannot be read makes nothing and says so; one that needs none goes on", async ({ page }) => {
	const site = newSite();
	site.settings.selectedFiles = { talk };
	site.ideas.talk = [{ start_sec: 5, end_sec: 15, title: "The opening", liked: true }];
	await openPage(page, site);

	site.down = "/api/external-transcripts";
	for (const [tool, args] of [["generate_run", { mode: "all" }], ["generate_videos_from_clips", { clipIds: ["HighLevel:talk:5000-15000"] }]] as const) {
		const run = await call(page, tool, args);
		expect(run.error).toContain("could not all be read (the server answered 500)");
		expect(run.error).not.toContain("is not a liked clip");
	}
	expect(site.created).toEqual([]);

	// Rows of words show the template's own footage either way.
	site.settings.bulkGenerate = newSite().settings.bulkGenerate;
	const words = await call(page, "generate_videos_from_csv", { csv: "HEADLINE,TITLE\nFor Ana,Ana" });
	expect(words.result).toMatchObject({ ok: true, count: 1 });

	site.down = "/api/pipeline-configs";
	expect((await call(page, "generate_run", { mode: "all" })).error).toContain("settings could not be read (the server answered 500)");
	expect(site.created).toHaveLength(1);
});

test("an imported table is kept on the pipeline, in the group it was made for", async ({ page }) => {
	const site = newSite();
	await openPage(page, site);
	const csv = "HEADLINE,TITLE\nFor Ana,Ana\nFor Ben,Ben";
	const run = await call(page, "generate_videos_from_csv", { csv, groupId: "g2" });
	expect(run.result).toMatchObject({ ok: true, jobs: 2, count: 2, errors: [] });
	expect(site.created.map((c) => c.name)).toEqual(["Mine — Ana — 9:16", "Mine — Ben — 9:16"]);

	const group = (id: string) => site.settings.bulkGenerate.groups?.find((g) => g.id === id);
	expect(group("g2")?.mergeImports?.map((i) => [i.source, i.selected, i.data.rows.length])).toEqual([["csv", true, 2]]);
	expect(group("g1")?.mergeImports ?? []).toEqual([]);
	expect(site.settings.bulkGenerate.selectedGroupId).toBe("g1");

	// A later run reads the pipeline again and still has the rows.
	const later = await call(page, "generate_run", { groupId: "g2", mode: "one", fromRow: 2 });
	expect(later.result).toMatchObject({ ok: true, jobs: 1, count: 1 });
	expect(site.created.at(-1)?.name).toBe("Mine — Ben — 9:16");
	const past = await call(page, "generate_run", { groupId: "g2", mode: "one", fromRow: 7 });
	expect(past.error).toContain("row 7 does not exist. There are 2 rows to render.");

	// The videos are made even when the table cannot be kept, and the answer says so.
	site.failSave = 500;
	const unsaved = await call(page, "generate_videos_from_csv", { csv: "HEADLINE,TITLE\nFor Cy,Cy", groupId: "g2" });
	expect(unsaved.result).toMatchObject({ ok: true, count: 1 });
	expect((unsaved.result?.errors as string[]).join()).toContain("The table was not saved on the pipeline: the database is away");
});

test("a run whose videos all fail is a failed run, and one that made some is not", async ({ page }) => {
	const site = newSite();
	await openPage(page, site);
	await page.evaluate(() => {
		(window as unknown as { __black: string[] }).__black = ["made-1", "made-2", "made-4"];
	});
	const failed = await call(page, "generate_videos_from_csv", { csv: "HEADLINE,TITLE\nFor Ana,Ana\nFor Ben,Ben" });
	expect(failed.error).toMatch(/^No video was made\. Render Ana .*black.*\| Render Ben .*black/);
	expect(site.queued).toEqual([]);

	const some = await call(page, "generate_run", { mode: "all" });
	expect(some.result).toMatchObject({ ok: true, jobs: 2, count: 1 });
	expect(some.result?.errors as string[]).toHaveLength(1);
	expect(site.queued).toHaveLength(1);
});

test("a HighLevel workflow's run makes no video with a silent slide, and asks the studio for a cloned voice where its machine has no graphics card", async ({ page }) => {
	const site = newSite();
	Object.assign(site.settings.bulkGenerate.groups?.[0] ?? {}, { componentScenes: [{ kind: "title", values: { TITLE: "Hello", AI_VOICEOVER: "Hello from the slide." }, duration: 5 }] });
	await openPage(page, site);
	// No voice of this device loads here.
	await page.route(`${HARNESS_ORIGIN}/cfs-web/**`, (route) => route.fulfill({ status: 404, body: "" }));
	// A second of silence: the recording that the cloned voice is made from.
	const wav = Buffer.alloc(44 + 24_000 * 2);
	wav.write("RIFF", 0);
	wav.writeUInt32LE(wav.length - 8, 4);
	wav.write("WAVEfmt ", 8);
	for (const [at, value] of [[16, 16], [24, 24_000], [28, 48_000], [40, wav.length - 44]]) wav.writeUInt32LE(value, at);
	for (const [at, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wav.writeUInt16LE(value, at);
	wav.write("data", 36);
	await page.route(`${HARNESS_ORIGIN}/ana.wav`, (route) => route.fulfill({ status: 200, contentType: "audio/wav", body: wav }));
	await page.route(HF_STUDIO_RUNTIME_URL, (route) => route.fulfill({ json: { stage: "RUNNING" }, headers: { "access-control-allow-origin": "*" } }));
	const CLONE = "clone:0b9b1a2e-0000-4000-8000-000000000000";
	const on = (instance: string) => ({ __workflowMachine: { instance, signed: "by our server" } });

	// A person's own: they see and hear it in To review.
	expect((await call(page, "generate_run", { mode: "all" })).result).toMatchObject({ ok: true, count: 1 });
	// The step's next one may post it, and nobody has heard it.
	const rented = await call(page, "generate_run", { mode: "all", ...on("wf-clore-c-co1-editor") });
	expect(rented.error).toMatch(/^No video was made\. .*The voice did not load/);
	expect(site.studio).toBeUndefined();
	const space = on("wf-hfspace-c-co1");
	const cloned = await call(page, "generate_run", { mode: "all", voiceId: CLONE, ...space });
	expect(cloned.error).toMatch(/^No video was made\. .*The voice of slide 1 could not be made: .*No graphics-card minutes are left/);
	expect(site.studio?.[0]).toMatchObject({ workflow: space.__workflowMachine });
	expect(site.queued).toHaveLength(1);
});

test("a HighLevel workflow's run leaves out a video whose picture cannot be loaded, and names it; a person's own makes it, as they see it", async ({ page }) => {
	const site = newSite();
	await openPage(page, site);
	await page.evaluate(() => {
		(window as unknown as { __noPicture: string[] }).__noPicture = ["made-1", "made-3"];
	});
	const step = await call(page, "generate_videos_from_csv", { csv: "HEADLINE,TITLE\nFor Ana,Ana\nFor Ben,Ben", __workflowMachine: { instance: "wf-clore-c-co1-editor", signed: "by our server" } });
	expect(step.result).toMatchObject({ ok: true, jobs: 2, count: 1 });
	expect(step.result?.errors).toEqual([expect.stringMatching(/Ana .*1 picture\(s\) could not be loaded \(none\.png\)/)]);
	expect(site.queued).toHaveLength(1);

	const own = await call(page, "generate_run", { mode: "all" });
	expect(own.result).toMatchObject({ ok: true, count: 2, errors: [] });
});

test("a video nobody queued asks the site to start its text and check; a queued run's do not, as its job's end starts them", async ({ page }) => {
	const site = newSite();
	await openPage(page, site);

	// The section is kept out of sight, so its buttons are pressed by their words.
	const press = async (words: string) => {
		const button = page.locator("button:enabled", { hasText: words }).first();
		await button.waitFor({ state: "attached" });
		await button.dispatchEvent("click");
	};
	await press("Select all");
	await press("Generate All Selected Templates (2 videos)");
	await expect.poll(() => site.queued.length).toBe(2);
	for (const saved of site.queued) {
		expect(saved).toMatchObject({ pipelineId: "pipe-1", status: "reviewing", followUp: true, trimmedVideoUrl: expect.stringContaining("https://files.test/") });
	}
	await page.locator("button:enabled", { hasText: "Generate All Selected Templates" }).waitFor({ state: "attached" });

	const inPage = await page.evaluate(() =>
		(window as unknown as { __callInPage: (t: string, a: unknown) => Promise<{ error?: string }> }).__callInPage("generate_run", { pipelineId: "pipe-1", mode: "all" }),
	);
	expect(inPage.error).toBeUndefined();
	expect(site.queued.map((saved) => saved.followUp)).toEqual([true, true, true]);

	const queued = await call(page, "generate_run", { mode: "all" });
	expect(queued.result).toMatchObject({ ok: true, count: 1 });
	expect(site.queued).toHaveLength(4);
	expect(site.queued[3]).not.toHaveProperty("followUp");
});

test("what follows the run is read from the pipeline too: left in review, it does not say to schedule", async ({ page }) => {
	const site = newSite();
	await openPage(page, site);
	const review = await call(page, "generate_run", { mode: "all" });
	expect(review.result?.publish).toBe("review");
	expect(JSON.stringify(review.result?.nextStep)).toContain("do not auto-schedule");

	site.settings.agent = { posting: { publish: "next_slot", accountIds: ["acct"] } };
	const auto = await call(page, "generate_run", { mode: "all" });
	expect(auto.result?.publish).not.toBe("review");
	expect(JSON.stringify(auto.result?.nextStep)).toContain("queue_auto_schedule");
});
