import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * A clip pinned to a tracked object rides on it: in the right place through the footage's own crop,
 * fit, zoom and speed, growing and turning with the object. The pin used to be written down and
 * read by nothing that draws, so the clip stayed where it was while the tool answered ok, and text
 * and shapes, the clips one pins, were refused.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "pin-to-track-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("pin-to-track"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

type Api = Window["__pins"];

/** A project with the tracked footage on it. The object goes from (480, 270) at second 1 to (1440, 810) at second 5. */
async function open(page: Page, ...args: Parameters<Api["open"]>) {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__pins?.open)).toBe("function");
	await page.evaluate((a) => window.__pins.open(...a), args);
	const footage = await page.evaluate(() => window.__pins.footage());
	return {
		footage,
		add: (...a: Parameters<Api["add"]>) => page.evaluate((x) => window.__pins.add(...x), a),
		at: (clip: string, time: number) => page.evaluate(([c, t]) => window.__pins.drawnAt(c as string, t as number), [clip, time]),
		tool: (args: Record<string, unknown>) => page.evaluate((x) => window.__pins.tool(x), args),
		pin: (clip: string, options: Record<string, unknown> = {}) => page.evaluate((x) => window.__pins.tool(x), { op: "attach", clipId: footage, elementId: clip, ...options }),
		motion: (clip: string, motion: Record<string, string>) => page.evaluate(([c, m]) => window.__pins.motion(c as string, m as Record<string, string>), [clip, motion] as const),
		look: (look: "punchy") => page.evaluate((l) => window.__pins.look(l), look),
		undo: () => page.evaluate(() => window.__pins.undo()),
	};
}

for (const kind of ["text", "leftText", "shape", "picture"] as const) {
	test(`a pinned ${kind} moves, grows and turns with the object`, async ({ page }) => {
		const { add, pin, at } = await open(page, 1920, 1080);
		const clip = await add(kind);
		const rest = await at(clip, 3);

		expect(await pin(clip)).toMatchObject({ ok: true, follows: ["position", "scale", "rotation"] });

		const size = rest?.scale ?? 1;
		expect(await at(clip, 1)).toEqual({ x: 480, y: 270, scale: size, rotation: 0 });
		expect(await at(clip, 3)).toEqual({ x: 960, y: 540, scale: size * 1.5, rotation: 45 });
		// The track ends at second 5; the clip stays with where the object was last seen.
		expect(await at(clip, 5.5)).toEqual({ x: 1440, y: 810, scale: size * 2, rotation: 90 });
	});
}

test("the path is the object's on the canvas: through the footage's crop, fit, zoom and speed", async ({ page }) => {
	const place = async (width: number, height: number, transform = {}, speed = 1) => {
		const { add, pin, at } = await open(page, width, height, transform, speed);
		const clip = await add("text", 1, 4);
		await pin(clip);
		return [await at(clip, 1), await at(clip, 2)].map((p) => p && [p.x, p.y]);
	};

	// A quarter of the way at second 2: (720, 405) in the video.
	expect(await place(960, 540)).toEqual([[240, 135], [360, 202.5]]);
	// Twice the speed: half of the way.
	expect(await place(960, 540, {}, 2)).toEqual([[240, 135], [480, 270]]);
	// The whole picture in the right half, 960 x 540 in the middle of its height.
	expect(await place(1920, 1080, { fitBox: { x: 0.5, y: 0, w: 0.5, h: 1 }, fitMode: "contain" })).toEqual([[1200, 405], [1320, 472.5]]);
	// Half size, moved 100 to the right.
	expect(await place(1920, 1080, { scale: { x: 0.5, y: 0.5 }, position: { x: 100, y: 0 } })).toEqual([[820, 405], [940, 472.5]]);
	// The left upper quarter of the picture over the whole canvas.
	expect(await place(1920, 1080, { crop: { x: 0, y: 0, width: 0.5, height: 0.5 }, fitBox: { x: 0, y: 0, w: 1, h: 1 } })).toEqual([[960, 540], [1440, 810]]);
});

