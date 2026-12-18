/**
 * The one table of caption looks, and the one default.
 *
 * The looks used to live in four places that had drifted into three different
 * lists. Every row here is plain data, and each consumer reads its list out of
 * this table through an adapter at the bottom of the file:
 *
 * - the rich looks of the caption inspector and the clip pipeline (`look`);
 * - SubtitleEngine's named basic styles (`engine`), which is what the store's
 *   `applySubtitleStylePreset` and the MCP `stylePreset` tool apply.
 *
 * A third list, the project store's own SUBTITLE_PRESETS, shared five names
 * with the engine's and disagreed with it on every one; nothing read it, and
 * it is gone.
 *
 * The default a new caption gets is `DEFAULT_CAPTION_LOOK`, in its two shapes
 * (`DEFAULT_CAPTION_STYLE`, `DEFAULT_SUBTITLE_STYLE`). There used to be three
 * (Arial 24 in SubtitleEngine, Inter 24 with no plate in the store, Open Sans
 * 32 in the pipeline's builder).
 *
 * Pure data and pure functions: safe in the browser, on the server and on a
 * render box. Imports types only.
 *
 * Part of the caption-looks seam: the header of caption-style-registry.ts
 * says how a look is added and what else changes with this table.
 */

import type { CaptionStyle, SubtitleStyle } from "../types/timeline";

/** The colours of the small "Hello World" swatch a look is picked by. */
export interface CaptionStylePreview {
	readonly bg: string;
	readonly text: string;
	readonly accent: string;
}

/**
 * A caption look. DATA ONLY: no functions, nothing that is not JSON. That is
 * the point of it: a pack of looks can be contributed without running any
 * plugin code, and a cloud render draws it from the saved `captionStyle`.
 */
export interface CaptionStyleDescriptor {
	/** Built-ins have a bare id; anything else is `owner/name`. */
	readonly id: string;
	readonly label: string;
	readonly style: CaptionStyle;
	/** Swatch colours. Left out, they are read off `style` (captionStylePreview). */
	readonly preview?: CaptionStylePreview;
}

/**
 * Which list a built-in row belongs to. They are NOT the same looks under
 * different names:
 *
 * - `look`: the rich looks of the caption inspector and the clip pipeline.
 * - `engine`: SubtitleEngine's SUBTITLE_STYLE_PRESETS, basic styles in system
 *   fonts, applied to every caption at once by name.
 */
export type BuiltinCaptionStyleFamily = "look" | "engine";

export interface BuiltinCaptionStyleRow extends CaptionStyleDescriptor {
	readonly family: BuiltinCaptionStyleFamily;
	/** The name this row has in its list (`topCenter`, `bold-impact`, ...). */
	readonly key: string;
	/**
	 * Set on a row that is another row under a second name: the id of the row
	 * it stands for. Its `style` is that row's own object, not a copy.
	 */
	readonly aliasOf?: string;
}

/** A basic (SubtitleStyle-shaped) preset, written as the CaptionStyle it is. */
function basic(
	family: "engine",
	key: string,
	label: string,
	fontFamily: string,
	size: number,
	color: string,
	/** Black at this opacity; 0 is no background at all. */
	backgroundOpacity: number,
	vertical: "top" | "center" | "bottom" = "bottom",
): BuiltinCaptionStyleRow {
	return {
		id: `${family}-${key.toLowerCase()}`,
		label,
		family,
		key,
		style: {
			font: { family: fontFamily, size, color },
			background: { color: "#000000", opacity: backgroundOpacity },
			align: { vertical },
		},
	};
}

function look(id: string, label: string, style: CaptionStyle): BuiltinCaptionStyleRow {
	return { id, label, family: "look", key: id, style };
}

/** A second name for a row: same family, same style object. */
function alias(key: string, label: string, of: BuiltinCaptionStyleRow): BuiltinCaptionStyleRow {
	return { id: `${of.family}-${key.toLowerCase()}`, label, family: of.family, key, style: of.style, aliasOf: of.id };
}

/**
 * SubtitleEngine's "classic". Its "default" was a second copy of the same five
 * values; it is now this row under the other name, so the two cannot come
 * apart. Both names still work.
 */
const ENGINE_CLASSIC = basic("engine", "classic", "Classic", "Arial", 24, "#ffffff", 0.75);

/**
 * Every built-in caption look, in the order each list shows it.
 *
 * `animation.style` is ShotStack's rich-caption name (the style is sent to
 * ShotStack as it is). The animation the editor and the export draw for it is
 * `captionAnimationIdFor(style)` in caption-animation-renderer.ts: the same
 * name for all but "highlight", which is the "word-highlight" animation.
 * test/caption-style-registry.test.ts checks that every look names one.
 */
