import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * Photo compositing, asserted on real pixels.
 *
 * Every bug this file targets is invisible to a call-structure test:
 *
 *   - `renderComposite` drew `layer.content` directly and ignored
 *     `layer.adjustments`, so an adjustment was created, stored, listed, saved,
 *     and never rendered. The engine calls were identical either way.
 *   - The retouch tools returned a new `ImageBitmap` that nothing wrote back, so
 *     a heal "succeeded" and the composite was unchanged.
 *   - Flatten and the blob export are `OffscreenCanvas` work that Node's stub
 *     cannot produce at all.
 *
 * So these run in a real Chromium and read back `getImageData`. This is the
 * proof that a photo edit reaches a rendered frame — the composite blob is
 * exactly what `exportPhotoToMediaLibrary` wraps in a `File` and imports, so a
 * pixel that changes here is a pixel that changes on the timeline.
 */

const SIZE = 64;

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "photo-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("photo-composite"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__photoTest?.PhotoEngine))
		.toBe("function");
});

type Pixel = { r: number; g: number; b: number; a: number };

/**
 * Build a photo project from a mid-grey image, let `setup` edit it, and read
 * back the composite's pixels.
 *
 * Mid-grey because every adjustment moves off it in a direction that can be
 * asserted: pure black or white saturate and hide a filter that ran the wrong
 * way.
 */
async function composite(
	page: import("@playwright/test").Page,
	setupSrc: string,
	samples: Array<{ x: number; y: number }>,
): Promise<{ pixels: Pixel[]; layerCount: number }> {
	return page.evaluate(
		async ({ size, src, points }) => {
			const { PhotoEngine, getPhotoAdjustmentEngine, getRetouchingEngine } =
				window.__photoTest;
			const engine = new PhotoEngine();

			const paint = (fill: string): Promise<ImageBitmap> => {
				const canvas = new OffscreenCanvas(size, size);
				const ctx = canvas.getContext("2d");
				if (!ctx) throw new Error("no 2d context");
				ctx.fillStyle = fill;
				ctx.fillRect(0, 0, size, size);
				return createImageBitmap(canvas);
			};

			const base = await paint("rgb(128, 128, 128)");
			let project = engine.importPhoto(
				engine.createProject(size, size, "Test"),
				base,
			);

			// biome-ignore lint/security/noGlobalEval: test-only, drives the real engines from the spec
			const configure = eval(`(async (ctx) => { ${src} })`) as (ctx: {
				engine: InstanceType<typeof PhotoEngine>;
				project: typeof project;
				adjustments: ReturnType<typeof getPhotoAdjustmentEngine>;
				retouching: ReturnType<typeof getRetouchingEngine>;
				paint: typeof paint;
			}) => Promise<typeof project | void>;

			const edited = await configure({
				engine,
				project,
				adjustments: getPhotoAdjustmentEngine(),
				retouching: getRetouchingEngine(),
				paint,
			});
			if (edited) project = edited;

			const result = await engine.renderComposite(project);
			const canvas = new OffscreenCanvas(result.width, result.height);
			const ctx = canvas.getContext("2d");
			if (!ctx) throw new Error("no 2d context");
			ctx.drawImage(result, 0, 0);
			const read = ctx.getImageData(0, 0, result.width, result.height);

			return {
				layerCount: project.layers.length,
				pixels: points.map(({ x, y }) => {
					const i = (y * result.width + x) * 4;
					return {
						r: read.data[i],
						g: read.data[i + 1],
						b: read.data[i + 2],
						a: read.data[i + 3],
					};
				}),
			};
		},
		{ size: SIZE, src: setupSrc, points: samples },
	);
}

const CENTRE = [{ x: 32, y: 32 }];

test("a composite with no edits is the image", async ({ page }) => {
	const { pixels } = await composite(page, "", CENTRE);
	expect(pixels[0].r).toBe(128);
	expect(pixels[0].a).toBe(255);
});