test("a point of the picture is where both the preview and the export draw it", async ({ page }) => {
	await open(page, 1920, 1080);
	const [wide, tall] = [[640, 360], [270, 480]] as Array<[number, number]>;
	const crop = { x: 0.1, y: 0.2, width: 0.6, height: 0.7 };
	const cases: Array<[Parameters<Api["lands"]>[0], Parameters<Api["lands"]>[1], [number, number]]> = [
		[{}, "contain", tall],
		[{}, "cover", tall],
		[{ position: { x: 20, y: -30 }, scale: { x: 0.6, y: 0.6 }, rotation: 30 }, "contain", tall],
		[{ position: { x: -15, y: 10 }, scale: { x: 1.2, y: 0.8 }, rotation: -20, anchor: { x: 0.4, y: 0.6 } }, "contain", wide],
		[{ crop }, "contain", wide],
		[{ crop }, "cover", wide],
		[{ fitBox: { x: 0.1, y: 0.1, w: 0.5, h: 0.8 }, fitMode: "contain" }, "contain", wide],
		[{ fitBox: { x: 0.1, y: 0.1, w: 0.5, h: 0.8 }, fitMode: "cover", crop, scale: { x: 0.9, y: 0.9 }, position: { x: 5, y: 5 }, rotation: 10 }, "contain", wide],
	];
	for (const [transform, fit, canvas] of cases) {
		const found = await page.evaluate((a) => window.__pins.lands(...a), [transform, fit, [640, 360], canvas, { x: 270, y: 190 }] as Parameters<Api["lands"]>);
		for (const drawn of [found?.exported, found?.previewed]) {
			const label = JSON.stringify({ transform, fit, canvas, found });
			expect(Math.abs((drawn?.x ?? Number.NaN) - (found?.mapped.x ?? 0)), label).toBeLessThan(1.5);
			expect(Math.abs((drawn?.y ?? Number.NaN) - (found?.mapped.y ?? 0)), label).toBeLessThan(1.5);
		}
	}
});

test("a clip sits beside the object when asked, and follows only what is asked", async ({ page }) => {
	const { add, pin, at } = await open(page, 1920, 1080);
	const clip = await add("text");
	expect(await pin(clip, { offsetX: 100, offsetY: -50, applyScale: false, applyRotation: false })).toMatchObject({ follows: ["position"] });
	expect(await at(clip, 3)).toEqual({ x: 1060, y: 490, scale: 1, rotation: 0 });
	// Pinned again without the offset, it is on the object.
	await pin(clip);
	expect(await at(clip, 3)).toEqual({ x: 960, y: 540, scale: 1.5, rotation: 45 });
});

test("unpinned or undone, a clip is where it was", async ({ page }) => {
	const { add, pin, at, tool, undo, motion } = await open(page, 1920, 1080);
	const clip = await add("text");
	const rest = await at(clip, 3);
	await pin(clip);
	expect(await at(clip, 3)).not.toEqual(rest);
	await tool({ op: "detach", elementId: clip });
	expect(await at(clip, 3)).toEqual(rest);

	await pin(clip);
	await undo();
	expect(await at(clip, 3)).toEqual(rest);
	// A motion given to it now does not bring the undone pin back.
	await motion(clip, { enter: "fade" });
	expect((await at(clip, 3))?.x).toBe((await at(clip, 4))?.x);
});

test("a pinned clip stays on the object when it is given a motion, or the look changes", async ({ page }) => {
	const { add, pin, at, motion, look } = await open(page, 1920, 1080);
	const clip = await add("text");
	await pin(clip, { applyScale: false, applyRotation: false });
	const onObject = async () => {
		const { x, y } = (await at(clip, 3)) ?? {};
		return [x, y];
	};
	await motion(clip, { enter: "slide" });
	expect(await onObject()).toEqual([960, 540]);
	await look("punchy");
	expect(await onObject()).toEqual([960, 540]);
	// Sent somewhere else, it goes there.
	await motion(clip, { rest: "lower" });
	expect(await onObject()).not.toEqual([960, 540]);
});

test("in the Inspector a person chooses the clip that follows, moves it off the object, and takes it off again", async ({ page }) => {
	const { add, at } = await open(page, 1920, 1080);
	const [label, late] = [await add("text"), await add("shape", 8, 2)];
	const rest = await at(label, 3);
	await page.evaluate(() => window.__pins.inspect());

	const choice = page.getByLabel("Clip that follows");
	const apply = page.getByRole("button", { name: "Apply Tracking to Clip" });
	await expect(choice.locator("option")).toHaveText(["Choose a clip", "Text · The car", "Shape · 00:00:08:00"]);
	await expect(apply).toBeDisabled();

	await choice.selectOption(label);
	await apply.click();
	await expect(page.getByText("Tracking Applied")).toBeVisible();
	expect(await at(label, 3)).toEqual({ x: 960, y: 540, scale: 1.5, rotation: 45 });
	await page.getByLabel("X Offset").fill("100");
	await page.getByLabel("Rotation").click();
	await expect.poll(() => at(label, 3)).toEqual({ x: 1060, y: 540, scale: 1.5, rotation: 0 });

	await page.getByRole("button", { name: "Remove Tracking" }).click();
	await expect(page.getByText("Tracking Applied")).toBeHidden();
	expect(await at(label, 3)).toEqual(rest);

	await choice.selectOption(late);
	await apply.click();
	await expect(page.getByRole("alert")).toContainText("never on screen together");
});

test("says what cannot be pinned", async ({ page }) => {
	const { footage, add, pin } = await open(page, 1920, 1080);
	expect((await pin(footage)).error).toContain("its own picture");
	const late = await add("text", 8, 2);
	expect((await pin(late)).error).toContain("never on screen together");
	expect((await pin("no-such-clip")).error).toContain("no-such-clip");
	expect((await pin(late, { trackId: "no-such-track" })).error).toContain("no-such-track");
});
