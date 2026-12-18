import { readFileSync } from "node:fs";
/**
 * The text-animation registry (packages/actioneditor-core/src/text/text-animation-registry.ts):
 * the built-ins are in it in their fixed order, a plugin's animation can be
 * added, drawn and taken out again, and an id nothing is registered for is
 * no animation.
 *
 * Run: pnpm exec tsx test/text-animation-registry.test.ts
 */
import assert from "node:assert/strict";
import {
	ANIMATION_MAP,
	BUILT_IN_TEXT_ANIMATIONS,
	calculateUnitAnimationState,
	createDefaultAnimation,
	DEFAULT_UNIT_ANIMATION_STATE,
	getPresetInfo,
	TEXT_ANIMATION_PRESETS,
	type TextAnimationContext,
} from "../packages/actioneditor-core/src/text/text-animation-presets";
import {
	applyTextAnimation,
	getTextAnimation,
	isBuiltInTextAnimation,
	listTextAnimations,
	missingTextAnimations,
	onTextAnimationsChanged,
	registerTextAnimation,
	type TextAnimationDefinition,
	unregisterTextAnimation,
} from "../packages/actioneditor-core/src/text/text-animation-registry";
import { textAnimationEngine } from "../packages/actioneditor-core/src/text/text-animation";
import type { TextAnimation, TextClip } from "../packages/actioneditor-core/src/text/types";

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`ok - ${name}`);
}

/** The order the `TextAnimationPreset` union, and the old getAvailablePresets(), list them. */
const BUILT_INS = [
	"none",
	"typewriter",
	"fade",
	"slide-left",
	"slide-right",
	"slide-up",
	"slide-down",
	"scale",
	"blur",
	"bounce",
	"rotate",
	"wave",
	"shake",
	"pop",
	"glitch",
	"split",
	"flip",
	"word-by-word",
	"rainbow",
];

/** The editor menu's order before it read the registry (no "blur"). */
const OLD_MENU = BUILT_INS.filter((id) => id !== "blur");

/** TEXT_ANIMATION_PRESETS' own order, which it keeps. */
const OLD_INFO_ORDER = [
	"none",
	"typewriter",
	"fade",
	"slide-up",
	"slide-down",
	"slide-left",
	"slide-right",
	"scale",
	"blur",
	"bounce",
	"rotate",
	"pop",
	"flip",
	"split",
	"word-by-word",
	"wave",
	"shake",
	"glitch",
	"rainbow",
];

function context(preset: string, progress: number, isIn: boolean, index = 2): TextAnimationContext {
	const animation: TextAnimation = {
		preset,
		params: {},
		inDuration: 0.6,
		outDuration: 0.4,
		stagger: 0.03,
		unit: "character",
	};
	return {
		unit: { text: "a", index, totalUnits: 6, x: 10, y: 20, width: 8, height: 16 },
		progress,
		isIn,
		animation,
		totalDuration: 3,
	};
}

function clip(preset: string, extra: Partial<TextAnimation> = {}): TextClip {
	return {
		id: "c1",
		trackId: "t1",
		startTime: 0,
		duration: 2,
		text: "hi yo",
		style: { fontFamily: "Inter", fontSize: 40, color: "#fff", letterSpacing: 0, lineHeight: 1.2 },
		transform: {
			position: { x: 0.5, y: 0.5 },
			scale: { x: 1, y: 1 },
			rotation: 0,
			opacity: 1,
			anchor: { x: 0.5, y: 0.5 },
		},
		animation: { preset, params: {}, inDuration: 0.5, outDuration: 0.5, ...extra },
	} as unknown as TextClip;
}

const wobble: TextAnimationDefinition = {
	id: "acme/wobble",
	label: "Wobble",
	description: "Letters rock from side to side",
	category: "continuous",
	defaults: { params: { waveAmplitude: 4 }, unit: "word", stagger: 0.1, inDuration: 0.7, outDuration: 0.2 },
	apply: (ctx) => ({
		opacity: ctx.progress,
		scale: { x: 1, y: 1 },
		rotation: ctx.unit.index * 10,
		offsetX: ctx.isIn ? 5 : -5,
		offsetY: 0,
		blur: 0,
	}),
};

