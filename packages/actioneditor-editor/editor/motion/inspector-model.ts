/**
 * Pure model behind the Inspector's Motion section. Builds the rows the
 * dropdowns show (a hand-edited clip shows "Custom" until a knob changes) and
 * the full spec one knob change hands to `applyMotionToClip`. No React, no
 * stores: test/motion-inspector.test.ts drives it with fakes.
 */

import {
	type ClipMotion,
	DEFAULT_LOOK,
	FOLLOW,
	type Follow,
	type Look,
	MOTION_KNOBS,
	type MotionSpec,
	motionForLook,
} from "@/lib/template/components/motion";

/** The dropdown's value for a hand-authored clip. */
export const CUSTOM_VALUE = "custom";
/** The Follow picker's value for a fixed rest. */
export const FOLLOW_NONE = "none";

export type MotionKnob = keyof typeof MOTION_KNOBS;
export type MotionToggle = "shadow" | "avoidFace" | "sound" | "snapToBeat";

export const MOTION_KNOB_LABELS: Record<MotionKnob, string> = {
	enter: "Enter",
	rest: "Rest",
	idle: "Idle",
	exit: "Exit",
	frame: "Frame",
	path: "Path",
	emphasis: "Emphasis",
	speed: "Speed",
};

export const MOTION_TOGGLE_LABELS: Record<MotionToggle, string> = {
	shadow: "Shadow",
	avoidFace: "Avoid face",
	sound: "Sound",
	snapToBeat: "Snap to beat",
};

export const FOLLOW_OPTIONS: ReadonlyArray<{ value: Follow | typeof FOLLOW_NONE; label: string }> = [
	{ value: FOLLOW_NONE, label: "None" },
	{ value: "face", label: "Face" },
	{ value: "hand", label: "Hand" },
	{ value: "custom", label: "Custom region" },
];

export interface KnobRow {
	key: MotionKnob;
	label: string;
	options: readonly string[];
	/** The selected value; `CUSTOM_VALUE` for a hand-edited clip. */
	value: string;
	/** The clip has hand keyframes: the row shows "Custom" until it changes. */
	custom: boolean;
}

export interface ToggleRow {
	key: MotionToggle;
	label: string;
	/** `null` while the clip is custom (the toggle shows unset). */
	value: boolean | null;
}

export interface MotionModelContext {
	look?: Look;
	/** Graphic kind slug, so the Look's per-kind overrides apply. */
	kind?: string;
	/** Words or a shape: the Look's frame goes round a picture only (compileMotion). */
	unframed?: boolean;
}

/** The spec a clip would have had the Look chosen it: the base for a change away from "custom". */
export function baseSpec(current: ClipMotion | null | undefined, ctx: MotionModelContext = {}): MotionSpec {
	if (current && current !== CUSTOM_VALUE) return current;
	const spec = motionForLook(ctx.look ?? DEFAULT_LOOK, ctx.kind);
	return ctx.unframed ? { ...spec, frame: "none" } : spec;
}

/** One row per enum knob, in `MOTION_KNOBS` order. */
export function knobRows(current: ClipMotion | null | undefined, ctx: MotionModelContext = {}): KnobRow[] {
	const custom = current === CUSTOM_VALUE;
	const spec = baseSpec(current, ctx);
	return (Object.keys(MOTION_KNOBS) as MotionKnob[]).map((key) => ({
		key,
		label: MOTION_KNOB_LABELS[key],
		options: MOTION_KNOBS[key],
		value: custom ? CUSTOM_VALUE : spec[key],
		custom,
	}));
}

export function toggleRows(current: ClipMotion | null | undefined, ctx: MotionModelContext = {}): ToggleRow[] {
	const custom = current === CUSTOM_VALUE;
	const spec = baseSpec(current, ctx);
	return (Object.keys(MOTION_TOGGLE_LABELS) as MotionToggle[]).map((key) => ({
		key,
		label: MOTION_TOGGLE_LABELS[key],
		value: custom ? null : spec[key],
	}));
}

/** What the Follow picker shows. */
export function followValue(current: ClipMotion | null | undefined): string {
	if (current === CUSTOM_VALUE) return CUSTOM_VALUE;
	return current?.follow ?? FOLLOW_NONE;
}

export type MotionChange =
	| { knob: MotionKnob; value: string }
	| { knob: MotionToggle; value: boolean }
	| { knob: "follow"; value: string };

/**
 * The full spec for one change. From "custom" (or an untouched clip) it starts
 * at the Look's spec so the other knobs are sensible, then sets the one knob.
 * Unknown enum values are ignored (the spec comes back unchanged).
 */
export function nextSpec(
	current: ClipMotion | null | undefined,
	change: MotionChange,
	ctx: MotionModelContext = {},
): MotionSpec {
	const base = baseSpec(current, ctx);
	if (change.knob === "follow") {
		const { follow: _drop, ...rest } = base;
		if (change.value === FOLLOW_NONE || change.value === CUSTOM_VALUE) return rest as MotionSpec;
		if (!(FOLLOW as readonly string[]).includes(change.value)) return base;
		return { ...rest, follow: change.value as Follow };
	}
	if (typeof change.value === "boolean") {
		return { ...base, [change.knob]: change.value };
	}
	const options = MOTION_KNOBS[change.knob as MotionKnob] as readonly string[] | undefined;
	if (!options || !options.includes(change.value)) return base;
	return { ...base, [change.knob]: change.value };
}

/** Title-case a knob value for the dropdown ("fly-left" → "Fly left"). */
export function knobOptionLabel(value: string): string {
	if (value === CUSTOM_VALUE) return "Custom";
	const words = value.replace(/-/g, " ").replace(/(\d)/, " $1");
	return words.charAt(0).toUpperCase() + words.slice(1);
}
