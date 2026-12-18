/**
 * ShotStack's built-in font names, and what they are on Google Fonts.
 *
 * ShotStack draws text with fonts installed on its renderer and names them by
 * the name inside each file, so its templates say "Montserrat ExtraBold" where
 * Google Fonts has the family "Montserrat" at weight 800. Google answers that
 * name with a 400, so those titles drew in the fallback font everywhere: the
 * preview, stills and exports.
 *
 * The page loader (lib/fonts/web-fonts.ts) registers each alias as a font
 * family of its own, backed by Google's file at the real weight and slope, so
 * any canvas or CSS that names "Montserrat ExtraBold" draws Montserrat 800.
 * The font strings built here name the real family after the alias, so text
 * measured or drawn before the alias is registered still lands on the right
 * face when the real family is on the page or installed.
 *
 * The list is ShotStack's own: "Other built-in font options" in its caption
 * guide (https://shotstack.io/learn/burn-subtitles-captions-api/), and the
 * family list of its rich-text guide
 * (https://shotstack.io/docs/guide/architecting-an-application/rich-text/).
 * The families that guide names without a weight word (Roboto, Montserrat,
 * Open Sans, Work Sans, Arapey, Didact Gothic, Permanent Marker, Sue Ellen
 * Francisco) are Google families already and need no entry.
 */

export interface FontAlias {
	/** The Google Fonts family. */
	family: string;
	weight: number;
	style: "normal" | "italic";
}

/**
 * Lowercased ShotStack name → Google family, weight and slope. `null` is a
 * ShotStack font with no copy on Google Fonts (Clear Sans, MovLette, Uni
 * Neue): nothing can load it in a page, and a render names it as such.
 */
const SHOTSTACK_FONTS: ReadonlyMap<string, FontAlias | null> = new Map<string, FontAlias | null>([
	["arapey regular", { family: "Arapey", weight: 400, style: "normal" }],
	["clear sans", null],
	["clear sans regular", null],
	["didact gothic regular", { family: "Didact Gothic", weight: 400, style: "normal" }],
	["montserrat extrabold", { family: "Montserrat", weight: 800, style: "normal" }],
	["montserrat semibold", { family: "Montserrat", weight: 600, style: "normal" }],
	["movlette", null],
	["open sans bold", { family: "Open Sans", weight: 700, style: "normal" }],
	["permanent marker regular", { family: "Permanent Marker", weight: 400, style: "normal" }],
	["roboto black italic", { family: "Roboto", weight: 900, style: "italic" }],
	["uni neue", null],
	["uni neue bold", null],
	["work sans light", { family: "Work Sans", weight: 300, style: "normal" }],
]);

const GENERIC_FAMILIES = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui"]);

const cleanName = (name: string) => name.trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ");

/**
 * What a font name stands for: the Google family, weight and slope of a
 * ShotStack built-in; `null` for a ShotStack font with no web copy;
 * `undefined` for every other name.
 */
export function fontAlias(name: string): FontAlias | null | undefined {
	const key = cleanName(name).toLowerCase();
	return SHOTSTACK_FONTS.has(key) ? (SHOTSTACK_FONTS.get(key) ?? null) : undefined;
}

/**
 * The family list a canvas or CSS font should use for a name: the name
 * itself, then for an alias its real family, then sans-serif, so a face that
 * has not arrived draws in a sans serif rather than the browser's serif.
 */
export function fontFamilyStack(name: string): string {
	const clean = cleanName(name);
	if (!clean) return "sans-serif";
	if (GENERIC_FAMILIES.has(clean.toLowerCase())) return clean;
	const alias = fontAlias(clean);
	return alias ? `"${clean}", "${alias.family}", sans-serif` : `"${clean}", sans-serif`;
}

/**
 * A canvas font string. An alias brings its own weight and slope, which are
 * part of its name; every other family is drawn at the clip's.
 */
export function canvasFont(name: string, weight: number | string, style: string, sizePx: number): string {
	const alias = fontAlias(name);
	const w = alias ? alias.weight : weight;
	const s = alias?.style === "italic" ? "italic" : style || "normal";
	return `${s} ${w} ${sizePx}px ${fontFamilyStack(name)}`;
}
