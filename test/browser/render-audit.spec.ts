import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * The audit's render findings, re-checked on pixels.
 *
 * Each of these was reported from a screenshot and could only be closed the
 * same way:
 *
 *   - "previews come back 1920x1080 and black" — the preview render skipped
 *     media hydration, so `renderFrame` fell through `if (!mediaItem?.blob)`
 *     and returned the cleared canvas, at settings that were not the project's.
 *   - "multiply is broken in preview" — it was not; the fixture blended over a
 *     `#101010` backdrop, where near-black is the right answer. Mid-tone is the
 *     plate that tells the two apart.
 *   - "particles do not survive into the MP4" — the encoder gets exactly the
 *     frame `exportFrame` produces, so a particle in this frame is a particle
 *     in the file.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "render-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("render-audit"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__renderTest?.renderAudit))
		.toBe("function");
});

type Spec = Parameters<Window["__renderTest"]["renderAudit"]>[0];

function render(page: import("@playwright/test").Page, spec: Spec) {
	return page.evaluate((s) => window.__renderTest.renderAudit(s), spec);
}

const VERTICAL = { width: 1080, height: 1920 } as const;

test("a 9:16 project renders at 1080x1920 with the footage in it", async ({
	page,
}) => {
	const frame = await render(page, {
		...VERTICAL,
		plates: [{ fill: "#000000", bands: ["#ff2d55", "#0a84ff"] }],
		samples: [
			{ x: 540, y: 480 },
			{ x: 540, y: 1440 },
		],
	});

	expect(frame.width).toBe(1080);
	expect(frame.height).toBe(1920);
	// Both halves are the plate's own bands, so this is the decoded media and
	// not a fill — the black-frame bug returned a uniform cleared canvas.
	const [top, bottom] = frame.pixels;
	expect(top.r).toBeGreaterThan(200);
	expect(top.b).toBeLessThan(120);
	expect(bottom.b).toBeGreaterThan(200);
	expect(bottom.r).toBeLessThan(120);
	expect(frame.meanLuma).toBeGreaterThan(10);
});

test("a preview downscale keeps the aspect and the content", async ({
	page,
}) => {
	const frame = await render(page, {
		...VERTICAL,
		outWidth: 540,
		outHeight: 960,
		plates: [{ fill: "#00a0ff" }],
	});

	expect(frame.width).toBe(540);
	expect(frame.height).toBe(960);
	expect(frame.pixels[0].b).toBeGreaterThan(200);
});

test("multiply over a mid-tone plate darkens it", async ({ page }) => {
	const frame = await render(page, {
		...VERTICAL,
		plates: [
			{ fill: "rgb(128, 128, 128)" },
			{ fill: "rgb(128, 128, 128)", blendMode: "multiply" },
		],
	});

	// 128 * 128 / 255 ≈ 64. The audit's near-black result came from a #101010
	// backdrop, where multiply is correct and looks like a failure.
	expect(frame.pixels[0].r).toBeGreaterThan(48);
	expect(frame.pixels[0].r).toBeLessThan(80);
});

test("multiply by white leaves the plate alone", async ({ page }) => {
	const frame = await render(page, {
		...VERTICAL,
		plates: [
			{ fill: "rgb(128, 128, 128)" },
			{ fill: "rgb(255, 255, 255)", blendMode: "multiply" },
		],
	});

	// The identity case, which separates "multiply ran" from "the top clip was
	// dropped": a source-over draw would show white here.
	expect(frame.pixels[0].r).toBeGreaterThan(118);
	expect(frame.pixels[0].r).toBeLessThan(138);
});

test("screen over a mid-tone plate brightens it", async ({ page }) => {
	const frame = await render(page, {
		...VERTICAL,
		plates: [
			{ fill: "rgb(128, 128, 128)" },
			{ fill: "rgb(128, 128, 128)", blendMode: "screen" },
		],
	});

	// The opposite direction, so a blend mode wired to the wrong canvas
	// operation cannot pass both this and the multiply case.
	expect(frame.pixels[0].r).toBeGreaterThan(170);
});

test("a clip's effect chain reaches the rendered frame", async ({ page }) => {
	const plain = await render(page, {
		...VERTICAL,
		plates: [{ fill: "rgb(220, 40, 40)" }],
	});
	const grey = await render(page, {
		...VERTICAL,
		plates: [
			{
				fill: "rgb(220, 40, 40)",
				effects: [
					{ id: "sat", type: "saturation", params: { value: 0 }, enabled: true },
				],
			},
		],
	});

	// The plain plate is red; saturation 0 must take the colour out of it.
	expect(plain.pixels[0].r - plain.pixels[0].g).toBeGreaterThan(100);
	expect(Math.abs(grey.pixels[0].r - grey.pixels[0].g)).toBeLessThan(20);
});

