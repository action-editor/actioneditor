import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * AAC sound in a browser that cannot encode AAC, as Chrome on Linux cannot.
 *
 * On a person's free Space a clip cut out of its source came back silent, so
 * no video could be made from a clip idea there, and every exported MP4 had
 * Opus sound (2026-12-26). test/aac-encoder.test.ts runs the app's encoder in
 * Node; this runs the two paths that lost the sound, with the picture beside it.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "aac-sound-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("aac-sound"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__aacSound?.cut)).toBe("function");
	await page.evaluate(() => window.__aacSound.withoutAac());
});

test("a clip cut out of its source keeps its sound", async ({ page }) => {
	const file = await page.evaluate(() => window.__aacSound.cut());
	expect(file.videoCodec).toBe("avc");
	expect(file.codec).toBe("aac");
	expect(file.duration).toBeCloseTo(2, 1);
	// 0.5 is where the cut starts and 1 where the tone does.
	if (file.peak !== null) {
		expect(file.peak).toBeGreaterThan(0.3);
		expect(file.starts).toBeGreaterThan(0.48);
		expect(file.starts).toBeLessThan(0.56);
	}
});

test("an exported MP4 has AAC sound, in step with its picture", async ({ page }) => {
	const file = await page.evaluate(() => window.__aacSound.exported());
	expect(file.videoCodec).toBe("avc");
	expect(file.codec).toBe("aac");
	expect(file.duration).toBeCloseTo(3, 1);
	if (file.peak !== null) {
		expect(file.peak).toBeGreaterThan(0.3);
		// The encoder's silent lead-in is skipped, so the tone starts where it did.
		expect(file.starts).toBeGreaterThan(0.985);
		expect(file.starts).toBeLessThan(1.015);
	}
});
