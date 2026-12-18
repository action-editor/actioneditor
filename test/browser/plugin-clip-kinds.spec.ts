import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * A desktop plugin's clip kind in a real browser (docs/PLUGINS.md,
 * `clips.kinds`): the sample progress-bar plugin, loaded from its own files
 * in a sandboxed frame with the shipped SDK, registers its kind with
 * `clips.onRender`; the editor asks it for frames and gets ImageBitmaps back
 * that fill as the clip plays; closing the page takes the kind out again.
 */

const ROOT = path.join(import.meta.dirname, "..", "..");
const SAMPLE = path.join(ROOT, "desktop/examples/progress-bar");
let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "plugin-clip-kinds-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("plugin-clip-kinds"),
	});
	bundle = specBundle(result.outputFiles);
});

test("the progress-bar sample draws its clips, and its kind goes with its page", async ({ page }) => {
	await gotoHarness(page);
	// The plugin's files and the SDK, as the app serves them to a plugin's frame.
	const files: Record<string, [string, string]> = {
		"/plugin/index.html": [path.join(SAMPLE, "index.html"), "text/html"],
		"/plugin/main.js": [path.join(SAMPLE, "main.js"), "text/javascript"],
		"/sdk/v1.js": [path.join(ROOT, "public/sdk/v1.js"), "text/javascript"],
	};
	for (const [route, [file, type]] of Object.entries(files)) {
		await page.route(`${HARNESS_ORIGIN}${route}`, async (r) => r.fulfill({ status: 200, contentType: type, body: await readFile(file, "utf8") }));
	}
	await addSpecBundle(page, bundle);
	const manifest = JSON.parse(await readFile(path.join(SAMPLE, "plugin.json"), "utf8"));

	await page.evaluate(([m, url]) => window.__pluginKinds.start(m, url, ["clips.kinds"]), [manifest, `${HARNESS_ORIGIN}/plugin/index.html`] as const);
	const kindId = "plugin-com-example-progress-bar/progress";
	await expect.poll(() => page.evaluate(() => window.__pluginKinds.kindIds())).toEqual([kindId]);

	const data = { shape: "bar", fill: "#ff8800", track: "#ffffff40", steps: 0, showPercent: false };
	const at = (t: number, mode: "preview" | "export" = "export", extra = {}) =>
		page.evaluate(([id, d, time, m]) => window.__pluginKinds.draw(id, d, time, 400, 40, m), [kindId, { ...data, ...extra }, t, mode] as const);

	const start = await at(0);
	const half = await at(3);
	const end = await at(6, "preview");
	expect(half?.isBitmap).toBe(true);
	expect(half?.width).toBe(400);
	expect(half?.height).toBe(40);
	expect(start?.filled ?? 0).toBeLessThanOrEqual(40); // the rounded end cap only
	expect(Math.abs((half?.filled ?? 0) - 200)).toBeLessThanOrEqual(4);
	expect(end?.filled).toBeGreaterThanOrEqual(396);
	// Steps: 4 steps at 2.9 s of 6 s is one step done.
	const stepped = await at(2.9, "export", { steps: 4 });
	expect(Math.abs((stepped?.filled ?? 0) - 100)).toBeLessThanOrEqual(4);

	// The page closes (switched off): the kind is gone, so its clips are a missing kind again.
	await page.evaluate(() => window.__pluginKinds.stop());
	await expect.poll(() => page.evaluate(() => window.__pluginKinds.kindIds())).toEqual([]);
	const refused = await page.evaluate(() => window.__pluginKinds.logs.filter((l) => l.startsWith("refused")));
	expect(refused).toEqual([]);
});

test("without the clips.kinds permission the page cannot register its kind", async ({ page }) => {
	await gotoHarness(page);
	for (const [route, file] of [
		["/plugin/index.html", path.join(SAMPLE, "index.html")],
		["/plugin/main.js", path.join(SAMPLE, "main.js")],
		["/sdk/v1.js", path.join(ROOT, "public/sdk/v1.js")],
	] as const) {
		await page.route(`${HARNESS_ORIGIN}${route}`, async (r) => r.fulfill({ status: 200, contentType: route.endsWith(".html") ? "text/html" : "text/javascript", body: await readFile(file, "utf8") }));
	}
	await addSpecBundle(page, bundle);
	const manifest = JSON.parse(await readFile(path.join(SAMPLE, "plugin.json"), "utf8"));
	await page.evaluate(([m, url]) => window.__pluginKinds.start(m, url, []), [manifest, `${HARNESS_ORIGIN}/plugin/index.html`] as const);
	await expect.poll(() => page.evaluate(() => window.__pluginKinds.logs.some((l) => /refused clips\.onRender: the plugin does not have the "clips\.kinds" permission/.test(l)))).toBe(true);
	expect(await page.evaluate(() => window.__pluginKinds.kindIds())).toEqual([]);
});
