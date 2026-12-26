import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, specAlias, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * A window opened from inside a dialog (Share voice from Generate > Voice) takes clicks and keeps
 * the cursor: the dialog under it blocks both for everything outside itself.
 */

let bundle: SpecBundle;
let css: string;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "editor-modal-in-dialog-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		alias: specAlias(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text", ".wasm": "empty" },
		logLevel: "silent",
		...specBundleOutput("editor-modal-in-dialog"),
	});
	bundle = specBundle(result.outputFiles);
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	css = (await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from })).css;
});

test("Share voice opened from a dialog can be typed in, sent and closed", async ({ page }) => {
	const sent: Record<string, unknown>[] = [];
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/cloned-voices/**`, (route) => {
		if (route.request().method() === "POST") sent.push(route.request().postDataJSON());
		return route.fulfill({ json: { shares: [], invites: [] } });
	});
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);

	await page.getByRole("button", { name: "Open share" }).click();
	const box = page.locator("[data-editor-modal] input");
	await box.click();
	await page.keyboard.type("ada@example.com");
	await expect(box).toBeFocused();
	await expect(box).toHaveValue("ada@example.com");
	await page.locator("[data-editor-modal]").getByRole("button", { name: "Add", exact: true }).click();
	await expect.poll(() => sent).toEqual([{ voiceId: "v1", userIdentifier: "ada@example.com" }]);

	await page.locator("[data-editor-modal]").getByRole("button", { name: "Close" }).click();
	await expect(page.locator("[data-editor-modal]")).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Voices" })).toBeVisible();
});