export const BUILTIN_CAPTION_STYLES: readonly BuiltinCaptionStyleRow[] = [
	// ── look: the inspector's and the pipeline's rich looks ──
	look("default", "Default", {
		font: { family: "Open Sans", size: 32, color: "#ffffff", weight: 700 },
		active: { font: { color: "#efbf04" } },
		animation: { style: "karaoke" },
		display: { wordsPerLine: 4, lines: 2 },
		background: { color: "#000000", opacity: 0.6, padding: 8, borderRadius: 6 },
		align: { vertical: "bottom" },
	}),
	look("bold-impact", "Bold Impact", {
		font: { family: "Anton", size: 48, color: "#ffffff", weight: 400 },
		active: { font: { color: "#ffff00", background: "rgba(255,0,0,0.9)", backgroundOpacity: 1 } },
		animation: { style: "karaoke" },
		display: { wordsPerLine: 3, lines: 1 },
		background: { color: "#ff0000", opacity: 0.8, padding: 12, borderRadius: 4 },
		stroke: { color: "#000000", width: 2, opacity: 1 },
		align: { vertical: "bottom" },
	}),
	look("neon-glow", "Neon Glow", {
		font: { family: "Bebas Neue", size: 42, color: "#00ff88", weight: 400 },
		active: { font: { color: "#ff00ff" } },
		animation: { style: "highlight" },
		display: { wordsPerLine: 4, lines: 2 },
		background: { color: "#000000", opacity: 0.3, padding: 10, borderRadius: 8 },
		shadow: { color: "#00ff88", blur: 12, x: 0, y: 0 },
		align: { vertical: "bottom" },
	}),
	look("soft-pastel", "Soft Pastel", {
		font: { family: "DM Sans", size: 28, color: "#5c4033", weight: 600 },
		active: { font: { color: "#e91e63" } },
		animation: { style: "karaoke" },
		display: { wordsPerLine: 5, lines: 2 },
		background: { color: "#ffe4e1", opacity: 0.85, padding: 14, borderRadius: 16 },
		border: { color: "#e91e63", width: 1, radius: 16, opacity: 0.4 },
		align: { vertical: "bottom" },
	}),
	look("cinema-black", "Cinema", {
		font: { family: "DM Serif Display", size: 36, color: "#f5f5f5", weight: 400 },
		active: { font: { color: "#ffc107" } },
		animation: { style: "fade" },
		display: { wordsPerLine: 6, lines: 2 },
		background: { color: "#000000", opacity: 0.9, padding: 16, borderRadius: 2 },
		align: { vertical: "bottom" },
	}),
	look("minimal-outline", "Outline", {
		font: { family: "Montserrat", size: 38, color: "#ffffff", weight: 800 },
		active: { font: { color: "#00bcd4" } },
		animation: { style: "karaoke" },
		display: { wordsPerLine: 4, lines: 1 },
		background: { color: "#000000", opacity: 0 },
		stroke: { color: "#000000", width: 3, opacity: 1 },
		shadow: { color: "#000000", blur: 8, x: 2, y: 2 },
		align: { vertical: "bottom" },
	}),

	// ── engine: SubtitleEngine.applyStylePreset (system fonts) ──
	alias("default", "Default", ENGINE_CLASSIC),
	ENGINE_CLASSIC,
	basic("engine", "modern", "Modern", "Helvetica Neue", 28, "#ffffff", 0.5),
	basic("engine", "cinematic", "Cinematic", "Georgia", 26, "#f0f0f0", 0),
	basic("engine", "bold", "Bold", "Impact", 32, "#ffff00", 0.8),
	basic("engine", "minimal", "Minimal", "Roboto", 22, "#ffffff", 0),
	basic("engine", "topCenter", "Top Center", "Arial", 24, "#ffffff", 0.75, "top"),
	basic("engine", "centered", "Centered", "Arial", 24, "#ffffff", 0.75, "center"),

];

/** The built-in rows of one list, in that list's order. */
export function builtinCaptionStyles(family: BuiltinCaptionStyleFamily): BuiltinCaptionStyleRow[] {
	return BUILTIN_CAPTION_STYLES.filter((row) => row.family === family);
}

/**
 * THE default: the look a new caption gets when nothing says otherwise. It is
 * the "Default" look of the inspector and of the pipeline's caption settings
 * (Open Sans 32 bold, white on a 60% black plate, karaoke with a gold active
 * word, two lines of four words, at the bottom).
 *
 * Every creation path reads it from here, in one of the two shapes below.
 * A caption that is already saved carries its own style and is not touched by
 * this; and a caption saved with no style at all is drawn with the renderers'
 * own fallbacks (Inter 24), which are not this default and have not changed.
 */
