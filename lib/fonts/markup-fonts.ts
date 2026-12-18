/**
 * Fonts for SVG and HTML graphics, which are drawn as images.
 *
 * An SVG image is a document of its own: it sees the fonts installed on the
 * computer and nothing the page loaded. A graphic whose text names
 * "Montserrat" drew it in a fallback in the preview, in stills and in every
 * export, and an HTML clip baked the fallback into the PNG it becomes when the
 * template opens. This module puts the families a graphic's markup names into
 * the markup as @font-face rules with data: URLs: Google's files for a Google
 * family (only the script slices the graphic's text uses, at the weights it
 * uses), the family a ShotStack name stands for, and a template's own file.
 * Files come through the loader's cache (web-fonts.ts fetchFontFile), and
 * each file's data: URL is made once.
 *
 * Fonts are got ready ahead (prepareMarkupFonts: before a render, before an
 * HTML clip is baked, and in the background for the preview) and inlined per
 * frame (embedMarkupFonts), which never waits.
 *
 * A graphic carries at most MARKUP_FONT_BYTES_CAP of font files. A Latin face
 * from Google is 10-31 KB (Montserrat 800: five slices, 72 KB in all, the
 * largest 31 KB; Roboto Black Italic: nine slices, 90 KB, the largest 18 KB).
 * Noto Sans JP regular is 124 slices, 2.9 MB in all, 24 KB on average and
 * 49 KB at most, and a Japanese title needs only the slices its characters
 * are in. A whole CJK file a template ships is 4-20 MB, and is not inlined.
 */

import { setSvgFontEmbedder } from "@actioneditor/core/graphics/svg-font-embed";
import { fontAlias } from "@actioneditor/core/text/font-aliases";
import {
	ensureWebFont,
	FONTS_READY_EVENT,
	fetchFontFile,
	fetchWebFontFaces,
	installedFont,
	isWebFont,
	noteFontProblem,
	templateFontFiles,
	type WebFontFace,
} from "@/lib/fonts/web-fonts";

/**
 * The most font data one graphic carries, as raw file bytes (base64 makes it
 * a third larger). Measured in headless Chromium on this Mac, making and
 * drawing an SVG image with Noto Sans JP slices inside (median of 12): no
 * fonts 0.8 ms, 80 KB 2.2 ms, 160 KB 3.3 ms, 380 KB 7.2 ms, 790 KB 13.6 ms,
 * 1.5 MB 26.6 ms, 2.5 MB 42.9 ms: about 17 ms per MB. The engine makes a
 * graphic's image once per markup (graphics-engine.ts svgImage), so that is
 * paid once per graphic per render. A Japanese title of 28 different
 * characters needs 6 Noto Sans JP slices (87 KB), a paragraph of 57 needs 13
 * (158 KB), and a Latin graphic one to four files (10-120 KB), so 1 MB stops
 * only a whole CJK file or a graphic with hundreds of different characters.
 */
export const MARKUP_FONT_BYTES_CAP = 1024 * 1024;

const GENERIC = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "emoji", "math"]);

const decodeEntities = (s: string) =>
	s
		.replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&nbsp;/g, "\u00a0")
		.replace(/&amp;/g, "&");