test("a vignette darkens the edges and leaves the centre", async ({ page }) => {
	const frame = await render(page, {
		...VERTICAL,
		plates: [
			{
				fill: "rgb(200, 200, 200)",
				effects: [
					{
						id: "vig",
						type: "vignette",
						params: { amount: 60, feather: 0.3, midpoint: 0.5 },
						enabled: true,
					},
				],
			},
		],
		samples: [
			{ x: 540, y: 960 },
			{ x: 2, y: 960 },
		],
	});

	expect(frame.pixels[0].r).toBeGreaterThan(190);
	expect(frame.pixels[1].r).toBeLessThan(140);
});

test("effects still render when the tab's WebGL2 context is lost", async ({ page }) => {
	// A busy editor tab runs out of WebGL contexts, and Chrome hands back a lost
	// one: it exists, but no shader compiles on it. The effect chain is drawn on
	// a 2D canvas, so a dead WebGL context must not lose the effects.
	await page.evaluate(() => {
		const original = OffscreenCanvas.prototype.getContext;
		OffscreenCanvas.prototype.getContext = function (
			this: OffscreenCanvas,
			type: string,
			...rest: unknown[]
		) {
			const ctx = (original as (...a: unknown[]) => unknown).call(this, type, ...rest);
			if (type === "webgl2" && ctx) {
				const gl = ctx as WebGL2RenderingContext;
				gl.getShaderParameter = () => false;
				gl.getProgramParameter = () => false;
				gl.isContextLost = () => true;
			}
			return ctx;
		} as typeof original;
	});
	const frame = await render(page, {
		...VERTICAL,
		plates: [
			{
				fill: "rgb(200, 200, 200)",
				effects: [
					{ id: "b", type: "brightness", params: { value: -50 }, enabled: true },
				],
			},
		],
	});

	expect(frame.pixels[0].r).toBeLessThan(120);
});

test("blend opacity scales the blended clip", async ({ page }) => {
	const full = await render(page, {
		...VERTICAL,
		plates: [
			{ fill: "rgb(128, 128, 128)" },
			{ fill: "rgb(0, 0, 0)", blendMode: "multiply" },
		],
	});
	const half = await render(page, {
		...VERTICAL,
		plates: [
			{ fill: "rgb(128, 128, 128)" },
			{ fill: "rgb(0, 0, 0)", blendMode: "multiply", blendOpacity: 50 },
		],
	});

	expect(full.pixels[0].r).toBeLessThan(10);
	expect(half.pixels[0].r).toBeGreaterThan(full.pixels[0].r);
	expect(half.pixels[0].r).toBeLessThan(128);
});

test("particles reach the rendered frame", async ({ page }) => {
	const withParticles = await render(page, {
		...VERTICAL,
		plates: [{ fill: "rgb(20, 20, 20)" }],
		particles: true,
	});
	const without = await render(page, {
		...VERTICAL,
		plates: [{ fill: "rgb(20, 20, 20)" }],
		particles: false,
	});

	// White particles held on the canvas centre: the plate alone stays dark
	// there. This frame is the encoder's input, so this is the MP4 check.
	expect(without.pixels[0].r).toBeLessThan(40);
	expect(withParticles.pixels[0].r).toBeGreaterThan(200);
});

test("particles are as large in the picture whatever size it is exported at", async ({ page }) => {
	for (const scale of [0.5, 1, 1.5]) {
		// A white disc 240 of the project's pixels across, in the middle.
		const at = (dx: number) => ({ x: Math.round((VERTICAL.width / 2 + dx) * scale), y: Math.round((VERTICAL.height / 2) * scale) });
		const frame = await render(page, {
			...VERTICAL,
			outWidth: VERTICAL.width * scale,
			outHeight: VERTICAL.height * scale,
			plates: [{ fill: "rgb(20, 20, 20)" }],
			particles: true,
			samples: [at(-100), at(100), at(-140), at(140)],
		});
		expect(frame.pixels.map((p) => p.r > 200), `exported at ${scale} times the project's size`).toEqual([true, true, false, false]);
	}
});

test("a drawing that grows is as large in the picture whatever size it is exported at", async ({ page }) => {
	for (const scale of [0.25, 0.5, 1, 1.5]) {
		const at = (dx: number) => ({ x: Math.round((VERTICAL.width / 2 + dx) * scale), y: Math.round((VERTICAL.height / 2) * scale) });
		// Half-way it is 100 of the project's pixels across, then 200.
		for (const [time, half] of [[0.5, 50], [2, 100]]) {
			const frame = await render(page, {
				...VERTICAL,
				outWidth: VERTICAL.width * scale,
				outHeight: VERTICAL.height * scale,
				plates: [{ fill: "rgb(20, 20, 20)" }],
				growingDrawing: true,
				time,
				samples: [at(8 - half), at(half - 8), at(-8 - half), at(half + 8)],
			});
			expect(frame.pixels.map((p) => p.r > 200), `after ${time} s, exported at ${scale} times the project's size`).toEqual([true, true, false, false]);
		}
	}
});

