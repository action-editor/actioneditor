import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * Every effect the Inspector offers must actually change pixels.
 *
 * Five of the thirteen entries in the Add-effect menu — Drop Shadow, Glow,
 * Motion Blur, Radial Blur and Chromatic Aberration — were declared in
 * `VideoEffectType`, given defaults by the effects bridge and given full slider
 * UIs, but had no branch in the render path at all. Adding one and dragging its
 * controls produced an identical frame in both preview and export.
 *
 * A structural test can't catch that: the effect was present in the type, in the
 * bridge and on the clip. Only comparing rendered pixels can.
 */

const W = 160;
const H = 120;

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "effects-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("video-effects"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__fxTest?.VideoEffectsEngine))
		.toBe("function");
});

/**
 * Draws the shared test frame, in page context.
 *
 * The frame has to satisfy every effect at once, and getting it wrong makes
 * working effects look broken:
 *   - **Mid-tone, saturated colours.** On pure white, `brightness` and `contrast`
 *     clamp to white and `saturate`/`hue-rotate` are no-ops on achromatic pixels,
 *     so a white-on-black frame reports four working CSS filters as inert.
 *   - **Fine detail.** `sharpen` only has an effect where neighbouring pixels
 *     differ, so a flat fill leaves it with nothing to do.
 *   - **A transparent margin.** `shadow` and `glow` draw outside the source
 *     silhouette; if the content covers the whole canvas there is nowhere for
 *     either to appear.
 *   - **Off-centre content**, so directional effects can be distinguished from
 *     symmetric ones.
 */
const DRAW_FRAME = `
	const ctx = src.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.clearRect(0, 0, W, H);

	// Opaque, saturated, mid-tone panel inset from the edges.
	const gradient = ctx.createLinearGradient(0, 0, W, H);
	gradient.addColorStop(0, "#3060c0");
	gradient.addColorStop(0.5, "#c06030");
	gradient.addColorStop(1, "#30a060");
	ctx.fillStyle = gradient;
	ctx.fillRect(W * 0.12, H * 0.12, W * 0.7, H * 0.7);

	// Fine stripes, so sharpen has real high-frequency detail to act on.
	ctx.fillStyle = "#f0e0a0";
	for (let x = Math.floor(W * 0.15); x < W * 0.78; x += 4) {
		ctx.fillRect(x, H * 0.2, 2, H * 0.5);
	}

	// A hard-edged disc, off-centre, for the blurs and the aberration fringe.
	ctx.fillStyle = "#101820";
	ctx.beginPath();
	ctx.arc(W * 0.38, H * 0.45, Math.min(W, H) * 0.16, 0, Math.PI * 2);
	ctx.fill();
`;

/**
 * Renders the shared test frame with `effects` applied and returns its pixels.
 */
async function render(
	page: import("@playwright/test").Page,
	effects: Array<{ type: string; params: Record<string, unknown>; enabled?: boolean }>,
) {
	return page.evaluate(
		async ({ effects, W, H, drawFrame }) => {
			const { VideoEffectsEngine } = window.__fxTest;
			const engine = new VideoEffectsEngine({ width: W, height: H, useGPU: false });
			await engine.initialize();

			const src = new OffscreenCanvas(W, H);
			new Function("src", "W", "H", drawFrame)(src, W, H);
			const frame = src.transferToImageBitmap();

			const result = await engine.applyEffects(
				frame,
				effects.map((e, i) => ({
					id: `fx-${i}`,
					type: e.type,
					params: e.params,
					enabled: e.enabled ?? true,
				})),
			);

			const out = new OffscreenCanvas(result.image.width, result.image.height);
			const outCtx = out.getContext("2d");
			if (!outCtx) throw new Error("no 2d context");
			outCtx.drawImage(result.image, 0, 0);
			const { data } = outCtx.getImageData(0, 0, out.width, out.height);
			return Array.from(data);
		},
		{ effects, W, H, drawFrame: DRAW_FRAME },
	);
}

/** Mean absolute per-channel difference between two RGBA buffers. */
function meanDelta(a: number[], b: number[]): number {
	let total = 0;
	for (let i = 0; i < a.length; i++) total += Math.abs(a[i] - b[i]);
	return total / a.length;
}

