import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, servePublicAssets, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The preview draws a presenter live and the export plays the video baked of it, so both have to be
 * framed alike. Presenters are framed by the head now (test/presenter-framing.test.ts has all of them);
 * a clip baked before that shows the top of David's hat in its video, and must not look right in the
 * preview only.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "presenter-framing-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("presenter-framing"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test("a presenter is previewed as its video was framed, now and before", async ({ page }) => {
	await gotoHarness(page);
	await servePublicAssets(page, "/avatars");
	await addSpecBundle(page, bundle);
	const above = await page.evaluate(async () => ({
		filmed: await window.__presenter.filmed(),
		now: await window.__presenter.previewed({ framing: "head" }),
		before: await window.__presenter.previewed({}),
	}));
	expect(above.filmed, "there is room above the hat").toBeGreaterThan(20);
	expect(above.filmed, "and not too much of it").toBeLessThan(120);
	expect(Math.abs(above.now - above.filmed), JSON.stringify(above)).toBeLessThan(6);
	expect(above.before, "the hat fills the picture to the top").toBe(0);
});
