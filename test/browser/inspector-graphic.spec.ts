import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * The Inspector's graphic type switcher, driven by clicking it.
 *
 * The editor route requires a signed-in session, so the panel is
 * mounted directly against the real stores instead. Everything the click
 * touches after that is production code: the store action, the undo stack, the
 * ShotStack side-band and the GraphicsEngine maps.
 *
 * Source assertions can show the switcher is wired in. Only a click can show
 * that pressing "Emoji" leaves the Inspector showing the emoji controls for a
 * clip that is now a sticker — and that pressing Ctrl+Z gets the shape back.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "inspector-graphic-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		// The editor tree reaches the app through the "@/" alias.
		...specResolve(),
		// The editor tree pulls in libraries that read `process.env` at module
		// scope; there is no bundler shimming it here as Next would.
		banner: {
			js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };",
		},
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("inspector-graphic"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() =>
			page.evaluate(
				() => typeof window.__inspectorGraphicTest?.mountWithShape,
			),
		)
		.toBe("function");
});

/** Mounts the Inspector on a selected star shape and returns its clip id. */
async function mount(page: import("@playwright/test").Page): Promise<string> {
	const clipId = await page.evaluate(() =>
		window.__inspectorGraphicTest.mountWithShape(),
	);
	await expect(page.getByRole("button", { name: "Shape", exact: true })).toBeVisible();
	return clipId;
}

const kindOf = (page: import("@playwright/test").Page, clipId: string) =>
	page.evaluate((id) => window.__inspectorGraphicTest.graphicKindOf(id), clipId);

test("the Graphic section opens on the selected shape", async ({ page }) => {
	const clipId = await mount(page);

	expect(await kindOf(page, clipId)).toBe("shape");
	// Shape geometry is a control now, not a read-only badge.
	await expect(page.getByRole("button", { name: "Triangle" })).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Star", exact: true }),
	).toHaveAttribute("aria-pressed", "true");
});

test("switching to Emoji converts the clip and swaps the controls", async ({
	page,
}) => {
	const clipId = await mount(page);

	await page.getByRole("button", { name: "Emoji" }).click();

	await expect
		.poll(() => kindOf(page, clipId))
		.toBe("sticker");
	await expect(page.getByRole("button", { name: "Triangle" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "\u{1F389}" })).toBeVisible();
	expect(await page.evaluate(() => window.__inspectorGraphicTest.sidebandIds()))
		.toEqual([]);
});

test("switching to SVG offers a file import for this clip, and no generation", async ({
	page,
}) => {
	const clipId = await mount(page);

	await page.getByRole("button", { name: "SVG", exact: true }).click();

	await expect.poll(() => kindOf(page, clipId)).toBe("svg");
	// Fresh conversion still holds the placeholder, so this is the first SVG,
	// not a replacement of an existing graphic.
	await expect(
		page.getByRole("button", { name: "Import SVG File" }),
	).toBeVisible();
	// SVG generation (OmniSVG) was removed in 0654f855: nothing offers it here.
	await expect(page.getByText("Regenerate")).toHaveCount(0);
	await expect(page.getByText("Generate SVG")).toHaveCount(0);
	await expect(page.getByText("Variations")).toHaveCount(0);
});

test("picking a different shape keeps the clip a shape", async ({ page }) => {
	const clipId = await mount(page);

	await page.getByRole("button", { name: "Circle" }).click();

	await expect
		.poll(() =>
			page.evaluate(
				(id) => window.__inspectorGraphicTest.shapeTypeOf(id),
				clipId,
			),
		)
		.toBe("circle");
	expect(await kindOf(page, clipId)).toBe("shape");
});

test("undo takes the graphic back to what it was", async ({ page }) => {
	const clipId = await mount(page);

	await page.getByRole("button", { name: "Emoji" }).click();
	await expect.poll(() => kindOf(page, clipId)).toBe("sticker");

	// The conversion is recorded on a debounce, like every other property edit.
	await page.waitForTimeout(900);
	await page.evaluate(() => window.__inspectorGraphicTest.undo());

	await expect.poll(() => kindOf(page, clipId)).toBe("shape");
	expect(
		await page.evaluate(
			(id) => window.__inspectorGraphicTest.shapeTypeOf(id),
			clipId,
		),
	).toBe("star");

	await page.evaluate(() => window.__inspectorGraphicTest.redo());
	await expect.poll(() => kindOf(page, clipId)).toBe("sticker");
});