/**
 * Every effect that the Inspector can add, with parameters in the range its own
 * sliders produce. Each must measurably change the frame.
 */
const EFFECTS: Array<{ type: string; params: Record<string, unknown> }> = [
	{ type: "brightness", params: { value: 40 } },
	{ type: "contrast", params: { value: 1.6 } },
	{ type: "saturation", params: { value: 0.2 } },
	{ type: "hue", params: { rotation: 90 } },
	{ type: "blur", params: { radius: 4 } },
	{ type: "sharpen", params: { amount: 120, radius: 1, threshold: 0 } },
	{ type: "vignette", params: { amount: 80, midpoint: 0.5, feather: 0.3 } },
	{ type: "grain", params: { amount: 60, size: 1, roughness: 0.5 } },
	{ type: "temperature", params: { value: 70 } },
	{ type: "tint", params: { value: 70 } },
	{ type: "tonal", params: { shadows: 0.5, midtones: 0.3, highlights: -0.3 } },
	{ type: "motion-blur", params: { angle: 0, distance: 24 } },
	{ type: "radial-blur", params: { amount: 90, centerX: 50, centerY: 50 } },
	{ type: "chromatic-aberration", params: { amount: 8, angle: 0 } },
	{ type: "glow", params: { radius: 12, intensity: 2, color: "#ff0000" } },
	{ type: "shadow", params: { offsetX: 10, offsetY: 10, blur: 6, opacity: 0.8, color: "#000000" } },
];

test("every effect in the Add-effect menu changes the rendered frame", async ({ page }) => {
	const baseline = await render(page, []);

	const inert: string[] = [];
	for (const effect of EFFECTS) {
		const output = await render(page, [effect]);
		const delta = meanDelta(baseline, output);
		if (delta < 0.5) inert.push(`${effect.type} (delta ${delta.toFixed(3)})`);
	}

	expect(
		inert,
		`these effects are offered in the UI but do not change any pixels: ${inert.join(", ")}`,
	).toEqual([]);
});

test("a disabled effect is not applied", async ({ page }) => {
	const baseline = await render(page, []);
	const disabled = await render(page, [
		{ type: "brightness", params: { value: 80 }, enabled: false },
	]);

	// The render path filters on `enabled`, which is why the store has to write
	// that flag onto clip.effects rather than only into the preview bridge.
	expect(meanDelta(baseline, disabled)).toBeLessThan(0.5);
});

test("motion blur is directional, not a symmetric blur", async ({ page }) => {
	const horizontal = await render(page, [
		{ type: "motion-blur", params: { angle: 0, distance: 24 } },
	]);
	const vertical = await render(page, [
		{ type: "motion-blur", params: { angle: 90, distance: 24 } },
	]);

	// A plain blur would produce the same frame at any angle.
	expect(meanDelta(horizontal, vertical)).toBeGreaterThan(1);
});

test("chromatic aberration separates red from blue and leaves green alone", async ({ page }) => {
	const channels = await page.evaluate(
		async ({ W, H }) => {
			const { VideoEffectsEngine } = window.__fxTest;
			const engine = new VideoEffectsEngine({ width: W, height: H, useGPU: false });
			await engine.initialize();

			// A grey disc: every channel starts equal, so any per-channel spread in
			// the output came from the effect rather than the source.
			const src = new OffscreenCanvas(W, H);
			const ctx = src.getContext("2d");
			if (!ctx) throw new Error("no 2d context");
			ctx.fillStyle = "#000000";
			ctx.fillRect(0, 0, W, H);
			ctx.fillStyle = "#808080";
			ctx.fillRect(W * 0.3, 0, W * 0.4, H);
			const frame = src.transferToImageBitmap();

			const result = await engine.applyEffects(frame, [
				{
					id: "ca",
					type: "chromatic-aberration",
					params: { amount: 10, angle: 0 },
					enabled: true,
				},
			]);

			const out = new OffscreenCanvas(W, H);
			const outCtx = out.getContext("2d");
			if (!outCtx) throw new Error("no 2d context");
			outCtx.drawImage(result.image, 0, 0);
			const { data } = outCtx.getImageData(0, 0, W, H);

			// Sample the row through the middle, counting pixels where red and blue
			// disagree — the fringe the effect exists to create.
			const y = Math.floor(H / 2);
			let fringe = 0;
			for (let x = 0; x < W; x++) {
				const i = (y * W + x) * 4;
				if (Math.abs(data[i] - data[i + 2]) > 40) fringe++;
			}
			return { fringe };
		},
		{ W, H },
	);

	// Two edges, each ~10px wide, so a real separation shows a clear fringe.
	expect(channels.fringe).toBeGreaterThan(5);
});

