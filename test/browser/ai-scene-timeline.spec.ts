import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The timeline `+` menu, asserted on the store the lanes actually render from.
 *
 * Picking "AI Scene" or "AI Image" has to leave a block behind: the whole point
 * of the pending placeholder is that a generation which sits in a queue for
 * minutes still looks like something happened. A silent no-op here is
 * indistinguishable to the user from a broken button, and it cannot be caught in
 * Node — `addClip` runs the action executor over a `structuredClone`d project,
 * which needs a real browser.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "ai-scene-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		...specBundleOutput("ai-scene-timeline"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__aiSceneTest?.createAiScene))
		.toBe("function");
});

test("adding an AI Scene puts a block on the video lane", async ({ page }) => {
	const result = await page.evaluate(async () => {
		const t = window.__aiSceneTest;
		const { video } = await t.freshProject();
		const scene = await t.createAiScene({
			trackId: video,
			startTime: 3,
			mode: "t2v",
		});
		const lane = t.lanes().find((l) => l.trackId === video);
		return {
			sceneClipId: scene.clipId,
			clips: lane?.clips ?? [],
			recipeClipIds: t.readAiRecipes().aiScenes[scene.sceneId]?.clipIds ?? [],
		};
	});

	expect(result.clips).toHaveLength(1);
	expect(result.clips[0].id).toBe(result.sceneClipId);
	expect(result.clips[0].startTime).toBe(3);
	// A zero-length block is invisible, which reads as "the button did nothing".
	expect(result.clips[0].duration).toBeGreaterThan(0);
	expect(result.recipeClipIds).toEqual([result.sceneClipId]);
});

test("adding an AI Image puts a block on the image lane", async ({ page }) => {
	const result = await page.evaluate(async () => {
		const t = window.__aiSceneTest;
		const { image } = await t.freshProject();
		const created = await t.createAiImage({
			trackId: image,
			startTime: 0,
			recipe: { mode: "t2i", prompt: "", status: "idle" },
		});
		const lane = t.lanes().find((l) => l.trackId === image);
		return {
			clipId: created.clipId,
			clips: lane?.clips ?? [],
			hasRecipe: Boolean(t.readAiRecipes().aiImages[created.clipId]),
		};
	});

	expect(result.clips).toHaveLength(1);
	expect(result.clips[0].id).toBe(result.clipId);
	expect(result.clips[0].duration).toBeGreaterThan(0);
	expect(result.hasRecipe).toBe(true);
});

test("an AI block that has not generated yet survives the save boundary", async ({
	page,
}) => {
	// It looks exactly like a failed generation — placeholder, pending, no blob,
	// no URL — so the save-time stripper used to take it, and with it the prompt
	// and stills the user had just typed.
	const result = await page.evaluate(async () => {
		const t = window.__aiSceneTest;
		const { video, image } = await t.freshProject();
		const scene = await t.createAiScene({
			trackId: video,
			startTime: 0,
			mode: "t2v",
			motionPrompt: "a slow push in",
		});
		const img = await t.createAiImage({
			trackId: image,
			startTime: 0,
			recipe: { mode: "t2i", prompt: "a red door", status: "idle" },
		});
		const saved = t.lanesAfterSave();
		return {
			sceneClipId: scene.clipId,
			imageClipId: img.clipId,
			savedClipIds: saved.flatMap((l) => l.clips.map((c) => c.id)),
		};
	});

	expect(result.savedClipIds).toContain(result.sceneClipId);
	expect(result.savedClipIds).toContain(result.imageClipId);
});

test("a second hop lands after the first, not on top of it", async ({
	page,
}) => {
	const result = await page.evaluate(async () => {
		const t = window.__aiSceneTest;
		const { video } = await t.freshProject();
		const scene = await t.createAiScene({
			trackId: video,
			startTime: 0,
			mode: "t2v",
		});
		await t.addAiSceneHop(scene.sceneId);
		const lane = t.lanes().find((l) => l.trackId === video);
		return { clips: lane?.clips ?? [] };
	});

	expect(result.clips).toHaveLength(2);
	const [first, second] = [...result.clips].sort(
		(a, b) => a.startTime - b.startTime,
	);
	expect(second.startTime).toBeCloseTo(first.startTime + first.duration, 3);
});
