/**
 * Colours the editor saves into a project as a starting value: a new marker,
 * the marker swatches, a new shape's fill and outline. A project file holds a
 * plain colour, never a CSS variable, so these are copies of the theme's
 * steps (app/theme/colors.css, light). test/standalone-theme.test.ts fails
 * when one stops matching the theme.
 */
export const MARKER_SWATCHES = [
	{ name: "blue", color: "#0090ff" },
	{ name: "green", color: "#30a46c" },
	{ name: "amber", color: "#ffc53d" },
	{ name: "red", color: "#e5484d" },
	{ name: "violet", color: "#6e56cf" },
	{ name: "pink", color: "#d6409f" },
	{ name: "indigo", color: "#3e63dd" },
	{ name: "teal", color: "#12a594" },
] as const;

/** A new marker's colour (blue-9). */
export const DEFAULT_MARKER_COLOR: string = MARKER_SWATCHES[0].color;

/** A scene in the navigator (indigo-9) and a marker that starts one (green-9). */
export const SCENE_COLOR = "#3e63dd";
export const SCENE_MARKER_COLOR = "#30a46c";

/** A new shape's fill (blue-9) and outline (blue-11). */
export const DEFAULT_SHAPE_FILL = "#0090ff";
export const DEFAULT_SHAPE_STROKE = "#0d74ce";