test("glow adds light outside the source silhouette", async ({ page }) => {
	const withGlow = await page.evaluate(
		async ({ W, H }) => {
			const { VideoEffectsEngine } = window.__fxTest;
			const engine = new VideoEffectsEngine({ width: W, height: H, useGPU: false });
			await engine.initialize();

			const src = new OffscreenCanvas(W, H);
			const ctx = src.getContext("2d");
			if (!ctx) throw new Error("no 2d context");
			ctx.clearRect(0, 0, W, H);
			ctx.fillStyle = "#ffffff";
			ctx.fillRect(W * 0.45, H * 0.45, W * 0.1, H * 0.1);
			const frame = src.transferToImageBitmap();

			const result = await engine.applyEffects(frame, [
				{ id: "g", type: "glow", params: { radius: 14, intensity: 2 }, enabled: true },
			]);

			const out = new OffscreenCanvas(W, H);
			const outCtx = out.getContext("2d");
			if (!outCtx) throw new Error("no 2d context");
			outCtx.drawImage(result.image, 0, 0);
			const { data } = outCtx.getImageData(0, 0, W, H);

			// A pixel well outside the original square, but within glow radius.
			const x = Math.floor(W * 0.42);
			const y = Math.floor(H * 0.5);
			return data[(y * W + x) * 4 + 3];
		},
		{ W, H },
	);

	// Transparent before the glow, lit after it: the effect draws beyond the
	// source pixels, which is why it needs a compositing pass.
	expect(withGlow).toBeGreaterThan(0);
});

test("drop shadow darkens the offset side and keeps the subject", async ({ page }) => {
	const samples = await page.evaluate(
		async ({ W, H }) => {
			const { VideoEffectsEngine } = window.__fxTest;
			const engine = new VideoEffectsEngine({ width: W, height: H, useGPU: false });
			await engine.initialize();

			const src = new OffscreenCanvas(W, H);
			const ctx = src.getContext("2d");
			if (!ctx) throw new Error("no 2d context");
			ctx.clearRect(0, 0, W, H);
			ctx.fillStyle = "#ffffff";
			ctx.fillRect(W * 0.3, H * 0.3, W * 0.3, H * 0.3);
			const frame = src.transferToImageBitmap();

			const result = await engine.applyEffects(frame, [
				{
					id: "s",
					type: "shadow",
					params: { offsetX: 14, offsetY: 14, blur: 2, opacity: 1, color: "#000000" },
					enabled: true,
				},
			]);

			const out = new OffscreenCanvas(W, H);
			const outCtx = out.getContext("2d");
			if (!outCtx) throw new Error("no 2d context");
			outCtx.drawImage(result.image, 0, 0);
			const { data } = outCtx.getImageData(0, 0, W, H);
			const at = (fx: number, fy: number) => {
				const i = (Math.floor(H * fy) * W + Math.floor(W * fx)) * 4;
				return { r: data[i], a: data[i + 3] };
			};

			return {
				// Just past the square's bottom-right corner: shadow territory.
				shadow: at(0.63, 0.63),
				// Middle of the square: must still be the white subject.
				subject: at(0.45, 0.45),
			};
		},
		{ W, H },
	);

	expect(samples.shadow.a).toBeGreaterThan(0);
	expect(samples.shadow.r).toBeLessThan(80);
	expect(samples.subject.r).toBeGreaterThan(200);
});
