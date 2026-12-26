import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { MCP_JOB_CANCELLED } from "../../lib/mcp/job-cancelled";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * An AI picture or scene goes on its clip when its job ends, with no clip selected and no inspector.
 *
 * Only the selected clip's inspector used to follow the job. On a person's own machine nothing is
 * ever selected, so every picture and scene an AI app made for an edit stayed an empty block and
 * the video was exported without it (2026-12-26).
 */

let bundle: SpecBundle;

// A job is looked at every five seconds, up to three times.
test.describe.configure({ timeout: 60_000 });

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "ai-recipe-jobs-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("ai-recipe-jobs"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

/** The parts of the site these jobs touch, held here and changed by each test. */
interface Site {
	jobs: Record<string, { done?: boolean; failed?: boolean; retrying?: boolean; url?: string | null; error?: string; result?: Record<string, unknown> } | null>;
	/** The scene's generation as /api/ai-content/generations answers it. */
	segments: Array<Record<string, unknown>>;
	templates: Record<string, { name: string; edit: unknown }>;
	asked: string[];
	/** What the generation routes were sent. */
	sent: Array<Record<string, unknown>>;
	nextJob: number;
}

const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
	"base64",
);

const take = (sortOrder: number, jobId: string | null) => ({
	id: `seg-${sortOrder}`,
	sort_order: sortOrder,
	version: 1,
	output_url: null,
	last_frame_url: null,
	duration_sec: null,
	status: jobId ? "running" : "pending",
	job_id: jobId,
});

