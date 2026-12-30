import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Deleting clips and taking it back, on the real project store.
 *
 * An edit to a clip becomes an undo step 0.6 s after the last change, so a
 * drag is one step. A delete inside that time found the clip gone when the
 * step was due and dropped it: undo brought the clip back where it had been
 * moved to, and no further undo returned it to where it was. And
 * editor_edit_clip took one clip a call, so "delete the first and the third
 * clip" failed when a model named both (Qwen 3.5 4B, 2026-12-27).
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "delete-and-undo-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		...specBundleOutput("delete-and-undo"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__deleteTest?.edit)).toBe("function");
});

test.describe("a clip moved and deleted straight after", () => {
	for (const kind of ["title", "shape", "drawing", "sticker", "lottie", "countdown", "caption", "scene"] as const) {
		test(`${kind}: undo brings it back where it was deleted, the next undo to where it was before`, async ({ page }) => {
			const at = await page.evaluate((k) => window.__deleteTest.movedThenGone(k), kind);
			const start = at[0];
			expect(start, "where it was made").not.toBeNull();
			expect(at).toEqual([start, null, 5, start, 5, null]);
		});
	}

	for (const how of [undefined, "rippleDelete", "removeTrack", "tool"] as const) {
		test(`video clip (${how ?? "delete"}): the change before it is a step of its own`, async ({ page }) => {
			const at = await page.evaluate((h) => window.__deleteTest.movedThenGone("video", h), how);
			expect(at).toEqual([0, null, 5, 0, 5, null]);
		});
	}

	test("several captions deleted at once", async ({ page }) => {
		const at = await page.evaluate(() => window.__deleteTest.movedThenGone("caption", "removeCaptions"));
		expect(at).toEqual([1, null, 5, 1, 5, null]);
	});
});

test.describe("editor_edit_clip over several clips", () => {
	test("rippleDelete takes the first and the third, closes both gaps, and is one undo", async ({ page }) => {
		const run = await page.evaluate(() => window.__deleteTest.edit({ op: "rippleDelete", clipIds: ["one", "three"] }));
		expect(run.error).toBe("");
		expect(run.after.main).toEqual(["two@0"]);
		expect(run.result).toMatchObject({ ok: true, op: "rippleDelete", clipIds: ["one", "three"] });
		expect(run.undone).toEqual(run.before);
		expect(run.redone).toEqual(run.after);
	});

	test("delete takes a title and a video clip together, whichever field names them", async ({ page }) => {
		const run = await page.evaluate(() => window.__deleteTest.edit({ op: "delete", clipId: "two", clipIds: ["title-1", "two"] }, { titles: 2 }));
		expect(run.error).toBe("");
		expect(run.after.main).toEqual(["one@0", "three@8"]);
		expect(run.after.titles).toEqual([`${run.titles[1]}@1`]);
		expect(run.undone).toEqual(run.before);
		expect(run.redone).toEqual(run.after);
	});

	test("setVolume sets each clip named, as one undo", async ({ page }) => {
		const run = await page.evaluate(() => window.__deleteTest.edit({ op: "setVolume", clipIds: ["one", "two"], volume: 0.2 }));
		expect(run.error).toBe("");
		expect(run.volumes).toMatchObject({ one: 0.2, two: 0.2, three: 1, song: 1 });
		expect(run.volumesUndone).toMatchObject({ one: 1, two: 1, three: 1, song: 1 });
	});

	test("one clip in clipIds is that clip", async ({ page }) => {
		const run = await page.evaluate(() => window.__deleteTest.edit({ op: "split", clipIds: ["two"], time: 6 }));
		expect(run.error).toBe("");
		expect(run.after.main).toHaveLength(4);
		expect(run.result).toMatchObject({ ok: true, op: "split", clipId: "two" });
	});

	for (const [why, args, says] of [
		["a clip that is not there", { op: "delete", clipIds: ["one", "nope"] }, /No clip "nope"/],
		["a clip on a locked track", { op: "delete", clipIds: ["one", "kept"] }, /locked/i],
		["a title in a ripple", { op: "rippleDelete", clipIds: ["one", "title-1"] }, /Use "delete"/],
		["an op that takes one clip", { op: "split", clipIds: ["one", "two"], time: 2 }, /one clip/],
	] as const) {
		test(`${why}: refused before anything changes`, async ({ page }) => {
			const run = await page.evaluate((a) => window.__deleteTest.edit(a, { titles: 1 }), args as unknown as Record<string, unknown>);
			expect(run.error).toMatch(says);
			expect(run.after).toEqual(run.before);
		});
	}
});
