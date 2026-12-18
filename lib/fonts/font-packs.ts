/**
 * PLUGGABLE SEAM: font packs (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Font packs: families a plugin or a site adds to the editor on top of the
 * built-in catalogue (categories.ts). A registered family shows in the font
 * picker under its pack's own category and is loaded from its file
 * (web-fonts.ts `ensureCustomFont`) wherever the page loads fonts: the
 * preview, the in-page export, a still.
 *
 * WHERE A REGISTERED FONT RENDERS. This registry lives in one page. A render
 * in that page (the editor's own export, the hidden session an MCP client
 * drives) draws the font. A render somewhere else does not know the pack:
 *   - the worker boxes run the same editor in headless Chrome with the
 *     built-in catalogue installed as system fonts
 *     (workers/ai-image-video/scripts/install-fonts.mjs), and load whatever
 *     else the TEMPLATE lists in its `timeline.fonts`;
 *   - ShotStack fetches the files in `timeline.fonts` and nothing else.
 * So a registered font renders everywhere only when it travels in the
 * template: its file is an https URL any renderer can fetch, and the template
 * lists it. `fontRendersAnywhere` answers exactly that, and
 * `templateFontsWithRegistered` builds the list a save should write.
 *
 * Pure: no DOM, runs under `tsx` on Node and on the server.
 *
 * What plugs in: a `FontPack` (id, a name that becomes the picker's category,
 * fonts with a family and a file URL). The built-in catalogue is
 * FONT_CATEGORIES in categories.ts. An editor plugin adds a pack from its
 * plugin.json (`contributes.fonts`: families with https files;
 * lib/desktop/plugin-manifest.ts): the plugin broker registers it as
 * `plugin-<plugin id, dots as dashes>/fonts`, named after the plugin, while
 * the plugin is switched on and holds `editor.presets`, and takes it out when
 * it is not (packages/actioneditor-editor/services/plugins/contributions.ts).
 * A font of a plugin's that fails `isSafeFontFamilyName` or
 * `isFetchableFontUrl`, or whose family is already taken, is left out there.
 * No site or integration is wired to it yet.
 *
 * To add a built-in family: add it to FONT_CATEGORIES (categories.ts), not
 * here; the boxes install that catalogue as system fonts
 * (workers/ai-image-video/scripts/install-fonts.mjs).
 * To add a pack: call `registerFontPack` in the page, with an id (`owner/name`
 * by convention; only non-empty is checked), a name, and for every font a
 * family and a `src`. A family the catalogue or another pack has is refused.
 * Give each font an https `src` and write the template's fonts with
 * `templateFontsWithRegistered`, or it draws in this page only.
 *
 * Keep in step: nothing else lists packs. A picker reads `fontCategories()`
 * through the `useFontCategories` hook (use-font-categories.ts), and a
 * validator reads `isKnownFontFamily`.
 *
 * Do not: read FONT_CATEGORIES or ALL_FONTS in a picker or a validator; a
 * registered family is not in them. Do not let a pack replace a built-in
 * family (see `registerFontPack`).
 *
 * Not pluggable yet:
 *   - where a registered font renders is limited as described above;
 *   - the caption inspector's font menu keeps its own short list of built-in
 *     families (GOOGLE_FONT_GROUPS in
 *     packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx);
 *     it lists the registered packs after it, read from `listRegisteredFonts`,
 *     but does not apply `offeredFontCategories` (a site's render-anywhere
 *     rule), which cannot hide a plugin's font because its file is https.
 *
 * Tests: test/plugin-contributions.test.ts (a plugin's fonts), test/font-packs.test.ts, test/font-packs-template.test.ts,
 * test/web-fonts.test.ts.
 */

import { FONT_CATEGORIES } from "@/lib/fonts/categories";
import type { CustomFont } from "@/lib/fonts/web-fonts";