async function stage(page: Page): Promise<Site> {
	const site: Site = { jobs: {}, segments: [], templates: {}, asked: [], sent: [], nextJob: 1 };
	const webm = await readFile(path.join(import.meta.dirname, "fixtures", "vision-preview-60s.webm"));
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/**`, async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
		if (!url.pathname.startsWith("/api/") && !url.pathname.startsWith("/made/")) return route.fallback();
		site.asked.push(`${req.method()} ${url.pathname}`);
		if (url.pathname.startsWith("/api/ai-content/") && req.method() !== "GET") site.sent.push(req.postDataJSON());
		const job = url.pathname.match(/^\/api\/mcp\/jobs\/(.+)$/);
		if (job) {
			const state = site.jobs[job[1]];
			return state ? json({ jobId: job[1], ...state }) : json({ error: "Job not found" }, 404);
		}
		if (url.pathname.startsWith("/made/")) {
			return url.pathname.endsWith(".png")
				? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
				: route.fulfill({ status: 200, contentType: "video/webm", body: webm });
		}
		if (url.pathname === "/api/ai-content/generate-image") {
			const jobId = `picture-${site.nextJob++}`;
			site.jobs[jobId] = {};
			return json({ status: "running", jobId });
		}
		if (url.pathname === "/api/ai-content/generate") {
			const jobId = `scene-${site.nextJob++}`;
			site.jobs[jobId] = {};
			site.segments.push(take(0, jobId));
			return json({ status: "running", jobId, generationId: "gen-1", segmentId: "seg-0", sortOrder: 0 });
		}
		// A part behind one that is still being made: it has a take and no job yet.
		if (url.pathname === "/api/ai-content/generations/gen-1" && req.method() === "PATCH") {
			site.segments.push(take(1, null));
			return json({ status: "queued", jobId: null, generationId: "gen-1", segmentId: "seg-1", sortOrder: 1 });
		}
		if (url.pathname === "/api/ai-content/generations/gen-1") return json({ generation: { id: "gen-1" }, segments: site.segments });
		if (url.pathname === "/api/editor/shotstack-templates" && req.method() === "POST") {
			const body = req.postDataJSON() as { name: string; edit: unknown };
			const id = `template-${Object.keys(site.templates).length + 1}`;
			site.templates[id] = { name: body.name, edit: body.edit };
			return json({ id, name: body.name, updated_at: "2026-12-26T00:00:00Z" });
		}
		const template = url.pathname.match(/^\/api\/editor\/shotstack-templates\/([^/]+)$/);
		if (template && site.templates[template[1]]) {
			return json({ id: template[1], updated_at: "2026-12-26T00:00:00Z", ...site.templates[template[1]] });
		}
		return json({ error: "not in this test" }, 404);
	});
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__aiRecipeJobs?.image)).toBe("function");
	return site;
}

/** A picture started by an AI app: its clip and its job. */
async function startPicture(page: Page) {
	return page.evaluate(async () => {
		const t = window.__aiRecipeJobs;
		const made = await t.image({ op: "create", prompt: "a red door", start: 0, durationSec: 4 });
		const run = await t.image({ op: "generate", clipId: made.clipId });
		return { clipId: String(made.clipId), jobId: String(run.jobId), nextStep: String(run.nextStep) };
	});
}

const clipOf = (page: Page, id: string) => page.evaluate((clipId) => window.__aiRecipeJobs.clips().find((c) => c.id === clipId) ?? null, id);
const pictureOf = (page: Page, id: string) => page.evaluate((clipId) => window.__aiRecipeJobs.readAiRecipes().aiImages[clipId] ?? null, id);
const jobAsks = (site: Site) => site.asked.filter((a) => a.includes("/api/mcp/jobs/"));
const LOOKS = { timeout: 30_000 };

test("a picture lands on its clip when its job ends, with no clip selected", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("picture"));
	const { clipId, jobId } = await startPicture(page);
	expect(await clipOf(page, clipId)).toMatchObject({ empty: true, bytes: 0 });
	// So the job's own answer does not ask for it to be added by hand.
	expect(site.sent.map((body) => body.landsOnClip)).toEqual([true]);

	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/made/door.png` };
	await expect.poll(() => clipOf(page, clipId), LOOKS).toMatchObject({ empty: false, url: `${HARNESS_ORIGIN}/made/door.png`, bytes: PNG.length, duration: 4 });
	const recipe = await pictureOf(page, clipId);
	expect(recipe).toMatchObject({ status: "done", prompt: "a red door" });
	expect(recipe?.jobId).toBeUndefined();
	// The session holds an edit its template does not: it is saved when it is put away.
	expect(await page.evaluate(() => window.__aiRecipeJobs.sessionHasEdits())).toBe(true);

	// Nothing is being made now, so nothing is asked.
	const asks = jobAsks(site).length;
	await page.waitForTimeout(6_000);
	expect(jobAsks(site).length).toBe(asks);
});

test("the clip's inspector and the follower see the same job end: the picture lands once", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("twice"));
	const { clipId, jobId } = await startPicture(page);
	const url = `${HARNESS_ORIGIN}/made/once.png`;
	site.jobs[jobId] = { done: true, url };
	await page.evaluate(
		async ([id, from]) => {
			const t = window.__aiRecipeJobs;
			// As the inspector does when its own poll sees the job done, twice, beside the tool's look.
			await Promise.all([t.landAiImageMedia({ clipId: id, url: from }), t.image({ op: "get", clipId: id }), t.landAiImageMedia({ clipId: id, url: from })]);
			await t.landAiImageMedia({ clipId: id, url: from });
		},
		[clipId, url],
	);
	expect(await clipOf(page, clipId)).toMatchObject({ empty: false, url });
	expect(site.asked.filter((a) => a.endsWith("/made/once.png"))).toHaveLength(1);
});

test("asking for a picture that has finished shows it on its clip at once", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("get"));
	const { clipId, jobId, nextStep } = await startPicture(page);
	expect(nextStep).toContain("goes on this clip by itself");
	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/made/asked.png` };
	const got = await page.evaluate(async (id) => (await window.__aiRecipeJobs.image({ op: "get", clipId: id })) as { recipe: { status: string } }, clipId);
	expect(got.recipe.status).toBe("done");
	expect(await clipOf(page, clipId)).toMatchObject({ empty: false });
});

