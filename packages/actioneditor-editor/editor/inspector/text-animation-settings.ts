/**
 * The generic settings of a registered text animation: what the inspector
 * shows for an animation that is not a built-in (a plugin's
 * `contributes.textAnimations`, or one registered in code), which has no
 * settings block written for it in ./TextAnimationSection.tsx.
 *
 * Every animation has an in and an out duration. A registered one also gets
 * the controls its definition's `settings` names (`TextAnimationSetting` in
 * core's text/text-animation-registry.ts): unit, stagger, easing. With no
 * `settings` it gets unit and stagger. A built-in gets none of this: its
 * block is its own.
 *
 * Pure: no React, no store.
 *
 * Tests: test/text-animation-settings.test.ts.
 */
import { isBuiltInTextAnimation, type TextAnimation, type TextAnimationDefinition, type TextAnimationSetting } from "@actioneditor/core";

export type TextAnimationUnit = NonNullable<TextAnimation["unit"]>;

/** What a clip's unit can be, in the order the menu lists them. */
export const TEXT_ANIMATION_UNITS: readonly TextAnimationUnit[] = ["character", "word", "line"];

/** Seconds between units: the range a spec's stagger is kept in (declarative-text-animation.ts). */
export const TEXT_ANIMATION_STAGGER_MAX = 2;

const DEFAULT_SETTINGS: readonly TextAnimationSetting[] = ["unit", "stagger"];

/**
 * The generic controls to show for `def`, in a fixed order. Empty for a
 * built-in, for no definition (an id nothing is registered for draws as no
 * animation), and for a definition that names none.
 */
export function genericTextAnimationSettings(def: TextAnimationDefinition | undefined): TextAnimationSetting[] {
	if (!def || isBuiltInTextAnimation(def.id)) return [];
	const named = def.settings ?? DEFAULT_SETTINGS;
	return (["unit", "stagger", "easing"] as const).filter((setting) => named.includes(setting));
}

/** Whether the animation is a registered one, whose clip values are edited in place (its unit and stagger are kept). */
export function isRegisteredTextAnimation(def: TextAnimationDefinition | undefined): def is TextAnimationDefinition {
	return !!def && !isBuiltInTextAnimation(def.id);
}

/** The unit and stagger a clip draws with: its own, else the definition's defaults, else each character with no stagger. */
export function effectiveUnitAndStagger(
	animation: Pick<TextAnimation, "unit" | "stagger"> | undefined,
	def: TextAnimationDefinition | undefined,
): { unit: TextAnimationUnit; stagger: number } {
	const unit = animation?.unit ?? def?.defaults?.unit ?? "character";
	// 0 on the clip is read as "the animation's own" where it is drawn.
	const stagger = animation?.stagger || def?.defaults?.stagger || 0;
	return { unit, stagger: clampStagger(stagger) };
}

/**
 * The least stagger the control offers. A clip's stagger of 0 means "the
 * animation's own" where it is drawn (the built-ins and a spec read it so),
 * so an animation that has one cannot be set to none: the control stops a
 * step above.
 */
export function staggerMin(def: TextAnimationDefinition | undefined): number {
	return (def?.defaults?.stagger ?? 0) > 0 ? TEXT_ANIMATION_STAGGER_STEP : 0;
}

export const TEXT_ANIMATION_STAGGER_STEP = 0.01;

export function clampStagger(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(TEXT_ANIMATION_STAGGER_MAX, Math.max(0, value));
}

/**
 * The durations a clip gets when a registered animation is first picked:
 * the definition's own, kept inside the clip. Null when it names none (the
 * clip keeps the durations it had).
 */
export function pickedDurations(def: TextAnimationDefinition | undefined, clipDuration: number): { inDuration: number; outDuration: number } | null {
	if (!isRegisteredTextAnimation(def)) return null;
	const { inDuration, outDuration } = def.defaults ?? {};
	if (inDuration === undefined && outDuration === undefined) return null;
	const fit = (seconds: number | undefined, fallback: number) => Math.min(Math.max(0, seconds ?? fallback), Math.max(0, clipDuration));
	return { inDuration: fit(inDuration, 0.5), outDuration: fit(outDuration, 0.5) };
}

/** What a generic control may change on a clip's animation. */
export interface TextAnimationSettingsPatch {
	inDuration?: number;
	outDuration?: number;
	unit?: TextAnimationUnit;
	stagger?: number;
	easing?: TextAnimation["params"]["easing"];
}

/** `animation` with the patch applied and everything else kept: its preset, its other params, its unit and stagger. */
export function withTextAnimationSettings(animation: TextAnimation, patch: TextAnimationSettingsPatch): TextAnimation {
	return {
		...animation,
		...(patch.inDuration !== undefined ? { inDuration: Math.max(0, patch.inDuration) } : {}),
		...(patch.outDuration !== undefined ? { outDuration: Math.max(0, patch.outDuration) } : {}),
		...(patch.unit !== undefined ? { unit: patch.unit } : {}),
		...(patch.stagger !== undefined ? { stagger: clampStagger(patch.stagger) } : {}),
		...(patch.easing !== undefined ? { params: { ...animation.params, easing: patch.easing } } : {}),
	};
}
