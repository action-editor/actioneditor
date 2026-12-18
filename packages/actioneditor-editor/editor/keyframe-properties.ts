/**
 * The properties a clip's keyframes animate, as the Inspector's Keyframes
 * section and the timeline's keyframe rows both show them.
 *
 * One list, so the two places offer the same properties, ranges and units. A
 * keyframe holds what the renderer reads (opacity 0 to 1, scale 1 for full
 * size); the user reads and types what the Transform section shows (opacity
 * and scale in percent). `min`, `max` and `step` are in the stored units, and
 * `toDisplayValue` / `fromDisplayValue` convert.
 *
 * Pure, so `test/timeline-keyframe-rows.test.ts` runs it without React.
 */

export interface AnimatableProperty {
	id: string;
	label: string;
	category: string;
	defaultValue: unknown;
	min?: number;
	max?: number;
	step?: number;
	/** What the stored value is multiplied by on screen: 100 shows 0.5 as 50. */
	displayScale?: number;
	/** Shown after the value, as the Transform and Effects sections show it. */
	unit?: string;
}

export const ANIMATABLE_PROPERTIES: AnimatableProperty[] = [
	{
		id: "position.x",
		label: "Position X",
		category: "Transform",
		defaultValue: 0,
		min: -2000,
		max: 2000,
		unit: "px",
	},
	{
		id: "position.y",
		label: "Position Y",
		category: "Transform",
		defaultValue: 0,
		min: -2000,
		max: 2000,
		unit: "px",
	},
	{
		id: "scale.x",
		label: "Scale X",
		category: "Transform",
		defaultValue: 1,
		min: 0,
		max: 10,
		step: 0.01,
		displayScale: 100,
		unit: "%",
	},
	{
		id: "scale.y",
		label: "Scale Y",
		category: "Transform",
		defaultValue: 1,
		min: 0,
		max: 10,
		step: 0.01,
		displayScale: 100,
		unit: "%",
	},
	{
		id: "rotation",
		label: "Rotation",
		category: "Transform",
		defaultValue: 0,
		min: -360,
		max: 360,
		unit: "°",
	},
	{
		id: "opacity",
		label: "Opacity",
		category: "Transform",
		defaultValue: 1,
		min: 0,
		max: 1,
		step: 0.01,
		displayScale: 100,
		unit: "%",
	},
	// Effect parameters
	{
		id: "effect.brightness",
		label: "Brightness",
		category: "Effects",
		defaultValue: 0,
		min: -100,
		max: 100,
	},
	{
		id: "effect.contrast",
		label: "Contrast",
		category: "Effects",
		defaultValue: 1,
		min: 0,
		max: 2,
		step: 0.01,
		displayScale: 100,
		unit: "%",
	},
	{
		id: "effect.saturation",
		label: "Saturation",
		category: "Effects",
		defaultValue: 1,
		min: 0,
		max: 2,
		step: 0.01,
		displayScale: 100,
		unit: "%",
	},
	{
		id: "effect.blur",
		label: "Blur",
		category: "Effects",
		defaultValue: 0,
		min: 0,
		max: 100,
		unit: "px",
	},
	{
		id: "volume",
		label: "Volume",
		category: "Audio",
		defaultValue: 1,
		min: 0,
		max: 2,
		step: 0.01,
		displayScale: 100,
		unit: "%",
	},
	{
		id: "pan",
		label: "Pan",
		category: "Audio",
		defaultValue: 0,
		min: -1,
		max: 1,
		step: 0.01,
	},
];

export function animatableProperty(
	id: string,
): AnimatableProperty | undefined {
	return ANIMATABLE_PROPERTIES.find((p) => p.id === id);
}

/** How close a keyframe has to be to a time to count as "at" it, in seconds. */
export const KEYFRAME_TIME_EPSILON = 0.01;

function scaleOf(property: AnimatableProperty | undefined): number {
	return property?.displayScale ?? 1;
}

/** A number as the fields show it: at most two decimals, no trailing zeros. */
export function formatNumber(value: number): string {
	const rounded = Number(value.toFixed(2));
	return String(Object.is(rounded, -0) ? 0 : rounded);
}

