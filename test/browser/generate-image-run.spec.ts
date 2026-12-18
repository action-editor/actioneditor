import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build, type Plugin } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * A picture made on the person's own compute (here a fake Hugging Face) while the Generate window
 * comes and goes: a stray click outside or Escape keeps the window while it runs, the close button
 * still closes it, and the run goes on. Opened again, the window shows the run, then what it made
 * (or why it failed), with a toast when it ended while the window was closed.
 */

let bundle: SpecBundle;
let css: string;

/** The panel's gpu-machine.ts becomes the fake; everything else keeps the real one. */
const fakeMachine: Plugin = {
	name: "fake-machine",
	setup(b) {
		b.onResolve({ filter: /services\/gpu-machine$/ }, (args) =>
			args.importer.endsWith(`${path.sep}GenerateImagePanel.tsx`)
				? { path: path.join(import.meta.dirname, "generate-image-run-machine.ts") }
				: undefined,
		);
	},
};

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "generate-image-run-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		alias: { "@": path.join(import.meta.dirname, "..", "..") },
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text", ".wasm": "empty" },
		logLevel: "silent",
		plugins: [fakeMachine],
		...specBundleOutput("generate-image-run"),
	});
	bundle = specBundle(result.outputFiles);
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	css = (await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from })).css;
});

async function openWindow(page: Page) {
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => route.fulfill({ status: 404, json: { error: "not here" } }));
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await page.evaluate(() => (window as unknown as { __openImage: () => void }).__openImage());
	await expect(page.locator('[data-tour="generate-hub-panel"]')).toBeVisible();
}

const hub = (page: Page) => page.locator('[data-tour="generate-hub-panel"]');
const reopen = (page: Page) => page.evaluate(() => (window as unknown as { __openImage: () => void }).__openImage());
const toasts = (page: Page) => page.evaluate(() => (window as unknown as { __toasts: () => string[] }).__toasts());

async function startRun(page: Page) {
	await page.getByPlaceholder(/red cube/).fill("A ceramic teapot on a wooden table");
	await page.locator('[data-tour="generate-image-submit"]').click();
	await expect(hub(page)).toContainText("Running on your Hugging Face");
}

test("a run outlives the window and shows again when it opens", async ({ page }, info) => {
	await openWindow(page);
	await startRun(page);

	// Stray clicks and Escape keep the window while the picture is being made.
	await page.mouse.click(5, 5);
	await page.keyboard.press("Escape");
	await expect(hub(page)).toBeVisible();
	await expect(hub(page)).toContainText("Running on your Hugging Face");

	// The close button still closes it; the run goes on, and opening shows it again.
	await page.locator('[data-tour="generate-hub-close"]').click();
	await expect(hub(page)).toHaveCount(0);
	await reopen(page);
	await expect(hub(page)).toContainText("Running on your Hugging Face");

	// It ends while the window is closed: a toast says so, and opening shows the picture and its seed.
	await page.locator('[data-tour="generate-hub-close"]').click();
	await expect(hub(page)).toHaveCount(0);
	await page.evaluate(() => (window as unknown as { __finishRun: () => Promise<void> }).__finishRun());
	await expect.poll(() => toasts(page)).toContain("success: Your pictures are ready. Open Generate Image to see them.");
	await reopen(page);
	await expect(hub(page).locator("img[src^='blob:']")).toHaveCount(1);
	await expect(hub(page)).not.toContainText("Running on your Hugging Face");
	await info.attach("result after reopening", { body: await page.screenshot(), contentType: "image/png" });
	await page.getByRole("button", { name: "New", exact: true }).click();
	await page.getByRole("button", { name: /^Seed/ }).click();
	await expect(hub(page)).toContainText("Last picture: 2166102744");

	// Shown once: closed and opened again, the window starts afresh, and stray clicks close it.
	await page.locator('[data-tour="generate-hub-close"]').click();
	await reopen(page);
	await expect(hub(page).locator("img[src^='blob:']")).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(hub(page)).toHaveCount(0);
});

test("a run that fails while the window is closed says why when it opens", async ({ page }) => {
	await openWindow(page);
	await startRun(page);
	await page.locator('[data-tour="generate-hub-close"]').click();
	await page.evaluate(() => (window as unknown as { __failRun: (m: string) => void }).__failRun("No such job here: the Space restarted."));
	await expect.poll(() => toasts(page)).toContain("error: Your Hugging Face: No such job here: the Space restarted.");
	await reopen(page);
	await expect(hub(page)).toContainText("Your Hugging Face: No such job here: the Space restarted.");
	// Not left busy: a new prompt can be sent.
	await page.getByPlaceholder(/red cube/).fill("A ceramic teapot");
	await expect(page.locator('[data-tour="generate-image-submit"]')).toBeEnabled();
});
