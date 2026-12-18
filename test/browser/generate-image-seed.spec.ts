import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * Generate Image's Seed section, with the server faked: closed it says Random, and a run sends no
 * seed; a typed seed is sent and stays in sight; a wrong one is explained and cannot be sent;
 * "Use random" goes back to none.
 */

let bundle: SpecBundle;
let css: string;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "generate-image-seed-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		alias: { "@": path.join(import.meta.dirname, "..", "..") },
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text", ".wasm": "empty" },
		logLevel: "silent",
		...specBundleOutput("generate-image-seed"),
	});
	bundle = specBundle(result.outputFiles);
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	css = (await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from })).css;
});

test("a seed can be opened, entered, refused and cleared", async ({ page }, info) => {
	const sent: Record<string, unknown>[] = [];
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => route.fulfill({ status: 404, json: { error: "not here" } }));
	await page.route(`${HARNESS_ORIGIN}/api/ai-content/generate-image*`, (route) => {
		if (route.request().method() !== "POST") return route.fulfill({ json: { prompts: [], history: [] } });
		sent.push(route.request().postDataJSON());
		return route.fulfill({ status: 500, json: { error: "stop here" } });
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);

	const section = page.getByRole("button", { name: /^Seed/ });
	await expect(section).toContainText("Random");
	const box = page.getByRole("textbox", { name: "Seed" });
	await expect(box).toHaveCount(0);

	await page.getByPlaceholder(/red cube/).fill("a car");
	const generate = page.locator('[data-tour="generate-image-submit"]');
	await generate.click();
	await expect.poll(() => sent.length).toBe(1);
	expect("seed" in sent[0]).toBe(false);

	await section.click();
	for (const bad of ["abc", "0", "-5", "1.5", "4294967296"]) {
		await box.fill(bad);
		await expect(page.getByText(/whole number from 1 to 4294967295/)).toBeVisible();
		await expect(generate).toBeDisabled();
	}
	await box.fill("42");
	await expect(section).toContainText("42");
	await info.attach("seed-open", { body: await page.screenshot({ path: process.env.SEED_SHOT }), contentType: "image/png" });
	await section.click();
	await expect(section).toContainText("42");
	await generate.click();
	await expect.poll(() => sent.length).toBe(2);
	expect(sent[1].seed).toBe(42);

	await section.click();
	await page.getByRole("button", { name: "Use random" }).click();
	await generate.click();
	await expect.poll(() => sent.length).toBe(3);
	expect("seed" in sent[2]).toBe(false);
});
