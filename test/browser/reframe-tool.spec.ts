import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, servePublicAssets, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * editor_set_crop with autoReframe, by the real engine and the real face model.
 *
 * The tool named the target shape and the quality as the engine does not: the canvas became
 * 720 × NaN and nothing was drawn until it was undone. And a person in a wide shot was not found,
 * so the window stayed in the middle (2026-12-26).
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "reframe-tool-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("reframe-tool"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await servePublicAssets(page, "/lib");
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__reframeTool?.crop)).toBe("function");
});

test("a face is found close by and in a wide shot", async ({ page }) => {
	for (const head of [250, 84, 50]) {
		const { finder, found } = await page.evaluate((h) => window.__reframeTool.faces(h), head);
		expect(finder).toBe("mediapipe");
		expect(found, `a head ${head} pixels wide`).toHaveLength(1);
		const [face] = found;
		expect(Math.abs(face.x + face.width / 2 - 900), `where a head of ${head} pixels is`).toBeLessThan(head / 3);
		expect(face.width).toBeGreaterThan(head * 0.7);
		expect(face.width).toBeLessThan(head * 1.4);
	}
});

test("autoReframe gives the canvas the shape asked for and follows a person in a wide shot", async ({ page }) => {
	const clipId = await page.evaluate(() => window.__reframeTool.streetProject(84));
	const shapes = [
		{ ratio: "9:16", width: 720, height: 1280 },
		{ ratio: "1:1", width: 720, height: 720 },
	];
	for (const { ratio, width, height } of shapes) {
		const result = await page.evaluate(([id, shape]) => window.__reframeTool.crop({ clipId: id, autoReframe: true, ratio: shape }), [clipId, ratio]);
		expect(result).toMatchObject({ ok: true, autoReframe: true, ratio });
		const after = await page.evaluate(() => window.__reframeTool.state());
		expect([after.width, after.height], ratio).toEqual([width, height]);
		const { x, y, width: w, height: h } = after.keyframes;
		expect(x.length).toBeGreaterThan(0);
		for (const value of [...x, ...y, ...w, ...h]) expect(Number.isFinite(value)).toBe(true);
		// The window has the canvas's shape, and the person (at 900 of 1280) near its middle.
		expect((w[0] * 1280) / (h[0] * 720)).toBeCloseTo(width / height, 1);
		expect(Math.abs((x[0] + w[0] / 2) * 1280 - 900), `the window's middle at ${ratio}`).toBeLessThan(120);
	}
});

test("a crop set on a reframed clip takes the place of the window that moved", async ({ page }) => {
	const clipId = await page.evaluate(() => window.__reframeTool.streetProject(84));
	await page.evaluate((id) => window.__reframeTool.crop({ clipId: id, autoReframe: true, ratio: "9:16" }), clipId);
	expect((await page.evaluate(() => window.__reframeTool.state())).keyframes.x.length).toBeGreaterThan(0);
	const crop = { x: 0.1, y: 0, width: 0.3, height: 1 };
	await page.evaluate(([id, box]) => window.__reframeTool.crop({ clipId: id, ...box }), [clipId, crop] as const);
	expect(await page.evaluate(() => window.__reframeTool.state())).toMatchObject({ crop, keyframes: { x: [], y: [], width: [], height: [] } });
});

test("a video kept in this browser is reframed too", async ({ page }) => {
	const clipId = await page.evaluate(() => window.__reframeTool.streetProject(84));
	const result = await page.evaluate((id) => {
		window.__reframeTool.keptInBrowser();
		return window.__reframeTool.crop({ clipId: id, autoReframe: true, ratio: "9:16" });
	}, clipId);
	expect(result).toMatchObject({ ok: true, autoReframe: true });
	expect(await page.evaluate(() => window.__reframeTool.state())).toMatchObject({ width: 720, height: 1280 });
});

test("a canvas size that is no number is refused and leaves the project as it was", async ({ page }) => {
	await page.evaluate(() => window.__reframeTool.streetProject(84));
	const answers = await page.evaluate(async () => {
		const { updateSettings } = window.__reframeTool;
		return [
			await updateSettings({ width: 720, height: Number.NaN }),
			await updateSettings({ width: 0 }),
			await updateSettings({ height: -5 }),
			await updateSettings({ width: 1080, height: 1080 }),
		];
	});
	expect(answers.map((a) => a.success)).toEqual([false, false, false, true]);
	expect(answers[0].error?.message).toContain("height");
	expect(await page.evaluate(() => window.__reframeTool.state())).toMatchObject({ width: 1080, height: 1080 });
});
