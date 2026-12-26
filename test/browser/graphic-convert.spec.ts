import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Switching a graphic's type, asserted on real pixels.
 *
 * The Node suite (`test/graphic-convert.test.ts`) proves the clip moves between
 * the engine's maps with its id, timing and transform intact. What it cannot
 * prove is the thing the user actually sees: that the converted clip still
 * *draws*. Both of the defaults a conversion invents need a browser to be worth
 * anything — the placeholder SVG is parsed with `DOMParser` and rasterized, and
 * the default emoji becomes an image the canvas has to load. A conversion that
 * silently produces an unrenderable clip looks exactly like a delete, and in
 * Node, where there is no canvas, it passes.
 */

const CLIP = { track: "track-graphics", start: 2.5, duration: 4 };

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "graphic-convert-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("graphic-convert"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() =>
			page.evaluate(() => typeof window.__graphicConvertTest?.GraphicsEngine),
		)
		.toBe("function");
});

/**
 * Walks one clip through shape → SVG → emoji → shape, rendering after each
 * step, and reports what came back.
 */
async function walkKinds(page: import("@playwright/test").Page) {
	return page.evaluate(async (clip) => {
		const { GraphicsEngine, convertAndRender } = window.__graphicConvertTest;
		const engine = new GraphicsEngine();

		const shape = engine.createShape(
			{ shapeType: "star", width: 120, height: 120 },
			clip.track,
			clip.start,
			clip.duration,
		);
		engine.updateShapeClip(shape.id, {
			transform: { position: { x: 0.25, y: 0.75 } },
			keyframes: [
				{ id: "kf-1", time: 0, property: "opacity", value: 0, easing: "linear" },
				{ id: "kf-2", time: 1, property: "opacity", value: 1, easing: "linear" },
			],
		});

		return {
			svg: await convertAndRender(engine, shape.id, "svg"),
			emoji: await convertAndRender(engine, shape.id, "sticker"),
			backToShape: await convertAndRender(engine, shape.id, "shape"),
			originalId: shape.id,
		};
	}, CLIP);
}

test("every kind a graphic converts into draws something", async ({ page }) => {
	const { svg, emoji, backToShape } = await walkKinds(page);

	expect(svg.type).toBe("svg");
	expect(svg.coverage).toBeGreaterThan(0.01);

	expect(emoji.type).toBe("emoji");
	expect(emoji.coverage).toBeGreaterThan(0.01);

	expect(backToShape.type).toBe("shape");
	expect(backToShape.coverage).toBeGreaterThan(0.01);
});

test("a converted graphic stays the same clip", async ({ page }) => {
	const { svg, emoji, backToShape, originalId } = await walkKinds(page);

	for (const probe of [svg, emoji, backToShape]) {
		expect(probe.id).toBe(originalId);
		expect(probe.trackId).toBe(CLIP.track);
		expect(probe.startTime).toBe(CLIP.start);
		expect(probe.duration).toBe(CLIP.duration);
		expect(probe.position).toEqual({ x: 0.25, y: 0.75 });
		expect(probe.keyframes).toBe(2);
	}
});

for (const turned of [false, true]) {
	test(`a frame without a fill is hollow in the preview and in the export${turned ? ", turned in space too" : ""}`, async ({ page }) => {
		const { preview, exported } = await page.evaluate((t) => window.__graphicConvertTest.hollowFrame(t), turned);
		expect(preview.edge, "the preview draws its outline").toBeGreaterThan(200);
		expect(preview.middle, "the preview leaves its middle open").toBe(0);
		expect(exported.edge, "the export draws its outline").toBeGreaterThan(200);
		expect(exported.middle, "the export leaves its middle open").toBe(0);
	});
}
