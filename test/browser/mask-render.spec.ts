import { build } from "esbuild";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * Mask compositing, asserted on real pixels.
 *
 * The Node suite (`test/mask-engine.test.ts`) stubs OffscreenCanvas, so it can
 * only check that the right calls happen in the right order against the right
 * buffers. Every bug this file targets is invisible at that level:
 *
 *   - The inversion bug filled the shape *black* and composited with
 *     `destination-in`. Black is still fully opaque, so nothing was masked out —
 *     yet the call sequence was identical to a correct inversion.
 *   - Feathering is `ctx.filter = blur(...)`, which a stub cannot produce.
 *   - Opacity and multi-mask union are alpha arithmetic, not call structure.
 *
 * So these run in a real Chromium and read back `getImageData`.
 */

const CANVAS = { width: 200, height: 100 };
const CLIP_ID = "clip-under-test";

/** Left half of the canvas, in the engine's normalized path space. */
const LEFT_HALF = {
	type: "rectangle" as const,
	x: 0,
	y: 0,
	width: 0.5,
	height: 1,
};

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "mask-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		// Keeps assertion failures pointing at real source positions.
		...specBundleOutput("mask-render"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__maskTest?.MaskEngine))
		.toBe("function");
});

/**
 * Fills a canvas with opaque red through the mask compositor and reads back
 * specific pixels, plus whether masking actually engaged.
 *
 * `setup` runs inside the page against the real engine, so each test configures
 * masks exactly as the app would.
 */
async function renderAndSample(
	page: import("@playwright/test").Page,
	setup: string,
	samples: Array<{ x: number; y: number }>,
) {
	return page.evaluate(
		({ canvas, clipId, setupSrc, points }) => {
			const { MaskEngine, drawClipWithMasks, clearMaskCompositorPool } =
				window.__maskTest;
			// Pooled isolation buffers are shared across draws; start each case clean.
			clearMaskCompositorPool();

			const engine = new MaskEngine({
				width: canvas.width,
				height: canvas.height,
			});

			// biome-ignore lint/security/noGlobalEval: test-only, drives the real engine from the spec
			const configure = eval(`(engine, clipId) => { ${setupSrc} }`) as (
				e: unknown,
				c: string,
			) => void;
			configure(engine, clipId);

			const target = document.createElement("canvas");
			target.width = canvas.width;
			target.height = canvas.height;
			const ctx = target.getContext("2d");
			if (!ctx) throw new Error("no 2d context");

			const masked = drawClipWithMasks(
				ctx,
				{
					maskEngine: engine,
					clipId,
					canvasWidth: canvas.width,
					canvasHeight: canvas.height,
				},
				(drawCtx) => {
					drawCtx.fillStyle = "#ff0000";
					drawCtx.fillRect(0, 0, canvas.width, canvas.height);
				},
			);

			const read = ctx.getImageData(0, 0, canvas.width, canvas.height);
			const pixels = points.map(({ x, y }) => {
				const i = (y * canvas.width + x) * 4;
				return {
					r: read.data[i],
					g: read.data[i + 1],
					b: read.data[i + 2],
					a: read.data[i + 3],
				};
			});

			return { masked, pixels };
		},
		{ canvas: CANVAS, clipId: CLIP_ID, setupSrc: setup, points: samples },
	);
}

test("a rectangle mask keeps covered pixels and cuts the rest", async ({
	page,
}) => {
	const { masked, pixels } = await renderAndSample(
		page,
		`engine.createShapeMask(clipId, ${JSON.stringify(LEFT_HALF)});`,
		[
			{ x: 50, y: 50 }, // inside the mask
			{ x: 150, y: 50 }, // outside the mask
		],
	);

	expect(masked).toBe(true);

	const [inside, outside] = pixels;
	expect(inside.a).toBe(255);
	expect(inside.r).toBe(255);
	// The whole point of masking: uncovered area must be erased, not merely dim.
	expect(outside.a).toBe(0);
});

test("inverting a mask swaps which pixels survive", async ({ page }) => {
	const { masked, pixels } = await renderAndSample(
		page,
		`const m = engine.createShapeMask(clipId, ${JSON.stringify(LEFT_HALF)});
		 engine.setInverted(m.id, true);`,
		[
			{ x: 50, y: 50 }, // inside the shape -> removed once inverted
			{ x: 150, y: 50 }, // outside the shape -> kept once inverted
		],
	);

	expect(masked).toBe(true);

	const [insideShape, outsideShape] = pixels;
	// Regression guard: the old black-fill inversion left this at 255.
	expect(insideShape.a).toBe(0);
	expect(outsideShape.a).toBe(255);
	expect(outsideShape.r).toBe(255);
});

test("feathering produces a soft edge instead of a hard one", async ({
	page,
}) => {
	const hard = await renderAndSample(
		page,
		`engine.createShapeMask(clipId, ${JSON.stringify(LEFT_HALF)});`,
		sampleAcrossEdge(),
	);
	const soft = await renderAndSample(
		page,
		`const m = engine.createShapeMask(clipId, ${JSON.stringify(LEFT_HALF)});
		 engine.setFeathering(m.id, 12);`,
		sampleAcrossEdge(),
	);

	const partial = (r: { a: number }) => r.a > 0 && r.a < 255;

	// A hard edge is binary across the boundary; a feathered one ramps.
	expect(hard.pixels.some(partial)).toBe(false);
	expect(soft.pixels.filter(partial).length).toBeGreaterThan(2);
});

test("mask opacity scales the alpha it keeps", async ({ page }) => {
	const { pixels } = await renderAndSample(
		page,
		`const m = engine.createShapeMask(clipId, ${JSON.stringify(LEFT_HALF)});
		 engine.setOpacity(m.id, 0.5);`,
		[{ x: 50, y: 50 }],
	);

	// Half-transparent rather than fully kept or fully cut.
	expect(pixels[0].a).toBeGreaterThan(100);
	expect(pixels[0].a).toBeLessThan(160);
});

test("two masks on one clip union their coverage", async ({ page }) => {
	const rightEdge = {
		type: "rectangle" as const,
		x: 0.8,
		y: 0,
		width: 0.2,
		height: 1,
	};

	const { pixels } = await renderAndSample(
		page,
		`engine.createShapeMask(clipId, ${JSON.stringify(LEFT_HALF)});
		 engine.createShapeMask(clipId, ${JSON.stringify(rightEdge)});`,
		[
			{ x: 50, y: 50 }, // first mask
			{ x: 190, y: 50 }, // second mask
			{ x: 130, y: 50 }, // covered by neither
		],
	);

	const [first, second, neither] = pixels;
	expect(first.a).toBe(255);
	expect(second.a).toBe(255);
	expect(neither.a).toBe(0);
});

test("a clip with no masks draws straight through", async ({ page }) => {
	const { masked, pixels } = await renderAndSample(
		page,
		`/* no masks configured */`,
		[
			{ x: 10, y: 10 },
			{ x: 190, y: 90 },
		],
	);

	// Signals the compositor skipped isolation entirely.
	expect(masked).toBe(false);
	for (const p of pixels) {
		expect(p.a).toBe(255);
		expect(p.r).toBe(255);
	}
});

/** Pixels stepping across the mask's right boundary at x = 100. */
function sampleAcrossEdge(): Array<{ x: number; y: number }> {
	const points: Array<{ x: number; y: number }> = [];
	for (let x = 92; x <= 108; x++) points.push({ x, y: 50 });
	return points;
}
