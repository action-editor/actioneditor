/**
 * The effect chain is stored twice — the EffectsBridge copy that the preview
 * reads, and `clip.effects` which the export reads — and two mutations only ever
 * updated the bridge:
 *
 *   - `toggleVideoEffect` left `clip.effects[].enabled` untouched, so an effect
 *     switched off vanished from the preview but still rendered into the MP4.
 *     `VideoEffectsEngine.applyEffects` filters on `enabled`, so the stale flag
 *     was load-bearing.
 *   - `reorderVideoEffects` left `clip.effects` in its original order, so the
 *     export applied the same effects in a different order than the preview.
 *     Effects don't commute; blur-then-sharpen is not sharpen-then-blur.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	reorderEffectChain,
	setEffectEnabled,
} from "../packages/actioneditor-core/src/video/effect-chain";
import { RENDERED_EFFECT_TYPES } from "../packages/actioneditor-core/src/video/video-effects-engine";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();

const chain = () => [
	{ id: "a", enabled: true },
	{ id: "b", enabled: true },
	{ id: "c", enabled: false },
];

// ── reordering ───────────────────────────────────────────────────────────────

assert.deepEqual(
	reorderEffectChain(chain(), ["c", "a", "b"]).map((e) => e.id),
	["c", "a", "b"],
	"a full list reorders exactly as given",
);

assert.deepEqual(
	reorderEffectChain(chain(), []).map((e) => e.id),
	["a", "b", "c"],
	"an empty list leaves the chain alone rather than emptying it",
);

{
	// The dangerous case: a caller naming a subset must not delete the rest. A
	// filter-based implementation drops the unnamed effects, which removes them
	// from the render instead of reordering them.
	const result = reorderEffectChain(chain(), ["c"]);
	assert.deepEqual(
		result.map((e) => e.id),
		["c", "a", "b"],
		"unnamed effects are kept, in their original relative order",
	);
	assert.equal(result.length, 3, "no effect is lost to a partial reorder");
}

assert.deepEqual(
	reorderEffectChain(chain(), ["b", "nope", "a"]).map((e) => e.id),
	["b", "a", "c"],
	"unknown ids are ignored without shifting anything else",
);

{
	const result = reorderEffectChain(chain(), ["b", "b", "a"]);
	assert.deepEqual(
		result.map((e) => e.id),
		["b", "a", "c"],
		"a duplicated id does not duplicate the effect",
	);
	assert.equal(new Set(result.map((e) => e.id)).size, result.length, "ids stay unique");
}

{
	// Reordering must not disturb any other field — notably `enabled`, or a
	// reorder would silently re-enable a disabled effect.
	const result = reorderEffectChain(chain(), ["c", "b", "a"]);
	assert.equal(
		result.find((e) => e.id === "c")?.enabled,
		false,
		"a disabled effect stays disabled through a reorder",
	);
}

// ── enable / disable ─────────────────────────────────────────────────────────

{
	const result = setEffectEnabled(chain(), "a", false);
	assert.equal(result[0].enabled, false, "the named effect is disabled");
	assert.deepEqual(
		result.map((e) => e.id),
		["a", "b", "c"],
		"toggling does not reorder the chain",
	);
	assert.equal(result[1].enabled, true, "other effects are untouched");
}

assert.equal(
	setEffectEnabled(chain(), "c", true)[2].enabled,
	true,
	"a disabled effect can be re-enabled",
);

assert.deepEqual(
	setEffectEnabled(chain(), "missing", false).map((e) => e.enabled),
	[true, true, false],
	"an unknown id is a no-op rather than an error",
);

{
	const input = chain();
	const output = setEffectEnabled(input, "a", false);
	assert.notEqual(output, input, "a new array is returned so re-renders trigger");
	assert.equal(input[0].enabled, true, "the input array is not mutated");
}

// ── both store actions reach clip.effects ────────────────────────────────────

{
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");

	for (const action of ["toggleVideoEffect", "reorderVideoEffects"]) {
		// Four spaces of indentation picks the implementation inside its slice
		// (stores/project-store/*-slice.ts); the two-space match is the ProjectState
		// interface declaration, which of course contains no call at all.
		const start = store.indexOf(`    ${action}: (`);
		assert.ok(start > 0, `${action} is implemented in the store`);
		const body = store.slice(start, start + 1800);
		assert.ok(
			body.includes("updateClipInPlace"),
			`${action} writes through to clip.effects, which is what export reads`,
		);
	}
}

{
	// If the engine ever stops filtering on `enabled`, the toggle fix is inert and
	// this test should say so rather than passing vacuously.
	const engine = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/video/video-effects-engine.ts"),
		"utf8",
	);
	assert.ok(
		/effects\.filter\(\(e\) => e\.enabled\)/.test(engine),
		"the render path still honours effect.enabled",
	);

	const videoEngine = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/video/video-engine.ts"),
		"utf8",
	);
	assert.ok(
		videoEngine.includes("applyEffects(") && videoEngine.includes("clip.effects"),
		"the export path still reads clip.effects, so the two copies must agree",
	);
}

// ── every offered effect has a renderer ──────────────────────────────────────

{
	// The Inspector's Add-effect menu, the bridge's defaults and the engine's
	// render path are three lists that must agree. They drifted once: five types
	// reached the menu and the defaults but never the renderer, so users could add
	// Drop Shadow, Glow, Motion Blur, Radial Blur or Chromatic Aberration, drag
	// the sliders and see no change in either preview or export.
	//
	// `video-effects.spec.ts` proves each one changes pixels; this only keeps the
	// three lists from diverging again.
	const engine = readFileSync(
		join(ROOT, "packages/actioneditor-core/src/video/video-effects-engine.ts"),
		"utf8",
	);

	// Each type is dispatched by a `case` somewhere: buildCSSFilter for the ones
	// canvas filters cover, applyEffectPixelLevel for the per-pixel passes, and
	// applyEffectComposite for glow and shadow.
	for (const type of RENDERED_EFFECT_TYPES) {
		assert.ok(
			engine.includes(`case "${type}"`),
			`${type} has no branch in the render path, so adding it would do nothing`,
		);
	}

	const ui = readFileSync(
		join(ROOT, "packages/actioneditor-editor/editor/inspector/VideoEffectsSection.tsx"),
		"utf8",
	);
	const offered = [...ui.matchAll(/\{\s*type:\s*"([a-zA-Z-]+)"\s*,\s*label:/g)].map(
		(m) => m[1],
	);
	assert.ok(offered.length > 0, "the Add-effect menu was parsed");

	const rendered = new Set<string>(RENDERED_EFFECT_TYPES);
	const unrenderable = offered.filter((t) => !rendered.has(t));
	assert.deepEqual(
		unrenderable,
		[],
		`the Add-effect menu offers types with no renderer: ${unrenderable.join(", ")}`,
	);

	const bridge = readFileSync(
		join(ROOT, "packages/actioneditor-editor/bridges/effects-bridge.ts"),
		"utf8",
	);
	assert.ok(
		bridge.includes("(typeof RENDERED_EFFECT_TYPES)[number]"),
		"VideoEffectType is derived from the engine list rather than hand-maintained",
	);
}

console.log("effect-chain-parity: all assertions passed");