test("every built-in is registered, in the order it has always had", () => {
	assert.deepEqual(
		listTextAnimations().map((a) => a.id),
		BUILT_INS,
	);
	assert.deepEqual(Object.keys(ANIMATION_MAP), BUILT_INS);
	assert.deepEqual(textAnimationEngine.getAvailablePresets(), BUILT_INS);
	for (const id of BUILT_INS) {
		assert.equal(isBuiltInTextAnimation(id), true);
		assert.equal(getTextAnimation(id)?.apply, ANIMATION_MAP[id as keyof typeof ANIMATION_MAP]);
	}
	assert.equal(BUILT_IN_TEXT_ANIMATIONS.length, BUILT_INS.length);
});

test("the menu's list is the old one: every built-in but blur", () => {
	assert.deepEqual(
		listTextAnimations()
			.filter((a) => !a.hidden)
			.map((a) => a.id),
		OLD_MENU,
	);
});

test("TEXT_ANIMATION_PRESETS keeps its own order and feeds the registry", () => {
	assert.deepEqual(
		TEXT_ANIMATION_PRESETS.map((p) => p.id),
		OLD_INFO_ORDER,
	);
	for (const info of TEXT_ANIMATION_PRESETS) {
		const def = getTextAnimation(info.id);
		assert.equal(def?.label, info.name);
		assert.equal(def?.category, info.category);
		assert.deepEqual(def?.defaults, {
			params: info.defaultParams,
			unit: info.defaultUnit,
			stagger: info.defaultStagger,
			inDuration: info.defaultInDuration,
			outDuration: info.defaultOutDuration,
		});
		assert.equal(getPresetInfo(info.id), info);
	}
});

test("a built-in draws through the registry exactly as its function does", () => {
	for (const id of BUILT_INS) {
		// These three read Math.random or Date.now; they are compared by identity above.
		if (id === "shake" || id === "glitch" || id === "wave") continue;
		for (const isIn of [true, false]) {
			for (const progress of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
				for (const index of [0, 2, 5]) {
					const ctx = context(id, progress, isIn, index);
					const direct = ANIMATION_MAP[id as keyof typeof ANIMATION_MAP](ctx);
					assert.deepEqual(calculateUnitAnimationState(ctx), direct, `${id} ${isIn} ${progress}`);
					assert.deepEqual(applyTextAnimation(ctx), direct);
				}
			}
		}
	}
});

test("an id nothing is registered for is no animation, in both renderers", () => {
	for (const id of ["acme/nope", "nope", "constructor", "__proto__", "toString", ""]) {
		assert.equal(getTextAnimation(id), undefined);
		assert.equal(calculateUnitAnimationState(context(id, 0.3, true)), DEFAULT_UNIT_ANIMATION_STATE);
	}
	const c = clip("acme/nope");
	const state = textAnimationEngine.getAnimatedState(c, 0.1);
	assert.equal(state.opacity, 1);
	assert.equal(state.transform, c.transform);
	assert.equal(state.visibleText, "hi yo");
	assert.equal(state.characterStates, undefined);
	assert.deepEqual(createDefaultAnimation("acme/nope"), { preset: "none", params: {}, inDuration: 0, outDuration: 0 });
	assert.deepEqual(missingTextAnimations(["fade", "acme/nope", null, "acme/nope", undefined, "other/one"]), [
		"acme/nope",
		"other/one",
	]);
});

