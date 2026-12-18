/**
 * Rendering a text or shape layer must not allocate a canvas per frame.
 *
 * The title and graphics engines each made a fresh full-frame OffscreenCanvas
 * on every render call, one per clip per frame. Every caller draws the result
 * into its own frame at once and drops the canvas, but an accelerated canvas
 * keeps its GPU texture until the wrapper object is garbage collected, which
 * the few heap bytes it holds never bring forward. On the worker boxes five
 * text layers at 1080x1920 were 40 MB of VRAM per rendered frame: a 12 GB
 * card filled at 2.5 GB/s, the export's frame readback failed at frame ~490,
 * and the retry ladder shrank every full-size render to 476x844.
 *
 * These tests pin the shared layer canvas: the engines acquire it instead of
 * allocating, and it resets context state between layers so one clip's
 * transform or clip region cannot bleed into the next.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const TITLE = read("packages/actioneditor-core/src/text/title-engine.ts");
const GRAPHICS = read("packages/actioneditor-core/src/graphics/graphics-engine.ts");
const LAYER = read("packages/actioneditor-core/src/video/layer-canvas.ts");

/** The body of a method, from its signature to the next method at the same indent. */
function methodBody(source: string, signature: string): string {
	const start = source.indexOf(signature);
	assert.ok(start >= 0, `missing ${signature}`);
	const rest = source.slice(start + signature.length);
	const end = rest.search(/\n  (?:private |async |public )?[a-zA-Z]+\(/);
	return end >= 0 ? rest.slice(0, end) : rest;
}

test("renderText draws on the shared layer canvas, not a new canvas per call", () => {
	const body = methodBody(TITLE, "  renderText(");
	assert.ok(
		body.includes("this.layerCanvas.acquire(width, height)"),
		"renderText acquires the shared layer canvas",
	);
	assert.ok(
		!body.includes("new OffscreenCanvas("),
		"renderText allocates no OffscreenCanvas",
	);
	assert.ok(
		!body.includes('document.createElement("canvas")'),
		"renderText allocates no canvas element",
	);
	assert.ok(
		TITLE.includes("private layerCanvas = new LayerCanvas(1)"),
		"the title engine keeps one slot: renderText is synchronous",
	);
});

test("renderGraphic draws on the shared layer canvas unless a render is already in flight", () => {
	const body = methodBody(GRAPHICS, "  async renderGraphic(");
	assert.ok(
		body.includes("this.layerCanvasInUse\n      ? null\n      : this.layerCanvas.acquire(width, height)"),
		"renderGraphic acquires the shared canvas when no render is in flight",
	);
	assert.ok(
		body.includes("if (shared) this.layerCanvasInUse = true;"),
		"the in-flight flag is set when the shared canvas is taken",
	);
	assert.ok(
		body.includes("} finally {\n      if (shared) this.layerCanvasInUse = false;"),
		"the in-flight flag clears when the render returns, however it returns",
	);
	assert.ok(
		GRAPHICS.includes("private layerCanvas = new LayerCanvas(2)"),
		"the graphics engine keeps two slots: renderGraphic awaits mid-render",
	);
	// The fresh-canvas branch is only reachable while another render holds
	// the shared canvas, so it sits after the acquire and under `else`.
	const fresh = body.indexOf("new OffscreenCanvas(");
	const acquire = body.indexOf("this.layerCanvas.acquire(");
	assert.ok(fresh > acquire, "a fresh canvas is the fallback, after the acquire");
	assert.ok(
		body.slice(acquire, fresh).includes("} else {"),
		"the fresh canvas is allocated only in the else branch of the shared acquire",
	);
});

test("a tinted SVG is composed on a reused canvas, not a new one per frame", () => {
	// The tint and replace colour modes drew the SVG into a fresh canvas at the
	// SVG's size on every frame and dropped it: the same leak as the layer, one
	// SVG at a time. The compose is synchronous once acquired, so one slot.
	const body = methodBody(GRAPHICS, "  private async renderSVG(");
	assert.ok(
		GRAPHICS.includes("private tintCanvas = new LayerCanvas(1)"),
		"the graphics engine keeps one tint canvas",
	);
	assert.ok(body.includes("this.tintCanvas.acquire("), "the tint path acquires it");
	assert.ok(
		!body.includes("new OffscreenCanvas("),
		"renderSVG allocates no OffscreenCanvas",
	);
});

test("the layer canvas resets context state between layers", () => {
	const body = methodBody(LAYER, "  acquire(width: number, height: number)");
	assert.ok(
		body.includes("reset.call(ctx);"),
		"a context with reset() is reset: transform, alpha, composite op, filter, shadows and clip",
	);
	assert.ok(
		body.includes("canvas.width = width;"),
		"without reset(), reassigning the size drops the pixels and the state",
	);
	assert.ok(
		body.includes("canvas.width !== width || canvas.height !== height"),
		"the canvas is resized when the frame size changes",
	);
	assert.ok(
		body.includes("this.next = (this.next + 1) % this.slotCount;"),
		"slots are handed out round-robin",
	);
	assert.ok(
		LAYER.includes("if (typeof OffscreenCanvas !== \"undefined\")") &&
			LAYER.includes("return null;"),
		"no canvas backend yields null rather than a throw at import time",
	);
});