export const DEFAULT_CAPTION_LOOK: CaptionStyleDescriptor = BUILTIN_CAPTION_STYLES[0];

/** The default as the rich style a caption saves in `captionStyle`. */
export const DEFAULT_CAPTION_STYLE: CaptionStyle = DEFAULT_CAPTION_LOOK.style;

/**
 * The default rich style with another animation: `animation.style` is the
 * ShotStack name (captionAnimationStyleName in caption-animation-renderer.ts
 * gives it for an animation id).
 */
export function defaultCaptionStyle(animationStyleName?: string): CaptionStyle {
	if (!animationStyleName) return DEFAULT_CAPTION_STYLE;
	return { ...DEFAULT_CAPTION_STYLE, animation: { ...DEFAULT_CAPTION_STYLE.animation, style: animationStyleName } };
}

// ─── Adapters ────────────────────────────────────────────────────────────────

function hexChannels(hex: string): [number, number, number] | null {
	const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
	if (!m) return null;
	const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
	return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/**
 * A look's background as one CSS colour: "transparent" at opacity 0 (or with
 * no background), else `rgba(r<sep>g<sep>b<sep>a)`. A colour that is not a hex
 * is passed through as it is.
 */
function backgroundCss(style: CaptionStyle, sep: string): string {
	const bg = style.background;
	const opacity = bg?.opacity ?? (bg?.color ? 1 : 0);
	if (!bg?.color || opacity <= 0) return "transparent";
	const rgb = hexChannels(bg.color);
	return rgb ? `rgba(${rgb.join(sep)}${sep}${opacity})` : bg.color;
}

/**
 * ADAPTER for the SubtitleStyle consumers (SubtitleEngine, the project store):
 * the five basic fields a SubtitleStyle requires, read off a look. Missing
 * parts fall back to the default look's (Open Sans 32 white, bottom).
 *
 * The background is spelled "rgba(0, 0, 0, 0.75)" with spaces, the way both
 * old SubtitleStyle lists spelled it.
 */
export function captionStyleToSubtitleStyle(style: CaptionStyle): SubtitleStyle {
	const vertical = style.align?.vertical;
	return {
		fontFamily: style.font?.family ?? DEFAULT_CAPTION_STYLE.font?.family ?? "Open Sans",
		fontSize: style.font?.size ?? DEFAULT_CAPTION_STYLE.font?.size ?? 32,
		color: style.font?.color ?? DEFAULT_CAPTION_STYLE.font?.color ?? "#ffffff",
		backgroundColor: backgroundCss(style, ", "),
		position: vertical === "top" ? "top" : vertical === "center" || vertical === "middle" ? "center" : "bottom",
	};
}

/**
 * ADAPTER for the swatch (inspector, pipeline settings): background, text and
 * active-word colour. The background is spelled "rgba(0,0,0,0.6)" WITHOUT
 * spaces, the way the two old rich lists spelled their `preview.bg`.
 */
export function captionStylePreview(look: CaptionStyleDescriptor): CaptionStylePreview {
	if (look.preview) return look.preview;
	return {
		bg: backgroundCss(look.style, ","),
		text: look.style.font?.color ?? "#ffffff",
		accent: look.style.active?.font?.color ?? look.style.font?.color ?? "#ffffff",
	};
}

/**
 * ADAPTER for SubtitleEngine: its `Record<name, SubtitleStyle>`, eight
 * entries, keyed by name. An alias gets the very object of the row it stands
 * for (`presets.default === presets.classic`).
 */
export function engineSubtitleStylePresets(): Record<string, SubtitleStyle> {
	const out: Record<string, SubtitleStyle> = {};
	const byId = new Map<string, SubtitleStyle>();
	const rows = builtinCaptionStyles("engine");
	for (const row of rows) if (!row.aliasOf) byId.set(row.id, captionStyleToSubtitleStyle(row.style));
	for (const row of rows) {
		const style = byId.get(row.aliasOf ?? row.id);
		if (style) out[row.key] = style;
	}
	return out;
}

/**
 * The default as the basic style a caption saves in `style`: Open Sans 32,
 * white, "rgba(0, 0, 0, 0.6)", bottom. What SubtitleEngine gives an imported
 * SRT cue or a cue created with no style, and what the pipeline's builder
 * fills a cue's basic fields from.
 */
export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = captionStyleToSubtitleStyle(DEFAULT_CAPTION_STYLE);