test("a brightness adjustment changes the rendered pixels", async ({ page }) => {
	const { pixels } = await composite(
		page,
		`return ctx.adjustments.addAdjustmentToLayer(
			ctx.project,
			ctx.project.layers[0].id,
			ctx.adjustments.createAdjustment("brightness", { value: 0.5 }),
		);`,
		CENTRE,
	);

	// The regression this file exists for: the composite used to ignore
	// layer.adjustments entirely, leaving this at 128.
	expect(pixels[0].r).toBeGreaterThan(150);
});

test("a darkening adjustment moves the other way", async ({ page }) => {
	const { pixels } = await composite(
		page,
		`return ctx.adjustments.addAdjustmentToLayer(
			ctx.project,
			ctx.project.layers[0].id,
			ctx.adjustments.createAdjustment("exposure", { value: -1 }),
		);`,
		CENTRE,
	);

	// A filter applied with the wrong sign is the failure a "did it change?"
	// assertion would pass.
	expect(pixels[0].r).toBeLessThan(120);
});

test("a disabled adjustment renders as if it were not there", async ({ page }) => {
	const { pixels } = await composite(
		page,
		`const withAdj = ctx.adjustments.addAdjustmentToLayer(
			ctx.project,
			ctx.project.layers[0].id,
			ctx.adjustments.createAdjustment("brightness", { value: 0.5 }),
		);
		return {
			...withAdj,
			layers: withAdj.layers.map((l) => ({
				...l,
				adjustments: l.adjustments.map((a) => ({ ...a, enabled: false })),
			})),
		};`,
		CENTRE,
	);

	expect(pixels[0].r).toBe(128);
});

test("stacked adjustments both apply", async ({ page }) => {
	const one = await composite(
		page,
		`return ctx.adjustments.addAdjustmentToLayer(
			ctx.project,
			ctx.project.layers[0].id,
			ctx.adjustments.createAdjustment("brightness", { value: 0.2 }),
		);`,
		CENTRE,
	);
	const two = await composite(
		page,
		`const layerId = ctx.project.layers[0].id;
		const first = ctx.adjustments.addAdjustmentToLayer(
			ctx.project,
			layerId,
			ctx.adjustments.createAdjustment("brightness", { value: 0.2 }),
		);
		return ctx.adjustments.addAdjustmentToLayer(
			first,
			layerId,
			ctx.adjustments.createAdjustment("brightness", { value: 0.2 }),
		);`,
		CENTRE,
	);

	// A cache keyed on the layer rather than on its adjustment list would serve
	// the first result for the second stack.
	expect(two.pixels[0].r).toBeGreaterThan(one.pixels[0].r);
});

test("a hidden layer is not drawn", async ({ page }) => {
	const { pixels } = await composite(
		page,
		`const white = await ctx.paint("rgb(255, 255, 255)");
		const added = ctx.engine.addLayer(ctx.project, {
			name: "Cover",
			type: "image",
			content: white,
		});
		return ctx.engine.setLayerVisibility(added, added.layers[1].id, false);`,
		CENTRE,
	);

	expect(pixels[0].r).toBe(128);
});

test("layer opacity blends toward the layer below", async ({ page }) => {
	const { pixels } = await composite(
		page,
		`const white = await ctx.paint("rgb(255, 255, 255)");
		const added = ctx.engine.addLayer(ctx.project, {
			name: "Cover",
			type: "image",
			content: white,
		});
		return ctx.engine.setLayerOpacity(added, added.layers[1].id, 0.5);`,
		CENTRE,
	);

	// Half way between the grey base and the white cover.
	expect(pixels[0].r).toBeGreaterThan(175);
	expect(pixels[0].r).toBeLessThan(215);
});

test("multiply darkens rather than replacing", async ({ page }) => {
	const { pixels } = await composite(
		page,
		`const grey = await ctx.paint("rgb(128, 128, 128)");
		return ctx.engine.addLayer(ctx.project, {
			name: "Multiply",
			type: "image",
			content: grey,
			blendMode: "multiply",
		});`,
		CENTRE,
	);

	// 128 * 128 / 255 ≈ 64. A blend mode that fell through to source-over would
	// leave this at 128, which is the mid-tone bug the audit found elsewhere.
	expect(pixels[0].r).toBeGreaterThan(50);
	expect(pixels[0].r).toBeLessThan(80);
});

