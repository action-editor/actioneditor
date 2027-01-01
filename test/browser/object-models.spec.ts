import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, appCss, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/** An object with several 3D models uses one of them: its window says which, and another can be chosen. */

let bundle: SpecBundle;
let css: string;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "object-models-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("object-models"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

test("another model of an object can be put in use, and the first one stays", async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await page.addStyleTag({ content: css });
	await page.evaluate(() => window.__object.open());
	const row = (name: string) => page.getByRole("listitem").filter({ hasText: name });
	await expect(row("3D model")).toContainText("In use");
	await page.getByRole("button", { name: "Use New model" }).click();
	await expect(row("New model")).toContainText("In use");
	await expect(page.getByRole("button", { name: "Use 3D model" })).toBeVisible();
	await page.screenshot({ path: test.info().outputPath("window.png") });
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect.poll(() => page.evaluate(() => window.__object.saved())).toHaveLength(1);
	const [object] = await page.evaluate(() => window.__object.saved());
	expect(object.modelUrl).toBe("https://files.test/new.glb");
	expect(object.photos).toMatchObject([{ url: "https://files.test/old.glb", kind: "model" }]);
});