test("acme/wobble can be registered, listed, applied and unregistered", () => {
	let calls = 0;
	const off = onTextAnimationsChanged(() => calls++);
	const before = listTextAnimations();
	assert.equal(listTextAnimations(), before, "the list is one array until it changes");

	registerTextAnimation(wobble);
	assert.equal(calls, 1);
	registerTextAnimation(wobble);
	assert.equal(calls, 1, "the same object again is a no-op");
	assert.equal(getTextAnimation("acme/wobble"), wobble);
	assert.equal(isBuiltInTextAnimation("acme/wobble"), false);
	assert.notEqual(listTextAnimations(), before);
	assert.deepEqual(
		listTextAnimations().map((a) => a.id),
		[...BUILT_INS, "acme/wobble"],
	);
	assert.deepEqual(missingTextAnimations(["acme/wobble", "fade"]), []);
	// The engine's built-in list does not grow.
	assert.deepEqual(textAnimationEngine.getAvailablePresets(), BUILT_INS);

	// The per-unit renderer (CharacterAnimator's path).
	assert.deepEqual(calculateUnitAnimationState(context("acme/wobble", 0.4, true, 3)), {
		opacity: 0.4,
		scale: { x: 1, y: 1 },
		rotation: 30,
		offsetX: 5,
		offsetY: 0,
		blur: 0,
	});

	// Its description and defaults.
	assert.equal(getPresetInfo("acme/wobble")?.name, "Wobble");
	assert.deepEqual(createDefaultAnimation("acme/wobble"), {
		preset: "acme/wobble",
		params: { waveAmplitude: 4 },
		inDuration: 0.7,
		outDuration: 0.2,
		stagger: 0.1,
		unit: "word",
	});
	assert.deepEqual(textAnimationEngine.createAnimationPreset("acme/wobble", 0.5, 0.5, { easing: "linear" }), {
		preset: "acme/wobble",
		params: { easing: "linear", waveAmplitude: 4 },
		inDuration: 0.5,
		outDuration: 0.5,
		stagger: 0.1,
		unit: "word",
	});

	// The clip renderer (TitleEngine's path): one state a letter.
	const inState = textAnimationEngine.getAnimatedState(clip("acme/wobble"), 0.25);
	assert.equal(inState.visibleText, "hi yo");
	assert.equal(inState.characterStates?.length, 5);
	assert.deepEqual(inState.characterStates?.[3], {
		char: "y",
		index: 3,
		opacity: 0.5,
		offsetX: 5,
		offsetY: 0,
		scale: 1,
		rotation: 30,
		scaleX: 1,
		scaleY: 1,
		skewX: 0,
		skewY: 0,
		blur: 0,
	});
	const held = textAnimationEngine.getAnimatedState(clip("acme/wobble"), 1);
	assert.equal(held.characterStates?.[0]?.opacity, 1);
	const outState = textAnimationEngine.getAnimatedState(clip("acme/wobble"), 1.75);
	assert.equal(outState.characterStates?.[0]?.offsetX, -5);
	assert.equal(outState.characterStates?.[0]?.opacity, 0.5);
	// By word: both letters of "yo" are unit 1 of 2.
	const byWord = textAnimationEngine.getAnimatedState(clip("acme/wobble", { unit: "word" }), 0.25);
	assert.deepEqual(
		byWord.characterStates?.map((s) => s.rotation),
		[0, 0, 0, 10, 10],
	);

	assert.equal(unregisterTextAnimation("acme/wobble"), true);
	assert.equal(calls, 2);
	assert.equal(unregisterTextAnimation("acme/wobble"), false);
	assert.equal(calls, 2);
	assert.equal(getTextAnimation("acme/wobble"), undefined);
	assert.deepEqual(
		listTextAnimations().map((a) => a.id),
		BUILT_INS,
	);
	assert.equal(calculateUnitAnimationState(context("acme/wobble", 0.4, true)), DEFAULT_UNIT_ANIMATION_STATE);
	assert.equal(textAnimationEngine.getAnimatedState(clip("acme/wobble"), 0.25).characterStates, undefined);
	off();
});