/** The family a font-family list draws with: its first name, unless that is a generic one. */
function firstFamily(list: string): string | null {
	const first = decodeEntities(list).split(",")[0] ?? "";
	const name = first.trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ").trim();
	if (!name || GENERIC.has(name.toLowerCase()) || /^(inherit|initial|unset|revert|var\()/i.test(name)) return null;
	return name;
}

const WEIGHT_WORDS: Record<string, number> = { normal: 400, bold: 700, bolder: 700, lighter: 300 };

function weightOf(value: string): number | null {
	const word = value.trim().toLowerCase();
	if (word in WEIGHT_WORDS) return WEIGHT_WORDS[word];
	const n = Number(word);
	return Number.isFinite(n) && n >= 1 && n <= 1000 ? Math.min(900, Math.max(100, Math.round(n / 100) * 100)) : null;
}

/** What a graphic's markup draws text with. */
export interface MarkupFontUse {
	families: string[];
	weights: number[];
	italic: boolean;
	text: string;
}

/** The CSS in a markup: its <style> blocks and style attributes. */
function markupCss(markup: string): string[] {
	const css: string[] = [];
	for (const m of markup.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
		css.push(m[1].replace(/<!\[CDATA\[|\]\]>/g, ""));
	}
	for (const m of markup.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) css.push(decodeEntities(m[1] ?? m[2] ?? ""));
	return css;
}

/** The text a markup shows: everything outside its tags, styles and scripts. */
export function markupText(markup: string): string {
	return decodeEntities(
		markup
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
			.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
			.replace(/<[^>]*>/g, ""),
	);
}

/**
 * The families a graphic's markup names (font-family attributes and
 * properties, and the font shorthand), the weights and slope it draws them
 * at, and its text. Each list counts by its first family: the one that draws.
 */
export function markupFontUse(markup: string): MarkupFontUse {
	const source = markup.replace(/<!--[\s\S]*?-->/g, "");
	const families = new Map<string, string>();
	const weights = new Set<number>([400]);
	let italic = false;
	const family = (list: string | undefined) => {
		const name = list ? firstFamily(list) : null;
		if (name && !families.has(name.toLowerCase())) families.set(name.toLowerCase(), name);
	};
	const weight = (value: string | undefined) => {
		const w = value ? weightOf(value) : null;
		if (w) weights.add(w);
	};
	const slope = (value: string | undefined) => {
		if (value && /italic|oblique/i.test(value)) italic = true;
	};
	for (const m of source.matchAll(/\sfont-(family|weight|style)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
		const value = m[2] ?? m[3];
		const prop = m[1].toLowerCase();
		if (prop === "family") family(value);
		else if (prop === "weight") weight(value);
		else slope(value);
	}
	for (const css of markupCss(source)) {
		for (const m of css.matchAll(/(?:^|[;{\s])font(-family|-weight|-style)?\s*:\s*([^;}]+)/gi)) {
			const prop = (m[1] ?? "").toLowerCase();
			const value = m[2].trim();
			if (prop === "-family") family(value);
			else if (prop === "-weight") weight(value);
			else if (prop === "-style") slope(value);
			else {
				// font: [style] [weight] size[/line-height] family-list
				const shorthand =
					/^(.*?)(?:\d*\.?\d+(?:px|pt|pc|em|rem|ex|ch|%|vw|vh|vmin|vmax|cm|mm|in)|(?:xx?-)?(?:small|large)|medium|smaller|larger)(?:\s*\/\s*\S+)?\s+(.+)$/i.exec(
						value,
					);
				if (!shorthand) continue;
				family(shorthand[2]);
				for (const token of shorthand[1].split(/\s+/)) {
					weight(token);
					slope(token);
				}
			}
		}
	}
	// HTML that is bold or italic without saying so in CSS.
	if (/<(b|strong|h[1-6]|th)\b/i.test(source)) weights.add(700);
	if (/<(i|em|cite|var)\b/i.test(source)) italic = true;
	return {
		families: [...families.values()],
		weights: [...weights].sort((a, b) => a - b),
		italic,
		text: markupText(source),
	};
}

/** The code point ranges of a unicode-range descriptor. */
export function parseUnicodeRange(value: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	for (const part of value.split(",")) {
		const m = /^\s*U\+([0-9A-F?]{1,6})(?:-([0-9A-F]{1,6}))?\s*$/i.exec(part);
		if (!m) continue;
		if (m[1].includes("?")) {
			ranges.push([Number.parseInt(m[1].replace(/\?/g, "0"), 16), Number.parseInt(m[1].replace(/\?/g, "F"), 16)]);
		} else {
			const start = Number.parseInt(m[1], 16);
			ranges.push([start, m[2] ? Number.parseInt(m[2], 16) : start]);
		}
	}
	return ranges;
}

/** Whether a face holds any of these characters; a face with no range holds them all. */
export function faceCovers(unicodeRange: string | undefined, codes: readonly number[]): boolean {
	if (!unicodeRange) return true;
	const ranges = parseUnicodeRange(unicodeRange);
	if (ranges.length === 0) return true;
	return codes.some((code) => ranges.some(([from, to]) => code >= from && code <= to));
}

/** One @font-face rule to inline. */
interface InlineFace {
	family: string;
	src: string;
	weight: string;
	style: string;
	unicodeRange?: string;
}

/** Google's faces at several weights of one file, slice and slope, as one rule with a weight range. */
function mergeWeights(faces: InlineFace[]): InlineFace[] {
	const groups = new Map<string, { face: InlineFace; weights: number[] }>();
	for (const face of faces) {
		const key = `${face.src}|${face.style}|${face.unicodeRange ?? ""}`;
		const group = groups.get(key);
		const w = face.weight.split(/\s+/).map(Number).filter(Number.isFinite);
		if (group) group.weights.push(...w);
		else groups.set(key, { face, weights: w });
	}
	return [...groups.values()].map(({ face, weights }) => {
		if (weights.length === 0) return face;
		const lo = Math.min(...weights);
		const hi = Math.max(...weights);
		return { ...face, weight: lo === hi ? String(lo) : `${lo} ${hi}` };
	});
}

/**
 * The faces to inline for one family the markup names; `null` when it cannot
 * be inlined (and is not installed), `[]` when it needs nothing.
 */
async function facesFor(family: string, use: MarkupFontUse, codes: number[], timeoutMs: number): Promise<InlineFace[] | null> {
	const own = templateFontFiles(family);
	if (own.length > 0) {
		const files = await Promise.all(own.map((src) => fetchFontFile(src, timeoutMs)));
		const faces = own.flatMap((src, i): InlineFace[] => {
			const info = files[i]?.info;
			return files[i]
				? [{ family, src, weight: info?.weight ? String(info.weight) : "400", style: info?.italic ? "italic" : "normal" }]
				: [];
		});
		return faces.length > 0 ? faces : null;
	}
	const alias = fontAlias(family);
	if (alias === null) {
		noteFontProblem(family, "shotstack");
		return null;
	}
	if (!alias && !isWebFont(family)) return [];
	const google = alias ? alias.family : family;
	const sheets: Array<{ faces: WebFontFace[] | null; italic: boolean }> = [];
	if (alias) {
		const italic = alias.style === "italic";
		sheets.push({ faces: await fetchWebFontFaces(google, [alias.weight], italic, timeoutMs), italic });
	} else {
		sheets.push({ faces: await fetchWebFontFaces(google, use.weights, false, timeoutMs), italic: false });
		if (use.italic) sheets.push({ faces: await fetchWebFontFaces(google, use.weights, true, timeoutMs), italic: true });
	}
	if (!sheets[0].faces) {
		// Not on Google: a font installed here is seen by the image as well. Ask
		// the page loader otherwise, which says whether the name is unknown.
		if (installedFont(family)) return [];
		await ensureWebFont(family, { timeoutMs });
		return null;
	}
	const faces: InlineFace[] = [];
	for (const sheet of sheets) {
		for (const face of sheet.faces ?? []) {
			if (!faceCovers(face.unicodeRange, codes)) continue;
			const base = { family, src: face.src, ...(face.unicodeRange ? { unicodeRange: face.unicodeRange } : {}) };
			if (alias) {
				// The weight is part of the name: every weight draws this file, upright,
				// and slanted too when the markup asks for it.
				faces.push({ ...base, weight: "1 1000", style: "normal" });
				if (sheet.italic && use.italic) faces.push({ ...base, weight: "1 1000", style: "italic" });
			} else {
				faces.push({ ...base, weight: face.weight, style: face.style });
			}
		}
	}
	return mergeWeights(faces);
}

const MIME: Array<[string, string]> = [
	["wOF2", "font/woff2"],
	["wOFF", "font/woff"],
	["OTTO", "font/otf"],
	["ttcf", "font/collection"],
	["true", "font/ttf"],
];

function fontMime(bytes: ArrayBuffer): string {
	const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
	const tag = String.fromCharCode(...head);
	if (head.length === 4 && head[0] === 0 && head[1] === 1 && head[2] === 0 && head[3] === 0) return "font/ttf";
	return MIME.find(([magic]) => magic === tag)?.[1] ?? "application/octet-stream";
}

function base64(bytes: ArrayBuffer): string {
	const view = new Uint8Array(bytes);
	let binary = "";
	for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** Each font file's data: URL, made once; a file that would not fetch is tried again next time. */
const dataUrls = new Map<string, { url: string; bytes: number }>();

async function fileDataUrl(src: string, timeoutMs: number): Promise<{ url: string; bytes: number } | null> {
	const made = dataUrls.get(src);
	if (made) return made;
	const file = await fetchFontFile(src, timeoutMs);
	if (!file) return null;
	if (file.bytes.byteLength > MARKUP_FONT_BYTES_CAP) return { url: "", bytes: file.bytes.byteLength };
	const data = { url: `data:${fontMime(file.bytes)};base64,${base64(file.bytes)}`, bytes: file.bytes.byteLength };
	dataUrls.set(src, data);
	return data;
}

const cssName = (family: string) => family.replace(/["\\<>&]/g, "");

/** Markup → the @font-face rules ready for it ("" when it needs none). Bounded; the oldest goes first. */
const prepared = new Map<string, string>();
/** Markups with a family that could not be inlined last time: the preview asks again. */
const incomplete = new Set<string>();
/** Markup → the markup with its fonts inlined, for the frame after frame of a render. */
const embedded = new Map<string, string>();
const PREPARED_LIMIT = 64;
const EMBEDDED_LIMIT = 16;

const remember = <V>(map: Map<string, V>, key: string, value: V, limit: number) => {
	map.delete(key);
	map.set(key, value);
	while (map.size > limit) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
};

let version = 0;

/** Goes up whenever a graphic's fonts become ready to inline: the preview keys its SVG images by it. */
export function markupFontsVersion(): number {
	return version;
}

/**
 * Get the fonts a graphic's markup names ready to inline: fetch their files
 * (only the slices its text needs, at its weights) and make their data: URLs.
 * Returns the families that cannot be inlined: not reachable, unknown,
 * ShotStack's own with no web copy, or past MARKUP_FONT_BYTES_CAP (noted
 * "too-large" for the warning). A family installed on the computer needs
 * nothing. Never throws; a failure is tried again on the next call.
 */
export async function prepareMarkupFonts(markup: string, opts?: { timeoutMs?: number }): Promise<string[]> {
	const timeoutMs = opts?.timeoutMs ?? 8000;
	const missing: string[] = [];
	try {
		const use = markupFontUse(markup);
		const codes = [...new Set([...use.text].map((ch) => ch.codePointAt(0) ?? 0))].filter((code) => code > 0x20);
		if (use.families.length === 0 || codes.length === 0) {
			remember(prepared, markup, "", PREPARED_LIMIT);
			return [];
		}
		const rules: string[] = [];
		const counted = new Set<string>();
		let total = 0;
		for (const family of use.families) {
			const faces = await facesFor(family, use, codes, timeoutMs);
			if (!faces) {
				missing.push(family);
				continue;
			}
			const files = await Promise.all(faces.map((face) => fileDataUrl(face.src, timeoutMs)));
			if (files.some((file) => !file)) {
				missing.push(family);
				continue;
			}
			const fresh = new Map<string, number>();
			faces.forEach((face, i) => {
				if (!counted.has(face.src)) fresh.set(face.src, files[i]?.bytes ?? 0);
			});
			const adds = [...fresh.values()].reduce((sum, n) => sum + n, 0);
			if (files.some((file) => !file?.url) || total + adds > MARKUP_FONT_BYTES_CAP) {
				noteFontProblem(family, "too-large");
				missing.push(family);
				continue;
			}
			total += adds;
			for (const src of fresh.keys()) counted.add(src);
			faces.forEach((face, i) => {
				rules.push(
					`@font-face{font-family:"${cssName(face.family)}";src:url(${files[i]?.url});font-weight:${face.weight};font-style:${face.style}${face.unicodeRange ? `;unicode-range:${face.unicodeRange}` : ""}}`,
				);
			});
		}
		const css = rules.join("");
		const before = prepared.get(markup);
		remember(prepared, markup, css, PREPARED_LIMIT);
		if (missing.length > 0) incomplete.add(markup);
		else incomplete.delete(markup);
		if (css && css !== before) {
			embedded.delete(markup);
			version++;
			if (typeof document !== "undefined" && typeof document.dispatchEvent === "function") {
				document.dispatchEvent(new Event(FONTS_READY_EVENT));
			}
		}
	} catch {
		// Drawn in the fallback; the next render asks again.
	}
	return missing;
}

/** The @font-face rules ready for a markup ("" when none are, or it needs none). */
export function markupFontCss(markup: string): string {
	return prepared.get(markup) ?? "";
}

const lastTry = new Map<string, number>();
const preparing = new Set<string>();

/** Prepare a graphic's fonts without waiting, at most every 30 s while one keeps failing (the preview). */
function prepareInBackground(markup: string): void {
	const now = Date.now();
	if (preparing.has(markup) || now - (lastTry.get(markup) ?? 0) < 30_000) return;
	preparing.add(markup);
	lastTry.set(markup, now);
	void prepareMarkupFonts(markup).finally(() => preparing.delete(markup));
}

/**
 * The SVG markup with the fonts it names inlined after its root tag, when they
 * are ready; otherwise the markup as it is. Never waits. `prepare` (the
 * preview) starts getting them ready, and the page's FONTS_READY_EVENT says
 * when to draw again. A render prepares first, so its frames never change
 * face part way through.
 */
export function embedMarkupFonts(svg: string, opts?: { prepare?: boolean }): string {
	const css = prepared.get(svg);
	if (opts?.prepare && (css === undefined || incomplete.has(svg))) prepareInBackground(svg);
	if (!css) return svg;
	const done = embedded.get(svg);
	if (done) return done;
	const root = /<svg\b[^>]*?(\/?)>/i.exec(svg);
	if (!root || root[1] === "/") return svg;
	const at = root.index + root[0].length;
	const out = `${svg.slice(0, at)}<style><![CDATA[${css}]]></style>${svg.slice(at)}`;
	remember(embedded, svg, out, EMBEDDED_LIMIT);
	return out;
}

/** An HTML clip's markup as it is baked and as a render looks its misses up. */
export const htmlClipMarkup = (html: string, css: string) => `<style>${css}</style>${html}`;

/**
 * HTML clip markup → the families its PNG was baked without. Kept per markup,
 * not per page: an editor-box page opens one template after another, and one
 * template's miss is not another's.
 */
const baked = new Map<string, string[]>();
const BAKED_LIMIT = 64;

/**
 * The @font-face rules for an HTML clip about to be drawn into its PNG,
 * after getting them ready. A family that cannot be inlined is kept for the
 * `fontsMissing` of every later render of a project with this clip, since the
 * PNG keeps the fallback; a bake that has them all clears it.
 */
export async function htmlRasterFontCss(html: string, css: string, timeoutMs = 4000): Promise<string> {
	const markup = htmlClipMarkup(html, css);
	const missing = await prepareMarkupFonts(markup, { timeoutMs });
	if (missing.length > 0) remember(baked, markup, missing, BAKED_LIMIT);
	else baked.delete(markup);
	return markupFontCss(markup);
}

/** The families these HTML clips (htmlClipMarkup) were baked without on this page. */
export function bakedMarkupFontsMissing(markups: readonly string[]): string[] {
	return [...new Set(markups.flatMap((markup) => baked.get(markup) ?? []))];
}

// The engine's SVG draws (graphics-engine.ts renderSVG) inline what is ready.
setSvgFontEmbedder((svg) => embedMarkupFonts(svg));
