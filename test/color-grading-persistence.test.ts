/**
 * Colour grading — colour wheels, curves, LUT and HSL — was the last feature
 * still living entirely in the UI's `EffectsBridge`. Two things followed:
 *
 *   1. **The export ignored it.** `video-engine` is in core and cannot reach a UI
 *      bridge, so a graded look appeared in the preview and was simply absent from
 *      the rendered video.
 *   2. **A reload lost it.** Nothing collected the bridge Map into the saved
 *      project. `serializeEffects`/`deserializeEffects` had existed on the bridge
 *      for exactly this purpose the whole time and were never called by anything.
 *
 * The settings now live in a core store that both render paths and both save
 * paths read. These tests cover the serialization (the LUT in particular, which
 * is bytes and has to survive JSON) and the wiring that makes export honour it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	applyColorGrading,
	clearColorGradingSettings,
	deserializeColorGrading,
	deserializeColorGradingMap,
	getAllColorGradingSettings,
	getColorGradingSettings,
	hasAnyGrade,
	loadColorGradingSettings,
	serializeColorGrading,
	serializeColorGradingMap,
	setColorGradingSettings,
	type ColorGradingSettings,
} from "../packages/actioneditor-core/src/video/color-grading-store";

const ROOT = process.cwd();

// `btoa`/`atob` are globals in the browser; Node 22 has them too, but assert the
// assumption rather than discovering it in a browser-only failure.
assert.equal(typeof btoa, "function", "btoa is available");
assert.equal(typeof atob, "function", "atob is available");

function makeLut(size: number): Uint8Array {
	const data = new Uint8Array(size * size * size * 3);
	for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 256;
	return data;
}

function makeGrade(): ColorGradingSettings {
	return {
		colorWheels: {
			shadows: { r: 0.1, g: -0.05, b: 0.2 },
			midtones: { r: 0, g: 0.02, b: -0.01 },
			highlights: { r: -0.1, g: 0, b: 0.05 },
			shadowsLift: 0.03,
			midtonesGamma: 1.15,
			highlightsGain: 0.92,
		},
		curves: {
			rgb: [
				{ x: 0, y: 0 },
				{ x: 0.5, y: 0.6 },
				{ x: 1, y: 1 },
			],
			red: [
				{ x: 0, y: 0 },
				{ x: 1, y: 1 },
			],
			green: [
				{ x: 0, y: 0 },
				{ x: 1, y: 1 },
			],
			blue: [
				{ x: 0, y: 0.05 },
				{ x: 1, y: 0.95 },
			],
		},
		hsl: {
			hue: [5, 0, 0, -3, 0, 0, 0, 0],
			saturation: [0.2, 0, 0, 0, 0, -0.1, 0, 0],
			luminance: [0, 0, 0.1, 0, 0, 0, 0, 0],
		},
		lut: { data: makeLut(17), size: 17, intensity: 0.8 },
	};
}

// ── the store ────────────────────────────────────────────────────────────────

loadColorGradingSettings({});
assert.deepEqual(getColorGradingSettings("nope"), {}, "an ungraded clip reads empty");
assert.equal(hasAnyGrade({}), false, "an empty grade changes nothing");
assert.equal(
	hasAnyGrade({ hsl: { hue: [], saturation: [], luminance: [] } }),
	true,
	"any present stage counts as a grade",
);

{
	setColorGradingSettings("clip-a", { curves: makeGrade().curves });
	setColorGradingSettings("clip-a", { hsl: makeGrade().hsl });
	const grade = getColorGradingSettings("clip-a");
	assert.ok(grade.curves, "the first stage survives");
	assert.ok(grade.hsl, "setting a second stage merges rather than replaces");
}

{
	// Load must replace, not merge: a stale grade leaking into the next project
	// opened is the bug the other engine loaders were written to avoid.
	loadColorGradingSettings({ "clip-b": makeGrade() });
	assert.deepEqual(
		Object.keys(getAllColorGradingSettings()),
		["clip-b"],
		"loading a project drops the previous project's grades",
	);
}

{
	loadColorGradingSettings({ "clip-c": makeGrade(), "clip-empty": {} });
	assert.deepEqual(
		Object.keys(getAllColorGradingSettings()),
		["clip-c"],
		"clips with no actual grade are not persisted",
	);

	assert.equal(clearColorGradingSettings("clip-c"), true, "a grade can be cleared");
	assert.deepEqual(getAllColorGradingSettings(), {}, "clearing removes it from a save");
}

// ── serialization ────────────────────────────────────────────────────────────

{
	const original = makeGrade();
	// Through JSON, which is what the merge field and the database do.
	const revived = deserializeColorGrading(
		JSON.parse(JSON.stringify(serializeColorGrading(original))),
	);

	assert.deepEqual(revived.colorWheels, original.colorWheels, "wheels round-trip");
	assert.deepEqual(revived.curves, original.curves, "curves round-trip");
	assert.deepEqual(revived.hsl, original.hsl, "HSL ranges round-trip");
	assert.equal(revived.lut?.size, original.lut?.size, "LUT size round-trips");
	assert.equal(
		revived.lut?.intensity,
		original.lut?.intensity,
		"LUT intensity round-trips",
	);
	assert.deepEqual(
		Array.from(revived.lut?.data ?? []),
		Array.from(original.lut?.data ?? []),
		"every LUT byte survives base64",
	);
}

{
	// The reason for base64: a number array is roughly three times the size, and
	// the template save rides a 4.5MB body.
	const lut = { data: makeLut(33), size: 33, intensity: 1 };
	const base64Length = serializeColorGrading({ lut }).lut!.data.length;
	const arrayLength = JSON.stringify(Array.from(lut.data)).length;
	assert.ok(
		base64Length * 2 < arrayLength,
		`base64 (${base64Length}) must be far smaller than a number array (${arrayLength})`,
	);
}

{
	// Chunked encoding: a 64³ cube is ~786KB and would overflow the argument list
	// if it were passed to String.fromCharCode in one call.
	const big = { data: makeLut(64), size: 64, intensity: 1 };
	const revived = deserializeColorGrading(serializeColorGrading({ lut: big }));
	assert.equal(revived.lut?.data.length, big.data.length, "a 64³ LUT encodes whole");
	assert.equal(
		revived.lut?.data[big.data.length - 1],
		big.data[big.data.length - 1],
		"the last byte of a large LUT is intact",
	);
}

{
	// A corrupt grade must not stop a project from opening.
	assert.deepEqual(
		deserializeColorGrading({ lut: { data: "!!!not base64!!!", size: 33, intensity: 1 } }),
		{},
		"an undecodable LUT is dropped, not thrown",
	);
	assert.deepEqual(
		deserializeColorGrading({ lut: { data: "AAAA", size: 33, intensity: 1 } }),
		{},
		"a LUT too short for its declared size is dropped",
	);
	assert.deepEqual(deserializeColorGradingMap(undefined), {}, "a missing blob is empty");
	assert.deepEqual(
		deserializeColorGradingMap({ bad: null as never }),
		{},
		"a malformed entry is skipped",
	);
}

{
	const map = serializeColorGradingMap({ a: makeGrade(), b: {} });
	assert.deepEqual(Object.keys(map), ["a"], "empty grades are omitted from the blob");
	assert.deepEqual(
		Object.keys(deserializeColorGradingMap(JSON.parse(JSON.stringify(map)))),
		["a"],
		"the map round-trips through JSON",
	);
}

// ── stage order is shared between preview and export ─────────────────────────

// Wrapped in a function because tsx transforms these tests to CommonJS, which has
// no top-level await.
async function checkStageOrder(): Promise<void> {
	// Order matters — a LUT applied before a curve is a different picture than
	// after it — so both paths must call the one implementation.
	const calls: string[] = [];
	const image = { width: 2, height: 2 } as ImageBitmap;
	const stage = (name: string) => async () => {
		calls.push(name);
		return { image, processingTime: 1 };
	};
	const fakeEngine = {
		applyColorWheels: stage("wheels"),
		applyCurves: stage("curves"),
		applyLUT: stage("lut"),
		applyHSL: stage("hsl"),
	};

	const result = await applyColorGrading(
		fakeEngine as never,
		image,
		makeGrade(),
	);
	assert.deepEqual(
		calls,
		["wheels", "curves", "lut", "hsl"],
		"primary correction, then the look, then targeted adjustments",
	);
	assert.equal(result.processingTime, 4, "each stage's time is accumulated");

	calls.length = 0;
	await applyColorGrading(fakeEngine as never, image, { curves: makeGrade().curves });
	assert.deepEqual(calls, ["curves"], "absent stages are skipped entirely");

	calls.length = 0;
	const untouched = await applyColorGrading(fakeEngine as never, image, {});
	assert.deepEqual(calls, [], "an empty grade runs nothing");
	assert.equal(untouched.image, image, "and returns the frame unchanged");
}

// ── wiring ───────────────────────────────────────────────────────────────────

{
	const videoEngine = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/video/video-engine.ts"),
		"utf8",
	);
	assert.ok(
		videoEngine.includes("applyColorGrading"),
		"the export path applies colour grading; without this it is preview-only",
	);
	assert.ok(
		videoEngine.includes("colorGradingEngine?.dispose()"),
		"the export path disposes its grading engine, which holds a WebGL2 context",
	);
	assert.ok(
		videoEngine.includes("this.colorGradingEngine.resize("),
		"the grading canvas is matched to the frame, or grading would rescale it",
	);

	const bridge = readFileSync(
		join(ROOT, "packages/actioneditor-editor/bridges/effects-bridge.ts"),
		"utf8",
	);
	assert.ok(
		!/private clipColorGrading/.test(bridge),
		"the bridge no longer owns a private grading map that export cannot see",
	);
	assert.ok(
		bridge.includes("applyColorGrading("),
		"the preview path uses the shared chaining implementation",
	);

	const engineState = readFileSync(
		join(ROOT, "packages/actioneditor-editor/stores/engine-project-state.ts"),
		"utf8",
	);
	for (const fn of ["loadColorGradingSettings", "getAllColorGradingSettings"]) {
		assert.ok(
			engineState.includes(fn),
			`${fn} is wired into the shared load/collect seam, so both save paths cover it`,
		);
	}

	const liveEngines = readFileSync(join(ROOT, "lib/editor/live-engines.ts"), "utf8");
	assert.ok(
		liveEngines.includes("colorGradingSource"),
		"the template save path collects grading too",
	);
}

checkStageOrder()
	.then(() => {
		console.log("color-grading-persistence: all assertions passed");
	})
	.catch((err) => {
		console.error(err);
		process.exit(1);
	});