test("a retouch stroke written back changes the composite", async ({ page }) => {
	const { pixels } = await composite(
		page,
		`const layerId = ctx.project.layers[0].id;
		// A red blemish to heal, so the healed pixels are unambiguous.
		const canvas = new OffscreenCanvas(64, 64);
		const c2d = canvas.getContext("2d");
		c2d.fillStyle = "rgb(128, 128, 128)";
		c2d.fillRect(0, 0, 64, 64);
		c2d.fillStyle = "rgb(255, 0, 0)";
		c2d.fillRect(28, 28, 8, 8);
		const blemished = await createImageBitmap(canvas);
		const withBlemish = ctx.engine.setLayerContent(ctx.project, layerId, blemished, "pixels-1");

		const healed = await ctx.retouching.spotHeal(blemished, 32, 32, 10);
		return ctx.engine.setLayerContent(withBlemish, layerId, healed, "pixels-2");`,
		[
			{ x: 32, y: 32 }, // healed
			{ x: 4, y: 4 }, // untouched
		],
	);

	const [healed, untouched] = pixels;
	// The write-back is the whole point: without it the red square survives.
	expect(healed.r).toBeLessThan(220);
	expect(healed.g).toBeGreaterThan(40);
	expect(untouched.r).toBe(128);
});

test("flatten bakes the adjustment into one layer", async ({ page }) => {
	const { pixels, layerCount } = await composite(
		page,
		`const layerId = ctx.project.layers[0].id;
		const withAdj = ctx.adjustments.addAdjustmentToLayer(
			ctx.project,
			layerId,
			ctx.adjustments.createAdjustment("brightness", { value: 0.5 }),
		);
		const flat = await ctx.engine.flattenLayers(withAdj);
		// The bake has to survive losing the adjustment list, or flatten discards
		// the edit it was meant to make permanent.
		return {
			...flat,
			layers: flat.layers.map((l) => ({ ...l, adjustments: [] })),
		};`,
		CENTRE,
	);

	expect(layerCount).toBe(1);
	expect(pixels[0].r).toBeGreaterThan(150);
});

test("the exported blob is a real image of the composite", async ({ page }) => {
	const exported = await page.evaluate(async (size) => {
		const { PhotoEngine, getPhotoAdjustmentEngine } = window.__photoTest;
		const engine = new PhotoEngine();
		const adjustments = getPhotoAdjustmentEngine();

		const canvas = new OffscreenCanvas(size, size);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("no 2d context");
		ctx.fillStyle = "rgb(128, 128, 128)";
		ctx.fillRect(0, 0, size, size);
		const base = await createImageBitmap(canvas);

		const opened = engine.importPhoto(
			engine.createProject(size, size, "Export"),
			base,
		);
		const project = adjustments.addAdjustmentToLayer(
			opened,
			opened.layers[0].id,
			adjustments.createAdjustment("brightness", { value: 0.5 }),
		);

		const blob = await engine.renderCompositeBlob(project);
		// Decoded back, because "a blob was produced" and "a blob that is a PNG of
		// the composite was produced" are different claims, and importMedia only
		// works for the second.
		const decoded = await createImageBitmap(blob);
		const read = new OffscreenCanvas(decoded.width, decoded.height);
		const rctx = read.getContext("2d");
		if (!rctx) throw new Error("no 2d context");
		rctx.drawImage(decoded, 0, 0);
		const centre = rctx.getImageData(size / 2, size / 2, 1, 1).data;

		return {
			type: blob.type,
			bytes: blob.size,
			width: decoded.width,
			height: decoded.height,
			r: centre[0],
			a: centre[3],
		};
	}, SIZE);

	expect(exported.type).toBe("image/png");
	expect(exported.bytes).toBeGreaterThan(0);
	expect(exported.width).toBe(SIZE);
	expect(exported.height).toBe(SIZE);
	expect(exported.a).toBe(255);
	// The adjustment has to be in the exported pixels, not only in the panel.
	expect(exported.r).toBeGreaterThan(150);
});