/** The stored value in the units the user sees. */
export function toDisplayValue(
	property: AnimatableProperty | undefined,
	stored: number,
): number {
	return stored * scaleOf(property);
}

/** A value the user typed, back in stored units and inside the property's range. */
export function fromDisplayValue(
	property: AnimatableProperty | undefined,
	shown: number,
): number {
	return clampStoredValue(property, shown / scaleOf(property));
}

export function clampStoredValue(
	property: AnimatableProperty | undefined,
	stored: number,
): number {
	let value = stored;
	if (property?.min !== undefined) value = Math.max(property.min, value);
	if (property?.max !== undefined) value = Math.min(property.max, value);
	return value;
}

/** One arrow-key press, in the units the user sees: opacity moves 1%. */
export function displayStep(property: AnimatableProperty | undefined): number {
	return (property?.step ?? 1) * scaleOf(property);
}

export function formatDisplayValue(
	property: AnimatableProperty | undefined,
	stored: number,
): string {
	return formatNumber(toDisplayValue(property, stored));
}

export function formatDisplayValueWithUnit(
	property: AnimatableProperty | undefined,
	stored: number,
): string {
	return `${formatDisplayValue(property, stored)}${property?.unit ?? ""}`;
}

/** What the user typed, read as a number; a unit after it is allowed. */
export function parseDisplayValue(text: string): number | null {
	const cleaned = text
		.trim()
		.replace(/,/g, ".")
		.replace(/(%|°|px)$/i, "")
		.trim();
	if (cleaned === "" || cleaned === "-" || cleaned === ".") return null;
	const value = Number(cleaned);
	return Number.isFinite(value) ? value : null;
}

/**
 * A shown value moved by `steps` arrow presses (or scrub steps), kept inside
 * the property's range. Shift moves ten times as far, Alt a tenth.
 */
export function nudgeDisplayValue(
	property: AnimatableProperty | undefined,
	shown: number,
	steps: number,
	modifiers: { shift?: boolean; alt?: boolean } = {},
): number {
	const factor = modifiers.shift ? 10 : modifiers.alt ? 0.1 : 1;
	const moved = shown + steps * displayStep(property) * factor;
	const stored = clampStoredValue(property, moved / scaleOf(property));
	return Number(toDisplayValue(property, stored).toFixed(6));
}

/**
 * The value a clip holds for a property when it has no keyframes for it: what
 * the renderer draws then (`clip.transform`, `clip.volume`). Undefined for a
 * property the clip does not carry a plain number for.
 */
export function clipBaseValue(
	clip: {
		readonly transform?: {
			readonly position?: { readonly x: number; readonly y: number };
			readonly scale?: { readonly x: number; readonly y: number };
			readonly rotation?: number;
			readonly opacity?: number;
			readonly borderRadius?: number;
		};
		readonly volume?: number;
	},
	property: string,
): number | undefined {
	const t = clip.transform;
	switch (property) {
		case "position.x":
			return t?.position?.x;
		case "position.y":
			return t?.position?.y;
		case "scale.x":
			return t?.scale?.x;
		case "scale.y":
			return t?.scale?.y;
		case "rotation":
			return t?.rotation;
		case "opacity":
			return t?.opacity;
		case "borderRadius":
			return t?.borderRadius ?? 0;
		case "volume":
			return clip.volume;
		default:
			return undefined;
	}
}

const LEGACY_EASING_LABELS: Record<string, string> = {
	linear: "Linear",
	"ease-in": "In",
	"ease-out": "Out",
	"ease-in-out": "In Out",
	bezier: "Bezier",
};

/** "easeInOutCubic" as "In Out Cubic"; the older hyphenated names too. */
export function formatEasingLabel(easing: string): string {
	const legacy = LEGACY_EASING_LABELS[easing];
	if (legacy) return legacy;
	return (
		easing
			.replace(/([A-Z])/g, " $1")
			.replace(/^ease/, "")
			.trim() || easing
	);
}
