import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * The video window's Prompts list: it loads when opened, shows each prompt with its kind, seed and
 * clips, and Use seed fills the seed box Storyline and Street Interview share. A wrong seed is said.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "video-prompts-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		alias: { "@": path.join(import.meta.dirname, "..", "..") },
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text", ".wasm": "empty" },
		logLevel: "silent",
		...specBundleOutput("video-prompts"),
	});
	bundle = specBundle(result.outputFiles);
});

test("prompts load when opened, and Use seed fills the shared seed box", async ({ page }) => {
	await gotoHarness(page);
	let asked = 0;
	await page.route(`${HARNESS_ORIGIN}/api/ai-content/video-prompts`, (route) => {
		asked++;
		return route.fulfill({
			json: {
				history: [
					{
						id: "a",
						prompt: "The camera pushes in on the lighthouse",
						kind: "scene",
						seed: 4294967295,
						ratio: "16:9",
						durationSec: 5,
						createdAt: "2026-12-15T10:00:00Z",
						outputs: [
							{ url: "https://example.com/a.mp4", seed: 4294967295, createdAt: "2026-12-15T10:00:00Z" },
							{ url: "https://example.com/b.mp4", seed: 4294967295, createdAt: "2026-12-15T09:00:00Z" },
						],
					},
					{ id: "b", prompt: "Waves roll", kind: null, seed: null, ratio: null, durationSec: null, createdAt: "2026-12-14T10:00:00Z", outputs: [] },
				],
			},
		});
	});
	await addSpecBundle(page, bundle);

	const toggle = page.getByRole("button", { name: /Prompts/ });
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	expect(asked, "nothing is loaded until the list is opened").toBe(0);
	await toggle.click();
	await expect(page.getByText("The camera pushes in on the lighthouse")).toBeVisible();
	expect(asked).toBe(1);
	await expect(page.getByText(/Scene · Seed 4294967295/)).toBeVisible();
	await expect(page.getByRole("link", { name: "Clip 2" })).toHaveAttribute("href", "https://example.com/b.mp4");
	// A row with no seed offers none.
	await expect(page.getByRole("button", { name: "Use seed" })).toHaveCount(1);

	await page.getByRole("button", { name: "Use seed" }).click();
	await expect(page.getByLabel("Seed")).toHaveValue("4294967295");
	expect(await page.evaluate(() => (window as unknown as { __seed: () => string }).__seed())).toBe("4294967295");

	await page.getByLabel("Seed").fill("0");
	await expect(page.getByText(/Enter a whole number from 1 to 4294967295/)).toBeVisible();
	await page.getByRole("button", { name: "Use random" }).click();
	await expect(page.getByLabel("Seed")).toHaveValue("");
	await expect(page.getByText("Storyline hint")).toBeVisible();
});

test("a list that cannot load says so", async ({ page }) => {
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/ai-content/video-prompts`, (route) => route.fulfill({ status: 500, json: { error: "The database is busy." } }));
	await addSpecBundle(page, bundle);
	await page.getByRole("button", { name: /Prompts/ }).click();
	await expect(page.getByRole("alert")).toHaveText("The database is busy.");
});
