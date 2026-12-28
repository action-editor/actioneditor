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

async function stage(page: Page, length: "source" | "fixed" = "source", nothingAfter = false) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__rowPreview?.row)).toBe("function");
	for (const [url, seconds] of [[LONG, 6], [SHORT, 2]] as const) {
		const body = Buffer.from(await page.evaluate((s) => window.__rowPreview.clipBytes(s), seconds));
		await page.route(url, (route) => route.fulfill({ status: 200, contentType: "video/webm", headers: { "access-control-allow-origin": "*" }, body }));
	}
	await page.evaluate(([len, alone]) => window.__rowPreview.template(len, alone), [length, nothingAfter] as const);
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

test("a clip shorter than its place in the template ends the video with it, when nothing goes on after it", async ({ page }) => {
	const editor = await stage(page, "fixed", true);
	const authored = { ...AUTHORED, mark: [null, null], card: [null, null], seconds: 4 };
	expect(await editor.layout()).toEqual(authored);
	expect(await editor.row(SHORT)).toEqual({ ...authored, footage: [0, 2, 0], seconds: 2 });
	expect(await editor.row(LONG), "a longer one is cut to its place").toEqual({ ...authored, footage: [0, 4, 0] });
	expect(await editor.row(null)).toEqual(authored);
});

test("with a card after it the video keeps its length", async ({ page }) => {
	const editor = await stage(page, "fixed");
	expect(await editor.row(SHORT)).toEqual({ ...AUTHORED, footage: [0, 4, 0] });
});

test("a clip played faster lasts as long as its file does at that speed", async ({ page }) => {
	const editor = await stage(page);
	await page.evaluate(() => window.__rowPreview.speed(2));
	const footage = () => page.evaluate(() => window.__rowPreview.footage());
	expect(await footage()).toEqual([0, 2, 2, 6]);
	await editor.row(LONG);
	expect(await footage()).toEqual([0, 3, 0, 6]);
	await editor.row(null);
	expect(await footage(), "and plays all of the template's own part again").toEqual([0, 2, 2, 6]);
});