test("collisions and bad ids throw; a built-in cannot be replaced or removed", () => {
	registerTextAnimation(wobble);
	assert.throws(() => registerTextAnimation({ ...wobble }), /already registered/);
	unregisterTextAnimation("acme/wobble");

	const apply = wobble.apply;
	assert.throws(() => registerTextAnimation({ id: "fade", label: "Mine", apply }), /already registered/);
	for (const id of ["wobble", "Acme/Wobble", "acme/", "/wobble", "acme/wobble/two", "acme wobble", ""]) {
		assert.throws(() => registerTextAnimation({ id, label: "X", apply }), /owner\/name/, id);
	}
	assert.throws(() => registerTextAnimation({ id: "acme/no-label", label: " ", apply }), /label/);
	assert.throws(
		() => registerTextAnimation({ id: "acme/no-apply", label: "X" } as unknown as TextAnimationDefinition),
		/apply/,
	);
	assert.equal(unregisterTextAnimation("fade"), false);
	assert.equal(getTextAnimation("fade")?.apply, ANIMATION_MAP.fade);
	assert.deepEqual(
		listTextAnimations().map((a) => a.id),
		BUILT_INS,
	);
});

test("a registered animation that throws or returns junk is no animation", () => {
	registerTextAnimation({
		id: "acme/broken",
		label: "Broken",
		apply: () => {
			throw new Error("boom");
		},
	});
	registerTextAnimation({ id: "acme/empty", label: "Empty", apply: () => undefined as never });
	registerTextAnimation({ id: "acme/partial", label: "Partial", apply: () => ({ offsetY: 7 }) as never });
	assert.equal(calculateUnitAnimationState(context("acme/broken", 0.5, true)), DEFAULT_UNIT_ANIMATION_STATE);
	assert.equal(calculateUnitAnimationState(context("acme/empty", 0.5, true)), DEFAULT_UNIT_ANIMATION_STATE);
	assert.deepEqual(calculateUnitAnimationState(context("acme/partial", 0.5, true)), {
		...DEFAULT_UNIT_ANIMATION_STATE,
		offsetY: 7,
	});
	const drawn = textAnimationEngine.getAnimatedState(clip("acme/broken"), 0.25);
	assert.equal(drawn.characterStates?.[0]?.opacity, 1);
	for (const id of ["acme/broken", "acme/empty", "acme/partial"]) unregisterTextAnimation(id);
});

test("a registered animation's blur, skew, colour and scale by axis reach the letters", () => {
	registerTextAnimation({
		id: "acme/smear",
		label: "Smear",
		apply: () => ({ ...DEFAULT_UNIT_ANIMATION_STATE, scale: { x: 2, y: 0.5 }, blur: 6, skewX: 200, skewY: -10, color: "#ff0000" }),
	});
	const letter = textAnimationEngine.getAnimatedState(clip("acme/smear"), 0.25).characterStates?.[0];
	assert.equal(letter?.scaleX, 2);
	assert.equal(letter?.scaleY, 0.5);
	assert.equal(letter?.scale, 1.25);
	assert.equal(letter?.blur, 6);
	assert.equal(letter?.skewX, 89);
	assert.equal(letter?.skewY, -10);
	assert.equal(letter?.color, "#ff0000");
	unregisterTextAnimation("acme/smear");
	// Both letter loops draw them.
	for (const file of ["packages/actioneditor-core/src/text/title-engine.ts", "packages/actioneditor-editor/editor/preview/canvas-renderers.ts"]) {
		const source = readFileSync(file, "utf8");
		for (const part of ["charState.scaleX ?? charState.scale", "charState.skewX", "charState.blur", "charState.color ??"]) {
			assert.ok(source.includes(part), `${file} draws ${part}`);
		}
	}
});

test("the clip renderer's built-ins are untouched by the registry", () => {
	// Deterministic ones, at several times; the registry branch must not catch them.
	const fade = textAnimationEngine.getAnimatedState(clip("fade"), 0.25);
	assert.equal(fade.characterStates, undefined);
	assert.ok(fade.opacity > 0 && fade.opacity < 1);
	const type = textAnimationEngine.getAnimatedState(clip("typewriter", { params: { easing: "linear" } }), 0.25);
	assert.equal(type.visibleText, "hi");
	const none = clip("none");
	assert.equal(textAnimationEngine.getAnimatedState(none, 0.25).transform, none.transform);
});

console.log(`\n${passed} passed`);