test("a picture that finished after the project was saved is on its clip when it is opened again", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("parked"));
	const { clipId, jobId } = await startPicture(page);
	const templateId = await page.evaluate(() => window.__aiRecipeJobs.save("parked"));

	// The page that made it is gone: another one opens the template, and the job is over.
	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/made/later.png` };
	await page.evaluate(() => window.__aiRecipeJobs.newProject("something else"));
	await page.evaluate((id) => window.__aiRecipeJobs.open(id), templateId);
	expect(await clipOf(page, clipId)).toMatchObject({ empty: false, url: `${HARNESS_ORIGIN}/made/later.png`, duration: 4 });
	expect(await page.evaluate(() => window.__aiRecipeJobs.sessionHasEdits())).toBe(true);
});

test("a picture still being made when its project is opened again lands when it is ready", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("parked early"));
	const { clipId, jobId } = await startPicture(page);
	const templateId = await page.evaluate(() => window.__aiRecipeJobs.save("parked early"));
	await page.evaluate(() => window.__aiRecipeJobs.newProject("something else"));
	await page.evaluate((id) => window.__aiRecipeJobs.open(id), templateId);
	expect(await clipOf(page, clipId)).toMatchObject({ empty: true });
	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/made/late.png` };
	await expect.poll(() => clipOf(page, clipId), LOOKS).toMatchObject({ empty: false, url: `${HARNESS_ORIGIN}/made/late.png` });
});

test("a picture that failed, was cancelled or is no longer kept says so", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("over"));
	const failed = await startPicture(page);
	const cancelled = await startPicture(page);
	const gone = await startPicture(page);
	site.jobs[failed.jobId] = { done: true, failed: true, error: "The studio ran out of time" };
	site.jobs[cancelled.jobId] = { done: true, failed: true, error: MCP_JOB_CANCELLED };
	site.jobs[gone.jobId] = null;
	await expect.poll(async () => (await pictureOf(page, failed.clipId))?.status, LOOKS).toBe("error");
	await expect.poll(async () => (await pictureOf(page, cancelled.clipId))?.status, LOOKS).toBe("idle");
	await expect.poll(async () => (await pictureOf(page, gone.clipId))?.status, LOOKS).toBe("error");
	expect(await clipOf(page, failed.clipId)).toMatchObject({ empty: true });
});

test("a clip deleted while its picture is made is left alone", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("deleted"));
	const { clipId, jobId } = await startPicture(page);
	await page.evaluate((id) => window.__aiRecipeJobs.deleteAiImage(id), clipId);
	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/made/nobody.png` };
	await page.waitForTimeout(6_000);
	expect(await page.evaluate(() => window.__aiRecipeJobs.clips())).toEqual([]);
	expect(site.asked.filter((a) => a.endsWith("nobody.png"))).toEqual([]);
});

test("a picture whose job is about to run once more waits for the second try", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("second try"));
	const { clipId, jobId } = await startPicture(page);
	site.jobs[jobId] = { failed: true, retrying: true, error: "The studio timed out" };
	await expect.poll(() => jobAsks(site).length, LOOKS).toBeGreaterThan(1);
	expect(await pictureOf(page, clipId)).toMatchObject({ status: "pending", jobId });
	// The job page answers for the new job under the old id.
	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/made/second.png` };
	await expect.poll(() => clipOf(page, clipId), LOOKS).toMatchObject({ empty: false, url: `${HARNESS_ORIGIN}/made/second.png` });
});

/** A scene of one or two parts, started by an AI app: its clips and the first part's job. */
async function startScene(page: Page, parts: 1 | 2 = 1) {
	return page.evaluate(async (n) => {
		const t = window.__aiRecipeJobs;
		const made = (await t.scene({ op: "create", mode: "t2v", motionPrompt: "a slow push in", start: 0 })) as { sceneId: string };
		if (n > 1) await t.scene({ op: "add_hop", sceneId: made.sceneId, motionPrompt: "and it rains" });
		const run = (await t.scene({ op: "generate", sceneId: made.sceneId })) as { jobs: Array<{ clipId: string; jobId: string }> };
		return { clipIds: run.jobs.map((j) => j.clipId), clipId: run.jobs[0].clipId, jobId: run.jobs[0].jobId };
	}, parts);
}
const partsOf = (page: Page) =>
	page.evaluate(() => Object.values(window.__aiRecipeJobs.readAiRecipes().aiScenes)[0].segments.map(({ status, jobId, outputUrl }) => ({ status, jobId: jobId ?? null, outputUrl: outputUrl ?? null })));

