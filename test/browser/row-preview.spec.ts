import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * A table row shown in the editor lies as its video will (lib/clip/timing.ts): the row's clip from
 * its first second, under the title drawn over it, and the template's own layout back afterwards.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "row-preview-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("row-preview"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

const LONG = `${HARNESS_ORIGIN}/rows/long.webm`;
const SHORT = `${HARNESS_ORIGIN}/rows/short.webm`;

async function stage(page: Page) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__rowPreview?.row)).toBe("function");
	for (const [url, seconds] of [[LONG, 6], [SHORT, 2]] as const) {
		const body = Buffer.from(await page.evaluate((s) => window.__rowPreview.clipBytes(s), seconds));
		await page.route(url, (route) => route.fulfill({ status: 200, contentType: "video/webm", headers: { "access-control-allow-origin": "*" }, body }));
	}
	await page.evaluate(() => window.__rowPreview.template());
	return {
		layout: () => page.evaluate(() => window.__rowPreview.layout()),
		row: (url: string | null) => page.evaluate((u) => window.__rowPreview.row(u), url),
	};
}

const AUTHORED = { footage: [0, 4, 2], title: [0, 1], mark: [3, 1], card: [4, 1], seconds: 5 };

test("a row's clip plays from its first second, where the template has its footage", async ({ page }) => {
	const editor = await stage(page);
	expect(await editor.layout()).toEqual(AUTHORED);
	expect(await editor.row(LONG)).toEqual({ footage: [0, 6, 0], title: [0, 1], mark: [3, 1], card: [6, 1], seconds: 7 });
	expect(await editor.row(SHORT), "each row is laid out from the template, not from the row before it").toEqual({
		footage: [0, 2, 0],
		title: [0, 1],
		mark: [1, 1],
		card: [2, 1],
		seconds: 3,
	});
	expect(await editor.row(null), "and the template is as it was").toEqual(AUTHORED);
});

test("a clip moved while a row is shown stays where it was put", async ({ page }) => {
	const editor = await stage(page);
	await editor.row(LONG);
	await page.evaluate(() => window.__rowPreview.moveTitle(0.5));
	expect(await editor.row(null)).toEqual({ ...AUTHORED, title: [0.5, 1] });
});
