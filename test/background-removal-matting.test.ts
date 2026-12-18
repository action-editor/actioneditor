/**
 * Background removal now runs a real segmentation model, and reports when it
 * doesn't.
 *
 * The regressions this guards:
 *   - `threshold` was accepted and ignored (the parameter was named `_threshold`),
 *     so the slider did nothing.
 *   - The only mask came from a brightness/saturation cutoff, and there was no
 *     way for a caller to discover that no model had run.
 *   - The declared primary backend (`@imgly/background-removal`) is not a
 *     dependency, so its rung always threw and was swallowed.
 */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { __testing } from "../packages/actioneditor-core/src/ai/segmentation-provider";

const ROOT = process.cwd();
const { softThreshold, dilateErode } = __testing;

// ── threshold actually moves the cut ─────────────────────────────────────────

assert.equal(softThreshold(1, 0.5), 255, "full confidence is opaque");
assert.equal(softThreshold(0, 0.5), 0, "no confidence is transparent");

{
	// A mid-confidence pixel must flip sides as the threshold sweeps past it.
	const confidence = 0.6;
	assert.equal(
		softThreshold(confidence, 0.2),
		255,
		"a low threshold keeps a mid-confidence pixel",
	);
	assert.equal(
		softThreshold(confidence, 0.95),
		0,
		"a high threshold drops the same pixel",
	);
}

{
	// Monotonic in confidence: raising confidence can never lower alpha.
	let previous = -1;
	for (let c = 0; c <= 1.0001; c += 0.05) {
		const alpha = softThreshold(Math.min(1, c), 0.5);
		assert.ok(alpha >= previous, `alpha is monotonic in confidence at ${c}`);
		previous = alpha;
	}
}

{
	// Monotonic in threshold, the other way: raising the threshold can never
	// raise alpha for a fixed confidence.
	let previous = 256;
	for (let t = 0.05; t <= 0.95; t += 0.05) {
		const alpha = softThreshold(0.5, t);
		assert.ok(alpha <= previous, `alpha is monotonic in threshold at ${t}`);
		previous = alpha;
	}
}

{
	// The ramp is soft, so edges stay anti-aliased rather than aliasing to a
	// hard 1px stair-step.
	const partials: number[] = [];
	for (let c = 0; c <= 1.0001; c += 0.02) {
		const alpha = softThreshold(Math.min(1, c), 0.5);
		if (alpha > 0 && alpha < 255) partials.push(alpha);
	}
	assert.ok(
		partials.length >= 5,
		`the transition has intermediate alpha values (got ${partials.length})`,
	);
}

{
	// Extreme thresholds must not produce a zero-width ramp that divides by zero.
	for (const t of [0, 0.001, 0.999, 1, -5, 42]) {
		for (const c of [0, 0.5, 1]) {
			const alpha = softThreshold(c, t);
			assert.ok(
				Number.isFinite(alpha) && alpha >= 0 && alpha <= 255,
				`threshold ${t} at confidence ${c} yields a valid alpha (got ${alpha})`,
			);
		}
	}
}

// ── the heuristic's smoothing pass drops speckle ─────────────────────────────

{
	const w = 5;
	const h = 5;
	const alpha = new Uint8ClampedArray(w * h);
	alpha[2 * w + 2] = 255; // one isolated foreground pixel

	const out = dilateErode(alpha, w, h, 0.7);
	assert.equal(out[2 * w + 2], 0, "a lone pixel is removed as speckle");
}

{
	const w = 5;
	const h = 5;
	const alpha = new Uint8ClampedArray(w * h).fill(255);
	const out = dilateErode(alpha, w, h, 0.7);
	assert.equal(out[2 * w + 2], 255, "the interior of a solid region survives");
}

// ── The model ships, and is the permissively licensed one ────────────────────

{
	const model = join(ROOT, "public/lib/mediapipe/selfie_segmenter.tflite");
	const size = statSync(model).size;
	assert.ok(
		size > 100_000 && size < 2_000_000,
		`the segmenter model is vendored at a plausible size (${size} bytes)`,
	);
}

{
	const sync = readFileSync(
		join(ROOT, "scripts/sync-extension-assets.mjs"),
		"utf8",
	);
	assert.ok(
		sync.includes("selfie_segmenter.tflite"),
		"the model is in the asset sync list so a fresh checkout gets it",
	);
	assert.ok(
		sync.includes("/lib/mediapipe/selfie_segmenter.tflite"),
		"…served same-origin, since datacenter fetches to Google storage fail on Salad",
	);
}

// ── The dead/unlicensable rungs are gone ─────────────────────────────────────

{
	const matting = readFileSync(join(ROOT, "lib/media/matting-service.ts"), "utf8");
	assert.ok(
		!/import\(\s*(?:\/\*[^*]*\*\/\s*)?["']@imgly\/background-removal["']/.test(
			matting,
		),
		"no import of @imgly/background-removal, which is not a dependency",
	);
	// Prose may explain why RMBG-1.4 is unusable here (gated, non-commercial
	// license); what must not come back is code that loads it.
	assert.ok(
		!matting.includes("from_pretrained"),
		"no transformers.js model loading: RMBG-1.4's weights are gated and licensed for non-commercial use only",
	);
	assert.ok(
		!/import\(\s*(?:\/\*[^*]*\*\/\s*)?["'][@\w./-]*transformers["']/.test(
			matting,
		),
		"no transformers import, so the client bundle doesn't pull one in for matting",
	);

	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	const deps = { ...pkg.dependencies, ...pkg.devDependencies };
	assert.ok(
		deps["@mediapipe/tasks-vision"],
		"the segmenter's runtime is a real declared dependency",
	);
}

{
	// Anything that reports a matting method must use the shared union, so a
	// backend can't be renamed in one place and left stale in another.
	const cutout = readFileSync(
		join(ROOT, "lib/video-template/cutout.ts"),
		"utf8",
	);
	assert.ok(
		!cutout.includes('"imgly"'),
		"cutout no longer advertises a backend that cannot run",
	);
	assert.ok(
		cutout.includes("MattingMethod"),
		"cutout derives its method type from the matting service",
	);
}

// ── The engine exposes which backend ran ─────────────────────────────────────

{
	const engine = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/ai/background-removal-engine.ts"),
		"utf8",
	);
	assert.ok(engine.includes("getLastMethod"), "the engine reports its backend");
	assert.ok(
		!engine.includes("_threshold"),
		"threshold is no longer an ignored parameter",
	);
	assert.ok(
		!engine.includes("generateSimpleMask"),
		"the heuristic-only mask path is gone from the engine",
	);

	const ui = readFileSync(
		join(
			ROOT,
			"packages/actioneditor-editor/editor/inspector/BackgroundRemovalSection.tsx",
		),
		"utf8",
	);
	assert.ok(
		ui.includes("getLastMethod"),
		"the inspector reads the active backend so it can warn about the fallback",
	);
	assert.ok(
		!/setTimeout\(resolve, \d+\)/.test(ui),
		"the fake staged progress sleeps are gone",
	);
}

console.log("background-removal-matting: all assertions passed");