test("a mask that changes goes by its clip's own time, wherever the clip is", async ({ page }) => {
	for (const uncoveredFrom of [0, 3]) {
		const samples = [0.25, 0.75].map((x) => ({ x: VERTICAL.width * x, y: VERTICAL.height / 2 }));
		const frame = await render(page, { ...VERTICAL, plates: [{ fill: "rgb(20, 20, 200)" }, { fill: "rgb(200, 20, 20)" }], uncoveredFrom, time: uncoveredFrom + 0.5, samples });
		expect(frame.pixels.map((p) => p.r > 150), `half a second into a clip that starts at ${uncoveredFrom} s, its left half is there`).toEqual([true, false]);
	}
});

test("confetti falls and smoke rises in the picture, as in the preview", async ({ page }) => {
	const middle = VERTICAL.width / 2;
	const lit = async (particleGravity: number) => {
		const frame = await render(page, {
			...VERTICAL,
			plates: [{ fill: "rgb(20, 20, 20)" }],
			particles: true,
			particleGravity,
			samples: [
				{ x: middle, y: VERTICAL.height / 2 - 400 },
				{ x: middle, y: VERTICAL.height / 2 + 400 },
			],
		});
		return frame.pixels.map((p) => p.r > 200);
	};
	// A second after they start in the middle, pulled as the confetti and the smoke presets pull.
	expect(await lit(1200), "pulled down").toEqual([false, true]);
	expect(await lit(-1200), "pulled up").toEqual([true, false]);
});

test("a background track paints, and stays behind the content", async ({
	page,
}) => {
	const alone = await render(page, {
		...VERTICAL,
		plates: [{ fill: "rgb(0, 160, 255)", trackType: "background" }],
	});
	// The backdrop is the bottom plate; an opaque image plate covers it.
	const covered = await render(page, {
		...VERTICAL,
		plates: [
			{ fill: "rgb(0, 160, 255)", trackType: "background" },
			{ fill: "rgb(255, 45, 85)" },
		],
	});

	// A renderer that filters its clips on `type === "image"` leaves the canvas
	// cleared here, which is exactly how this looked before.
	expect(alone.pixels[0].b).toBeGreaterThan(200);
	expect(alone.meanLuma).toBeGreaterThan(10);
	expect(covered.pixels[0].r).toBeGreaterThan(200);
	expect(covered.pixels[0].b).toBeLessThan(120);
});

test("the same frame renders the same twice", async ({ page }) => {
	const spec: Spec = {
		...VERTICAL,
		plates: [{ fill: "rgb(20, 20, 20)" }],
		particles: true,
		time: 2,
	};
	const first = await render(page, spec);
	const second = await render(page, spec);

	// Particle state carried between renders used to make a re-export of the
	// same timestamp a different frame, which is a resumed render that visibly
	// jumps. resetExportState is what holds this.
	expect(second.pixels[0].r).toBe(first.pixels[0].r);
	expect(Math.abs(second.meanLuma - first.meanLuma)).toBeLessThan(1);
});

test("a cross-clip transition keeps each contained side in its column", async ({
	page,
}) => {
	// Two 9:16 stills in a 16:9 project: the column is ~101 px wide in the
	// middle of a 320 px canvas, so x=20 is pillarbox and x=160 is picture.
	const samples = [
		{ x: 20, y: 90 },
		{ x: 160, y: 90 },
		{ x: 300, y: 90 },
	];
	const before = await page.evaluate(
		(s) => window.__renderTest.renderTransitionPair(s),
		{ type: "crossfade" as const, time: 2, samples },
	);
	expect(before.pixels[1].r).toBeGreaterThan(200);
	expect(before.pixels[0].r + before.pixels[0].b).toBeLessThan(30);

	// (A dip to a colour washes the whole frame on purpose, bars included.)
	for (const type of ["crossfade", "wipe"] as const) {
		const mid = await page.evaluate(
			(s) => window.__renderTest.renderTransitionPair(s),
			{ type, time: 5, samples },
		);
		const [left, centre, right] = mid.pixels;
		// The bars stay bars: before the fix both sides were stretched over the
		// whole canvas for the length of the blend.
		for (const bar of [left, right]) {
			expect(bar.r + bar.g + bar.b, `${type} bar`).toBeLessThan(60);
		}
		expect(centre.r + centre.g + centre.b, `${type} picture`).toBeGreaterThan(120);
	}
});
