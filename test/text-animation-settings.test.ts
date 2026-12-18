/**
 * The generic settings the inspector shows for a registered text animation
 * (packages/actioneditor-editor/editor/inspector/text-animation-settings.ts).
 *
 *   pnpm exec tsx test/text-animation-settings.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	DEFAULT_UNIT_ANIMATION_STATE,
	getTextAnimation,
	registerTextAnimation,
	registerTextAnimationSpec,
	type TextAnimation,
	type TextAnimationDefinition,
	textAnimationEngine,
	unregisterTextAnimation,
} from "../packages/actioneditor-core/src/text";
import {
	clampStagger,
	effectiveUnitAndStagger,
	genericTextAnimationSettings,
	isRegisteredTextAnimation,
	pickedDurations,
	staggerMin,
	TEXT_ANIMATION_UNITS,
	withTextAnimationSettings,
} from "../packages/actioneditor-editor/editor/inspector/text-animation-settings";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const fadeIn = { in: { tracks: { opacity: [{ at: 0, value: 0 }, { at: 1, value: 1 }] } } };
const code = (id: string, over: Partial<TextAnimationDefinition> = {}): TextAnimationDefinition => ({
	id,
	label: id,
	apply: () => DEFAULT_UNIT_ANIMATION_STATE,
	...over,
});

test("a built-in and an unknown id get no generic controls", () => {
	assert.deepEqual(genericTextAnimationSettings(getTextAnimation("fade")), []);
	assert.deepEqual(genericTextAnimationSettings(getTextAnimation("none")), []);
	assert.deepEqual(genericTextAnimationSettings(undefined), []);
	assert.equal(isRegisteredTextAnimation(getTextAnimation("fade")), false);
	assert.equal(isRegisteredTextAnimation(undefined), false);
	assert.equal(pickedDurations(getTextAnimation("typewriter"), 10), null, "a built-in keeps the section's own rule");
});

test("a spec gets unit and stagger; one that moves the whole text gets neither", () => {
	const off = registerTextAnimationSpec("plugin-test/rise", "Rise", { ...fadeIn, unit: "word", stagger: 0.08, inDuration: 0.6, outDuration: 0.2 });
	const offAll = registerTextAnimationSpec("plugin-test/whole", "Whole", { ...fadeIn, unit: "all" });
	try {
		const rise = getTextAnimation("plugin-test/rise");
		assert.ok(isRegisteredTextAnimation(rise));
		assert.deepEqual(genericTextAnimationSettings(rise), ["unit", "stagger"]);
		assert.deepEqual(genericTextAnimationSettings(getTextAnimation("plugin-test/whole")), [], "nothing to stagger");
		assert.deepEqual(effectiveUnitAndStagger(undefined, rise), { unit: "word", stagger: 0.08 });
		assert.equal(staggerMin(rise), 0.01, "0 on a clip is read as the animation's own");
		assert.equal(staggerMin(getTextAnimation("plugin-test/whole")), 0);
		// First picked: its own durations, kept inside the clip.
		assert.deepEqual(pickedDurations(rise, 10), { inDuration: 0.6, outDuration: 0.2 });
		assert.deepEqual(pickedDurations(rise, 0.4), { inDuration: 0.4, outDuration: 0.2 });
	} finally {
		off();
		offAll();
	}
});

test("a definition names its controls; with none named it gets unit and stagger", () => {
	const a = code("test/plain");
	const b = code("test/eased", { settings: ["easing", "stagger"] });
	const c = code("test/bare", { settings: [] });
	for (const def of [a, b, c]) registerTextAnimation(def);
	try {
		assert.deepEqual(genericTextAnimationSettings(a), ["unit", "stagger"]);
		assert.deepEqual(genericTextAnimationSettings(b), ["stagger", "easing"], "a fixed order");
		assert.deepEqual(genericTextAnimationSettings(c), []);
		assert.equal(pickedDurations(a, 10), null, "no durations of its own: the clip keeps what it had");
		assert.deepEqual(effectiveUnitAndStagger(undefined, a), { unit: "character", stagger: 0 });
	} finally {
		for (const def of [a, b, c]) unregisterTextAnimation(def.id);
	}
});

test("a control changes its own field and keeps the rest of the clip's animation", () => {
	const off = registerTextAnimationSpec("plugin-test/keep", "Keep", { ...fadeIn, unit: "word", stagger: 0.08 });
	try {
		const made = textAnimationEngine.createAnimationPreset("plugin-test/keep", 0.6, 0.2);
		assert.equal(made.unit, "word");
		assert.equal(made.stagger, 0.08);
		const byLine = withTextAnimationSettings(made, { unit: "line" });
		assert.deepEqual(byLine, { ...made, unit: "line" });
		const slower = withTextAnimationSettings(byLine, { stagger: 0.25 });
		assert.equal(slower.unit, "line", "the unit set before is kept");
		assert.equal(slower.stagger, 0.25);
		const longer = withTextAnimationSettings(slower, { inDuration: 1.5 });
		assert.deepEqual(longer, { ...made, unit: "line", stagger: 0.25, inDuration: 1.5 }, "a duration does not put the defaults back");
		assert.deepEqual(effectiveUnitAndStagger(longer, getTextAnimation("plugin-test/keep")), { unit: "line", stagger: 0.25 });
		const eased = withTextAnimationSettings(longer, { easing: "ease-in" });
		assert.equal(eased.params.easing, "ease-in");
		assert.equal(eased.preset, "plugin-test/keep");
		assert.equal(made.unit, "word", "the clip's own object is not changed");
	} finally {
		off();
	}
});

test("values are kept in range", () => {
	const animation: TextAnimation = { preset: "plugin-test/x", params: {}, inDuration: 0.5, outDuration: 0.5 };
	assert.equal(withTextAnimationSettings(animation, { stagger: 9 }).stagger, 2);
	assert.equal(withTextAnimationSettings(animation, { stagger: -1 }).stagger, 0);
	assert.equal(withTextAnimationSettings(animation, { inDuration: -3 }).inDuration, 0);
	assert.equal(clampStagger(Number.NaN), 0);
	assert.deepEqual([...TEXT_ANIMATION_UNITS], ["character", "word", "line"]);
});

test("the inspector shows the generic controls and edits a registered animation in place", () => {
	const section = read("packages/actioneditor-editor/editor/inspector/TextAnimationSection.tsx");
	assert.match(section, /const genericSettings = genericTextAnimationSettings\(currentDefinition\);/);
	assert.match(section, /updateTextAnimation\(clipId, withTextAnimationSettings\(currentAnimation, patch\)\);/);
	for (const setting of ["unit", "stagger", "easing"]) assert.ok(section.includes(`genericSettings.includes("${setting}")`), setting);
	assert.match(section, /if \(patchRegistered\(\{ inDuration: newInDuration \}\)\) return;/, "a duration keeps the clip's unit and stagger");
	assert.match(section, /const picked = pickedDurations\(getTextAnimation\(preset\), clipDuration\);/);
	const messages = JSON.parse(read("lib/i18n/messages/en/inspectorSections.json")).textAnimationSection.generic;
	for (const unit of TEXT_ANIMATION_UNITS) assert.ok(messages.units[unit], unit);
	assert.ok(messages.heading && messages.unit && messages.stagger);
});