test("a finished scene lands though its take was never written down", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("no take"));
	const { clipId, jobId } = await startScene(page);
	const url = `${HARNESS_ORIGIN}/made/scene.webm`;
	site.jobs[jobId] = { done: true, url, result: { url, lastFrameUrl: `${HARNESS_ORIGIN}/made/last.png` } };
	await expect.poll(() => clipOf(page, clipId), LOOKS).toMatchObject({ empty: false, url });
	expect(await partsOf(page)).toEqual([{ status: "done", jobId: null, outputUrl: url }]);
	expect(await page.evaluate(() => Object.values(window.__aiRecipeJobs.readAiRecipes().aiScenes)[0].segments[0].lastFrameUrl)).toBe(`${HARNESS_ORIGIN}/made/last.png`);
});

test("a scene's second part starts when the first is done, and lands too", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("two parts"));
	const { clipIds, jobId } = await startScene(page, 2);
	expect(await partsOf(page)).toMatchObject([{ status: "pending", jobId }, { status: "pending", jobId: null }]);
	expect(site.sent.map((body) => body.landsOnClip)).toEqual([true, true]);
	const first = `${HARNESS_ORIGIN}/made/first.webm`;
	Object.assign(site.segments[0], { output_url: first, duration_sec: 3, status: "done" });
	site.jobs[jobId] = { done: true, url: first };
	await expect.poll(async () => (await partsOf(page))[0].status, LOOKS).toBe("done");

	// The server starts the second part a moment later, and only the generation says so.
	site.jobs["scene-9"] = {};
	Object.assign(site.segments[1], { job_id: "scene-9", status: "running" });
	await expect.poll(async () => (await partsOf(page))[1].jobId, LOOKS).toBe("scene-9");
	const second = `${HARNESS_ORIGIN}/made/second.webm`;
	Object.assign(site.segments[1], { output_url: second, duration_sec: 3, status: "done" });
	site.jobs["scene-9"] = { done: true, url: second };
	await expect.poll(() => clipOf(page, clipIds[1]), LOOKS).toMatchObject({ empty: false, url: second });
});

test("a scene's part that failed is not failed while it is about to run again, and a cancelled one is not failed at all", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("scene over"));
	const { jobId } = await startScene(page);
	Object.assign(site.segments[0], { status: "failed" });
	site.jobs[jobId] = { failed: true, retrying: true, error: "The studio timed out" };
	await expect.poll(() => jobAsks(site).length, LOOKS).toBeGreaterThan(1);
	expect(await partsOf(page)).toMatchObject([{ status: "pending", jobId }]);
	site.jobs[jobId] = { failed: true, error: MCP_JOB_CANCELLED };
	await expect.poll(async () => (await partsOf(page))[0].status, LOOKS).toBe("idle");
});

test("looks that come one right after the other do not give a finished picture up", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("in a row"));
	const { clipId, jobId } = await startPicture(page);
	// Its file cannot be fetched for a moment, while an AI app calls one tool after the other.
	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/api/not-there-yet.png` };
	await page.evaluate(async (id) => {
		for (let i = 0; i < 5; i++) await window.__aiRecipeJobs.image({ op: "get", clipId: id });
	}, clipId);
	expect(await pictureOf(page, clipId)).toMatchObject({ status: "pending", jobId });
	site.jobs[jobId] = { done: true, url: `${HARNESS_ORIGIN}/made/there.png` };
	await expect.poll(() => clipOf(page, clipId), LOOKS).toMatchObject({ empty: false, url: `${HARNESS_ORIGIN}/made/there.png` });
});

test("a scene lands on its clip when its job ends, at the length it was made", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__aiRecipeJobs.newProject("scene"));
	const { clipId, jobId } = await startScene(page);
	expect(await clipOf(page, clipId)).toMatchObject({ empty: true });
	const url = `${HARNESS_ORIGIN}/made/scene.webm`;
	Object.assign(site.segments[0], { output_url: url, duration_sec: 3, status: "succeeded" });
	site.jobs[jobId] = { done: true, url };
	await expect.poll(() => clipOf(page, clipId), LOOKS).toMatchObject({ empty: false, url, duration: 3 });
	expect(site.asked.filter((a) => a.endsWith("/made/scene.webm"))).toHaveLength(1);
	const status = await page.evaluate(() => Object.values(window.__aiRecipeJobs.readAiRecipes().aiScenes)[0].segments[0].status);
	expect(status).toBe("done");
});