export interface FontPack {
	/** Unique; `owner/name` for a plugin's pack. */
	id: string;
	/** The category title in the font picker. */
	name: string;
	/** Each needs a family and a file URL. An https URL is what lets it render outside this page. */
	fonts: CustomFont[];
}

export interface RegisteredFont {
	family: string;
	src: string;
	packId: string;
	packName: string;
}

const clean = (family: string) => family.trim().replace(/^["']|["']$/g, "");

const BUILT_IN = new Set(
	Object.values(FONT_CATEGORIES)
		.flat()
		.map((family) => family.toLowerCase()),
);

/** The catalogue as spelled, for validators that match a stored name exactly. */
const BUILT_IN_EXACT = new Set(Object.values(FONT_CATEGORIES).flat());

const packs = new Map<string, { pack: FontPack; fonts: RegisteredFont[] }>();
/** Lowercased family → its registered font. */
const byFamily = new Map<string, RegisteredFont>();
const listeners = new Set<() => void>();
let categories: Record<string, string[]> | null = null;

function changed(): void {
	categories = null;
	for (const fn of listeners) {
		try {
			fn();
		} catch {
			// A listener's own failure is not the registry's.
		}
	}
}

/**
 * Add a pack. Registering the same object again is a no-op; a different pack
 * under a taken id is refused, as is a family the built-in catalogue or
 * another pack already has (the boxes hold their own copy of the catalogue,
 * so a pack that replaced "Inter" would draw one face here and another there).
 */
export function registerFontPack(pack: FontPack): void {
	const id = typeof pack?.id === "string" ? pack.id.trim() : "";
	const name = typeof pack?.name === "string" ? pack.name.trim() : "";
	if (!id) throw new Error("A font pack needs an id.");
	if (!name) throw new Error(`Font pack "${id}" needs a name.`);
	const existing = packs.get(id);
	if (existing?.pack === pack) return;
	if (existing) throw new Error(`Font pack "${id}" is already registered.`);
	const fonts: RegisteredFont[] = [];
	const seen = new Set<string>();
	for (const font of pack.fonts ?? []) {
		const family = clean(font?.family ?? "");
		const src = (font?.src ?? "").trim();
		if (!family || !src) throw new Error(`Font pack "${id}": every font needs a family and a src.`);
		const key = family.toLowerCase();
		if (BUILT_IN.has(key)) throw new Error(`Font pack "${id}": "${family}" is already in the built-in catalogue.`);
		const taken = byFamily.get(key);
		if (taken) throw new Error(`Font pack "${id}": "${family}" is already registered by "${taken.packId}".`);
		if (seen.has(key)) throw new Error(`Font pack "${id}" lists "${family}" twice.`);
		seen.add(key);
		fonts.push({ family, src, packId: id, packName: name });
	}
	packs.set(id, { pack, fonts });
	for (const font of fonts) byFamily.set(font.family.toLowerCase(), font);
	changed();
}

/** Remove a pack. Faces already on the page stay until it reloads; the picker and later loads forget it. */
export function unregisterFontPack(id: string): boolean {
	const entry = packs.get(id);
	if (!entry) return false;
	packs.delete(id);
	for (const font of entry.fonts) byFamily.delete(font.family.toLowerCase());
	changed();
	return true;
}

export function listFontPacks(): FontPack[] {
	return [...packs.values()].map((entry) => entry.pack);
}

/** Every registered font, pack by pack in the order they registered. */
export function listRegisteredFonts(): RegisteredFont[] {
	return [...packs.values()].flatMap((entry) => entry.fonts);
}

/** The registered font for a family (any case, quotes allowed), if a pack has it. */
export function registeredFont(family: string): RegisteredFont | undefined {
	return byFamily.get(clean(family).toLowerCase());
}

/** Called after a pack is added or removed. Returns the unsubscribe. */
export function onFontPacksChanged(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/**
 * The picker's categories: the built-in ones, then one per pack, titled with
 * the pack's name (with its id when that title is taken). The same object is
 * returned until a pack changes, so it can be a store snapshot.
 */
export function fontCategories(): Record<string, string[]> {
	if (categories) return categories;
	const out: Record<string, string[]> = { ...FONT_CATEGORIES };
	for (const { pack, fonts } of packs.values()) {
		if (fonts.length === 0) continue;
		const title = pack.name.trim();
		out[title in out ? `${title} (${pack.id.trim()})` : title] = fonts.map((font) => font.family);
	}
	categories = out;
	return out;
}

/** Every family the picker offers: the built-in catalogue and the registered fonts. */
export function allFonts(): string[] {
	return Object.values(fontCategories()).flat();
}

/** A file a renderer that is not this page can fetch: an absolute https URL. */
export function isFetchableFontUrl(src: string | undefined | null): boolean {
	if (typeof src !== "string") return false;
	try {
		return new URL(src.trim()).protocol === "https:";
	} catch {
		return false;
	}
}

/** Whether a registered family could render outside this page, once its template lists it. */
export function registeredFontIsPortable(family: string): boolean {
	const font = registeredFont(family);
	return !!font && isFetchableFontUrl(font.src);
}

/**
 * Whether text in this family draws in this family on every renderer (this
 * page, a worker box, ShotStack), not only here.
 *
 *   - a built-in catalogue family: yes;
 *   - a registered family: only when `templateFonts` (the template's
 *     `timeline.fonts`) lists its https file. Without the template's list the
 *     answer is no: the pack is known to this page alone;
 *   - any other family the template brings an https file for by name: yes;
 *   - anything else: no.
 *
 * A site that must render anywhere can refuse a font this says no to, or save
 * the template with `templateFontsWithRegistered` first.
 */
export function fontRendersAnywhere(family: string, templateFonts?: ReadonlyArray<CustomFont> | null): boolean {
	const name = clean(family);
	if (!name) return false;
	const key = name.toLowerCase();
	if (BUILT_IN.has(key)) return true;
	const registered = byFamily.get(key);
	for (const font of templateFonts ?? []) {
		const src = (font?.src ?? "").trim();
		if (!isFetchableFontUrl(src)) continue;
		if (clean(font?.family ?? "").toLowerCase() === key) return true;
		if (registered && src === registered.src) return true;
	}
	return false;
}

/**
 * The template's font list with the registered fonts its text uses added, so
 * the template carries them to every renderer. Only https files are added: a
 * blob:, data: or relative URL means nothing off this page. Entries already
 * there are kept as they are. Returns the same array when nothing is added.
 *
 * An added entry is `{ src }` and nothing else: that is ShotStack's own shape
 * for `timeline.fonts` (the saved template is posted to ShotStack as it is,
 * and its schema has no other field), and the shape every template this
 * editor has opened uses. A renderer that does not know the pack finds the
 * family the way it does for any template font: the name the file declares
 * inside (TTF, OTF), or its file name (WOFF, WOFF2), see web-fonts.ts
 * `fontsFromFile`. So a pack's family should be the file's own name; ShotStack
 * matches on nothing else either.
 */
export function templateFontsWithRegistered(
	templateFonts: ReadonlyArray<CustomFont> | null | undefined,
	families: Iterable<string>,
): CustomFont[] {
	const current = [...(templateFonts ?? [])];
	const out = [...current];
	const sources = new Set(current.map((font) => (font?.src ?? "").trim()));
	for (const family of families) {
		const font = registeredFont(family);
		if (!font || !isFetchableFontUrl(font.src) || sources.has(font.src)) continue;
		sources.add(font.src);
		out.push({ src: font.src });
	}
	return out.length === current.length && templateFonts ? (templateFonts as CustomFont[]) : out;
}

/**
 * The registered families a saved template names anywhere: a title, a
 * caption, a word in a face of its own (kept in the extension blob), the
 * markup of an SVG or HTML graphic. `text` is the template serialized, asked
 * for only when a pack is registered, so a save with no packs (every save on
 * the server, where this registry is empty) costs nothing. A family that is
 * only mentioned in a title's words is listed too: one font file more than
 * needed, never one fewer.
 */
export function registeredFamiliesNamedIn(text: () => string): string[] {
	if (byFamily.size === 0) return [];
	const haystack = text().toLowerCase();
	return listRegisteredFonts()
		.filter((font) => haystack.includes(font.family.toLowerCase()))
		.map((font) => font.family);
}

/**
 * A family name that is safe wherever one is written: a CSS `font-family`, a
 * canvas font string, a stylesheet URL, a prompt. Letters and digits of any
 * script with single spaces, dots, hyphens and underscores between them, 64
 * characters at most: no quotes, semicolons, braces, slashes or markup.
 */
export function isSafeFontFamilyName(family: unknown): family is string {
	return (
		typeof family === "string" &&
		family.length <= 64 &&
		/^[\p{L}\p{N}]+(?:[ ._-][\p{L}\p{N}]+)*$/u.test(family)
	);
}

/**
 * Whether stored brand data may name this family: the test the validators
 * (pipeline/brand-guide.ts, image/to-template/brand.ts) apply.
 *
 *   - a built-in catalogue family: yes;
 *   - a family a pack registered in this process (the browser), spelled as
 *     registered: yes, when its name is safe;
 *   - a family the caller vouches for in `knownFonts`: yes, when its name is
 *     safe. A server has no registry (packs live in a page), so a server
 *     caller that has grounds to trust a name passes it here;
 *   - anything else: no. A name is never accepted for being well formed alone.
 */
export function isKnownFontFamily(family: unknown, knownFonts?: Iterable<string> | null): family is string {
	if (typeof family !== "string" || !family) return false;
	if (BUILT_IN_EXACT.has(family)) return true;
	if (!isSafeFontFamilyName(family)) return false;
	if (byFamily.get(family.toLowerCase())?.family === family) return true;
	if (knownFonts) for (const known of knownFonts) if (known === family) return true;
	return false;
}

/**
 * Whether a site's "every clip must render anywhere" rule
 * (packages/actioneditor-editor/services/plugins/render-anywhere.ts) keeps
 * this family out of the pickers: the rule is on, a pack registered the
 * family, and no other renderer could fetch it (its file is not an https URL
 * and the template brings no https file for it by name). A catalogue family,
 * a registered one with an https file (a save lists it in the template) and a
 * family no pack registered are never blocked.
 */
export function fontBlockedByRenderAnywhere(
	family: string,
	templateFonts: ReadonlyArray<CustomFont> | null | undefined,
	rule: { required: boolean } | null | undefined,
): boolean {
	if (!rule?.required) return false;
	const font = registeredFont(family);
	if (!font || isFetchableFontUrl(font.src)) return false;
	return !fontRendersAnywhere(family, templateFonts);
}

/**
 * The picker's categories with the families the rule blocks left out, and a
 * category left empty dropped. The same object when nothing is blocked.
 */
export function offeredFontCategories(
	all: Record<string, string[]>,
	templateFonts: ReadonlyArray<CustomFont> | null | undefined,
	rule: { required: boolean } | null | undefined,
): Record<string, string[]> {
	if (!rule?.required || byFamily.size === 0) return all;
	let dropped = false;
	const out: Record<string, string[]> = {};
	for (const [category, families] of Object.entries(all)) {
		const kept = families.filter((family) => !fontBlockedByRenderAnywhere(family, templateFonts, rule));
		if (kept.length !== families.length) dropped = true;
		if (kept.length > 0) out[category] = kept;
	}
	return dropped ? out : all;
}

/** Tests start from an empty registry. */
export function _resetFontPacksForTests(): void {
	packs.clear();
	byFamily.clear();
	changed();
}
