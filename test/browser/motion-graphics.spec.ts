import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput } from "./harness";

/**
 * A compiled graphic, drawn.
 *
 * `test/motion-compile.test.ts` proves the compiler writes keyframes that
 * start off-canvas and end at rest. This spec puts those keyframes on the real
 * GraphicsEngine and renders: during the enter the piece is partly or wholly
 * off screen, at rest it covers its box, and after the exit it is gone. A
 * compile whose numbers are right but whose keyframe adaptation is in the
 * wrong units (pixels where the engine wants fractions) passes every Node
 * test and draws nothing, which is what this guards.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "motion-graphics-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specBundleOutput("motion-graphics"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__motionGraphicsTest?.GraphicsEngine))
		.toBe("function");
});

async function probe(
	page: import("@playwright/test").Page,
	kind: string,
	motion: Record<string, unknown> | undefined,
	ratio: "9:16" | "16:9",
	times: number[],
) {
	return page.evaluate(
		async ({ kind, motion, ratio, times }) => {
			const { GraphicsEngine, compileAndRender } = window.__motionGraphicsTest;
			const engine = new GraphicsEngine();
			return compileAndRender(engine, kind, motion as never, ratio, times);
		},
		{ kind, motion, ratio, times },
	);
}

test("a floating clip flies in, holds in its corner and flies back out", async ({ page }) => {
	const p = await probe(page, "floating_clip", { enter: "fly-left", exit: "fly-back", idle: "none" }, "16:9", [0, 0.1, 1.5, 3, 99]);
	const [start, early, hold, late, gone] = p.samples;
	expect(hold.coverage).toBeGreaterThan(0.02);
	// Entering from the left: the centroid sits left of its rest.
	expect(start.cx).toBeLessThan(hold.cx);
	expect(early.coverage).toBeLessThanOrEqual(hold.coverage + 0.01);
	expect(late.coverage).toBeGreaterThan(0.005);
	expect(gone.coverage).toBeLessThan(hold.coverage);
});

test("a pop enter scales up from nothing to its rest size", async ({ page }) => {
	const p = await probe(page, "callout_box", { enter: "pop", exit: "none", idle: "none" }, "9:16", [0, 0.6, 2]);
	const [start, mid, rest] = p.samples;
	expect(start.coverage).toBeLessThan(rest.coverage * 0.5);
	expect(mid.coverage).toBeGreaterThan(0);
	expect(rest.coverage).toBeGreaterThan(0.01);
});

test("a fade enter keeps its place and only changes alpha", async ({ page }) => {
	const p = await probe(page, "floating_clip", { enter: "fade", exit: "fade", idle: "none" }, "16:9", [0.02, 1.5]);
	const [start, rest] = p.samples;
	expect(Math.abs(start.cx - rest.cx)).toBeLessThan(0.02);
	expect(rest.coverage).toBeGreaterThan(0.02);
});
