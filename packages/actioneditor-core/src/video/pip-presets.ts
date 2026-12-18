/**
 * pip-presets.ts — the picture-in-picture layouts, and the units they need.
 *
 * These were a UI-local constant in the Inspector's PiP panel, expressed in
 * fractions of the canvas: "top left" was `position: { x: -0.35, y: -0.35 }`. But
 * a video or image clip's `transform.position` is measured in PIXELS from the
 * canvas centre — both renderers do `translate(centerX + position.x, ...)` — so
 * every corner preset moved the clip by about a third of one pixel. All four
 * corners, both splits and centre-small rendered in exactly the same place, scaled
 * correctly and positioned not at all.
 *
 * The layouts stay in fractions here, because that's the only way to express "top
 * left" independently of the canvas, and {@link resolvePipPreset} converts to
 * pixels against the project's dimensions. Keeping them in core also means the
 * panel and the `editor_set_props` MCP tool lay out a clip identically, rather
 * than an agent having to guess numbers that aren't written down anywhere.
 */

import { createPresetRegistry } from "../presets/preset-registry";
import type { Transform } from "../types/timeline";

/** How a preset reads on the canvas, for grouping in the UI. */
export type PipPresetKind = "corner" | "split" | "center";

export interface PipPreset {
	id: string;
	name: string;
	kind: PipPresetKind;
	/**
	 * Offset from the canvas centre as a fraction of its width and height.
	 * -0.5 is the left/top edge, 0 is centred, 0.5 is the right/bottom edge.
	 */
	position: { x: number; y: number };
	/** Size as a fraction of the canvas. 1 is full width or height. */
	scale: { x: number; y: number };
}

/**
 * Inset of a corner inset from the canvas edge, as a fraction.
 *
 * A clip scaled to 0.3 has its own edge 0.15 from its centre, so 0.35 leaves a
 * 0.05 margin — narrow enough to read as "in the corner", wide enough not to
 * touch the edge or get clipped by a rounded display.
 */
const CORNER_INSET = 0.35;

/** A quarter-canvas corner inset, the usual size for a talking head over a screen recording. */
const CORNER_SCALE = 0.3;

export const PIP_PRESETS: readonly PipPreset[] = [
	{
		id: "top-left",
		name: "Top Left",
		kind: "corner",
		position: { x: -CORNER_INSET, y: -CORNER_INSET },
		scale: { x: CORNER_SCALE, y: CORNER_SCALE },
	},
	{
		id: "top-right",
		name: "Top Right",
		kind: "corner",
		position: { x: CORNER_INSET, y: -CORNER_INSET },
		scale: { x: CORNER_SCALE, y: CORNER_SCALE },
	},
	{
		id: "bottom-left",
		name: "Bottom Left",
		kind: "corner",
		position: { x: -CORNER_INSET, y: CORNER_INSET },
		scale: { x: CORNER_SCALE, y: CORNER_SCALE },
	},
	{
		id: "bottom-right",
		name: "Bottom Right",
		kind: "corner",
		position: { x: CORNER_INSET, y: CORNER_INSET },
		scale: { x: CORNER_SCALE, y: CORNER_SCALE },
	},
	// Splits sit at a quarter of the canvas from centre, which is the centre of
	// each half.
	{
		id: "split-left",
		name: "Split Left",
		kind: "split",
		position: { x: -0.25, y: 0 },
		scale: { x: 0.5, y: 1 },
	},
	{
		id: "split-right",
		name: "Split Right",
		kind: "split",
		position: { x: 0.25, y: 0 },
		scale: { x: 0.5, y: 1 },
	},
	{
		id: "split-top",
		name: "Split Top",
		kind: "split",
		position: { x: 0, y: -0.25 },
		scale: { x: 1, y: 0.5 },
	},
	{
		id: "split-bottom",
		name: "Split Bottom",
		kind: "split",
		position: { x: 0, y: 0.25 },
		scale: { x: 1, y: 0.5 },
	},
	{
		id: "center-small",
		name: "Center Small",
		kind: "center",
		position: { x: 0, y: 0 },
		scale: { x: 0.5, y: 0.5 },
	},
	{
		id: "center-medium",
		name: "Center Medium",
		kind: "center",
		position: { x: 0, y: 0 },
		scale: { x: 0.7, y: 0.7 },
	},
	{
		id: "fullscreen",
		name: "Full Screen",
		kind: "center",
		position: { x: 0, y: 0 },
		scale: { x: 1, y: 1 },
	},
];

/** Every built-in preset id: the fixed list a tool schema can enumerate. */
export const PIP_PRESET_IDS: readonly string[] = PIP_PRESETS.map((p) => p.id);

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/**
 * Built-in layouts plus the ones a preset pack registered. `PIP_PRESETS` stays
 * the built-in list (and `PIP_PRESET_IDS` the ids a tool schema enumerates);
 * the panel, `getPipPreset` and the AI editing tools read the registry.
 */
export const pipPresetRegistry = createPresetRegistry<PipPreset>({
	family: "PiP layout",
	builtins: PIP_PRESETS,
	validate(preset) {
		if (preset.kind !== "corner" && preset.kind !== "split" && preset.kind !== "center") return "its kind is unknown.";
		if (!finite(preset.position?.x) || !finite(preset.position?.y)) return "its position is not a pair of numbers.";
		if (!finite(preset.scale?.x) || !finite(preset.scale?.y)) return "its scale is not a pair of numbers.";
		if (preset.scale.x <= 0 || preset.scale.y <= 0) return "its scale must be above zero.";
		return null;
	},
});

export function getPipPreset(id: string): PipPreset | undefined {
	return pipPresetRegistry.get(id);
}

/**
 * A preset as a clip transform, in the units the renderers read.
 *
 * `canvas` is the project's pixel dimensions, since position is an offset in
 * canvas pixels from the centre. Rotation, anchor and opacity are left alone: a
 * layout choice shouldn't silently undo a fade or a rotation the user set.
 */
export function resolvePipPreset(
	preset: PipPreset,
	canvas: { width: number; height: number },
): Pick<Transform, "position" | "scale"> {
	return {
		position: {
			x: preset.position.x * canvas.width,
			y: preset.position.y * canvas.height,
		},
		scale: { x: preset.scale.x, y: preset.scale.y },
	};
}

/**
 * The preset a transform currently matches, or null.
 *
 * Tolerance is a fraction of the canvas rather than an absolute pixel count, so
 * the same nudge reads as "still in the corner" on a 1080p and a 4K project.
 */
export function matchPipPreset(
	transform: Pick<Transform, "position" | "scale">,
	canvas: { width: number; height: number },
	tolerance = 0.05,
): PipPreset | null {
	for (const preset of pipPresetRegistry.list()) {
		const resolved = resolvePipPreset(preset, canvas);
		if (
			Math.abs(transform.position.x - resolved.position.x) <= tolerance * canvas.width &&
			Math.abs(transform.position.y - resolved.position.y) <= tolerance * canvas.height &&
			Math.abs(transform.scale.x - resolved.scale.x) <= tolerance &&
			Math.abs(transform.scale.y - resolved.scale.y) <= tolerance
		) {
			return preset;
		}
	}
	return null;
}
