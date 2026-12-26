import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * A new project starts empty, whatever else was open in the page.
 *
 * Masks, confetti, 3D scenes and merge fields are held by the page, not by the project: a template
 * an AI app built from a list of elements was saved with those of the edit open beside it, and
 * without the background it asked for (2026-12-26).
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "new-project-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("new-project"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

interface Site {
	templates: Record<string, { name: string; edit: Record<string, unknown> }>;
	/** How many of the next uploads the site turns down. */
	refuses: number;
}

async function stage(page: Page): Promise<Site> {
	const site: Site = { templates: {}, refuses: 0 };
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/**`, async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
		if (!url.pathname.startsWith("/api/")) return route.fallback();
		if (url.pathname === "/api/editor/upload-to-shared-ghl") {
			if (site.refuses-- > 0) return json({ error: "The storage is not answering" }, 502);
			return json({ url: `${HARNESS_ORIGIN}/files/backdrop.png`, id: "file-1" });
		}
		if (url.pathname === "/api/editor/shotstack-templates" && req.method() === "POST") {
			const body = req.postDataJSON() as { name: string; edit: Record<string, unknown> };
			const id = `template-${Object.keys(site.templates).length + 1}`;
			site.templates[id] = body;
			return json({ id, name: body.name, updated_at: "2026-12-26T00:00:00Z" });
		}
		const template = url.pathname.match(/^\/api\/editor\/shotstack-templates\/([^/]+)$/);
		if (template && site.templates[template[1]]) return json({ id: template[1], updated_at: "2026-12-26T00:00:00Z", ...site.templates[template[1]] });
		return json({ error: "not in this test" }, 404);
	});
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__newProject?.author)).toBe("function");
	return site;
}

const NOTHING = { texts: 0, shapes: 0, masks: 0, particles: 0, scenes: 0, fields: 0 };

test("a new project holds nothing of the edit that was open", async ({ page }) => {
	await stage(page);
	const before = await page.evaluate(() => window.__newProject.openAnotherEdit());
	for (const [kind, count] of Object.entries(before)) expect(count, `${kind} in the other edit`).toBeGreaterThan(0);
	await page.evaluate(() => window.__newProject.newProject("Fresh"));
	await expect.poll(() => page.evaluate(() => window.__newProject.held())).toEqual(NOTHING);
});

test("a template built from a list of elements has its background and nothing of another edit", async ({ page }) => {
	const site = await stage(page);
	await page.evaluate(() => window.__newProject.openAnotherEdit());
	const made = await page.evaluate(() =>
		window.__newProject.author({
			name: "Built",
			width: 720,
			height: 1280,
			background: "#1b2a41",
			elements: [{ type: "text", text: "Hello there", start: 0, duration: 8 }],
		}),
	);
	expect(made).toMatchObject({ elementCount: 1, totalDuration: 8, problems: [] });
	const saved = JSON.stringify(site.templates[made.templateId].edit);
	expect(saved).toContain("Hello there");
	expect(saved).not.toContain("another edit");
	expect(saved).not.toContain("OTHER_FIELD");
	expect(saved).not.toContain("confetti");

	// Opened again, as an editor would.
	await page.evaluate(() => window.__newProject.newProject("Something else"));
	await page.evaluate((id) => window.__newProject.open(id), made.templateId);
	await expect.poll(() => page.evaluate(() => window.__newProject.held())).toEqual({ ...NOTHING, texts: 1 });
	expect(await page.evaluate(() => window.__newProject.backdrop())).toEqual({ behindEverything: true, start: 0, duration: 8, url: `${HARNESS_ORIGIN}/files/backdrop.png` });
});

test("a background whose picture could not be uploaded is tried again, then named in the answer", async ({ page }) => {
	const site = await stage(page);
	const build = () =>
		page.evaluate(() =>
			window.__newProject.author({ name: "Built", width: 720, height: 1280, background: "#1b2a41", elements: [{ type: "text", text: "Hello there", start: 0, duration: 8 }] }),
		);
	site.refuses = 1;
	const second = await build();
	expect(second.problems).toEqual([]);
	expect(JSON.stringify(site.templates[second.templateId].edit)).toContain("/files/backdrop.png");

	site.refuses = 100;
	const never = await build();
	expect(never.problems).toEqual(["The background #1b2a41 is not in the template: its picture could not be uploaded."]);
	expect(never.elementCount).toBe(1);
});

test("an element that could not be added is named in the answer", async ({ page }) => {
	await stage(page);
	const made = await page.evaluate(
		(src) =>
			window.__newProject.author({
				name: "Partly",
				width: 720,
				height: 1280,
				elements: [
					{ type: "text", text: "Hello" },
					{ type: "image", src },
				],
			}),
		`${HARNESS_ORIGIN}/api/no-such-picture.png`,
	);
	expect(made.elementCount).toBe(1);
	expect(made.problems).toHaveLength(1);
	expect(made.problems[0]).toMatch(/^Element 2 \(image\) is not in the template: .*404/);
});
