/**
 * Web fonts for the canvas. The editor and the exporter draw text with
 * `ctx.font = '700 48px "Inter"'`, and nothing ever fetched Inter: the
 * browser fell back to its default serif, so every generated video came out
 * in a Times-like face. This module fetches the Google Fonts stylesheet for
 * a family once per page and waits for the face to be usable, so the preview
 * and the export draw the font the template named.
 */

import { type FontAlias, fontAlias, fontFamilyStack } from "@actioneditor/core/text/font-aliases";
import { runsForText, type StyledRuns } from "@actioneditor/core/text/styled-runs";
import { ALL_FONTS, FONT_CATEGORIES } from "@/lib/fonts/categories";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { registeredFont } from "@/lib/fonts/font-packs";
import { FONT_STAND_INS } from "@/lib/fonts/office-stand-ins";

const SYSTEM_FONTS = new Set((FONT_CATEGORIES.System ?? []).map((f) => f.toLowerCase()));
const GENERIC = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui"]);

/**
 * Families that come from Google Fonts: everything except the system set and
 * the families a font pack registered with a file of their own (font-packs.ts).
 */
export function isWebFont(family: string): boolean {
	const name = family.trim().replace(/^["']|["']$/g, "");
	if (!name) return false;
	const lower = name.toLowerCase();
	return !SYSTEM_FONTS.has(lower) && !GENERIC.has(lower) && !registeredFont(name);
}

/**
 * The Claude artifact cannot reach Google Fonts: its shared copy carries the
 * font picker's families and the free families an imported PowerPoint's Office
 * fonts are drawn with (office-stand-ins.ts) itself (scripts/artifact/build.mjs,
 * step 5b), all in one stylesheet. Null for a family it does not carry.
 */
function artifactFontSheet(family: string): string | null {
	if (!isClaudeArtifact() || !ARTIFACT_FONTS.has(family.toLowerCase())) return null;
	return "/fonts/google/fonts.css";
}
const ARTIFACT_FONTS = new Set(
	[...ALL_FONTS.filter((f) => !(FONT_CATEGORIES.System ?? []).includes(f)), ...FONT_STAND_INS.values()].map((f) => f.toLowerCase()),
);

/** The Google Fonts stylesheet URL for these families at these weights. */
export function webFontStylesheetUrl(families: string[], weights: number[] = [400, 700]): string | null {
	const unique = [...new Set(families.map((f) => f.trim().replace(/^["']|["']$/g, "")).filter(isWebFont))];
	if (unique.length === 0) return null;
	if (unique.length === 1) {
		const local = artifactFontSheet(unique[0]);
		if (local) return local;
	}
	const wght = [...new Set(weights)].sort((a, b) => a - b).join(";");
	const query = unique
		.map((family) => `family=${encodeURIComponent(family).replace(/%20/g, "+")}:wght@${wght}`)
		.join("&");
	return `https://fonts.googleapis.com/css2?${query}&display=swap`;
}

/** One stylesheet request per family and weight set: resolves true when the sheet loaded. */
const sheets = new Map<string, { link: HTMLLinkElement; ready: Promise<boolean> }>();
const loads = new Map<string, Promise<boolean>>();

const cleanFamily = (family: string) => family.trim().replace(/^["']|["']$/g, "");

/** Wait for `work`, or settle with `fallback` once `timeoutMs` has passed. */
async function within<T>(work: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Why a family is drawn in a fallback, when retrying cannot help: Google has
 * no family by that name ("unknown"), or it is one of ShotStack's own fonts
 * with no web copy ("shotstack"). Keyed by the lowercased family; a family
 * that loads later is taken off. `fontsMissingWarning` words its notice by it.
 */
export type FontProblem = "unknown" | "shotstack" | "too-large";
const problems = new Map<string, FontProblem>();

/** Note why a family is in a fallback font (lib/fonts/markup-fonts.ts notes "too-large"). */
export function noteFontProblem(family: string, problem: FontProblem | null): void {
	const key = cleanFamily(family).toLowerCase();
	if (problem) problems.set(key, problem);
	else problems.delete(key);
}

/** Why a family is in a fallback font, when retrying cannot help. */
export function fontProblem(family: string): FontProblem | undefined {
	return problems.get(cleanFamily(family).toLowerCase());
}

/**
 * Whether Google answered a stylesheet request at all. A family it does not
 * have is refused with a 400 that carries no CORS header, so the page cannot
 * read the status; a no-cors request still resolves when the server answered
 * and throws only when the network failed.
 */
async function googleAnswered(href: string): Promise<boolean> {
	if (typeof fetch !== "function") return false;
	try {
		return await within(
			fetch(href, { mode: "no-cors", cache: "no-store" }).then(() => true),
			3000,
			false,
		);
	} catch {
		return false;
	}
}

/**
 * Whether this computer has the family installed: text measured in it is a
 * different width from the same text in a generic fallback. A name Google
 * refuses can still be installed here, and then the text draws in it, on the
 * page and inside a graphic's image alike.
 */
export function installedFont(family: string): boolean {
	try {
		const canvas =
			typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(8, 8) : document.createElement("canvas");
		const ctx = canvas.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
		if (!ctx) return false;
		const sample = "mmmmmmmmmmlli1WQ@#";
		return ["monospace", "serif", "sans-serif"].some((generic) => {
			ctx.font = `72px ${generic}`;
			const base = ctx.measureText(sample).width;
			ctx.font = `72px "${cleanFamily(family)}", ${generic}`;
			return ctx.measureText(sample).width !== base;
		});
	} catch {
		return false;
	}
}

/**
 * Put the stylesheet for a family on the page, once, and say when it has
 * arrived. `document.fonts.load` answers with nothing for a face no loaded
 * stylesheet declares, so asking it before the sheet is in was a wait for
 * nothing: it resolved in a few milliseconds and the render went ahead in the
 * fallback font, sometimes switching face mid-video when the sheet landed.
 */
function stylesheetReady(family: string, weights: number[], key: string): Promise<boolean> {
	const existing = sheets.get(key);
	if (existing) return existing.ready;
	const href = webFontStylesheetUrl([family], weights);
	if (!href) return Promise.resolve(false);
	const link = document.createElement("link");
	link.rel = "stylesheet";
	link.href = href;
	link.dataset.webFont = family;
	const ready = new Promise<boolean>((resolve) => {
		link.addEventListener("load", () => resolve(true), { once: true });
		link.addEventListener("error", () => resolve(false), { once: true });
	});
	sheets.set(key, { link, ready });
	document.head.appendChild(link);
	return ready;
}

/** Drop a failed request, so the next call fetches again instead of reading a cached failure. */
function forgetFont(key: string): void {
	loads.delete(key);
	const sheet = sheets.get(key);
	if (!sheet) return;
	sheets.delete(key);
	try {
		sheet.link.remove();
	} catch {
		// Already off the page.
	}
}

/**
 * Fetch and wait for a family at the given weights. Resolves true when the
 * face is usable, false when it is not a web font, the page has no document,
 * or the stylesheet and face did not arrive inside `timeoutMs`. Never throws.
 * A failure is not remembered: an editor session lives for hours, and one
 * dropped request used to leave it on the fallback font until the page closed.
 */
export function ensureWebFont(
	family: string,
	opts?: { weights?: number[]; timeoutMs?: number },
): Promise<boolean> {
	const name = cleanFamily(family);
	// A family a font pack registered comes from its own file, never from Google.
	const packed = registeredFont(name);
	if (packed) return ensureRegisteredFont(packed.family, opts?.timeoutMs ?? 6000);
	// A ShotStack name ("Montserrat ExtraBold") is not a Google family: load the
	// family it stands for, under the name the clip uses (font-aliases.ts).
	const alias = fontAlias(name);
	if (alias === null) {
		noteFontProblem(name, "shotstack");
		return Promise.resolve(false);
	}
	if (alias) return ensureAliasFont(name, alias, opts?.timeoutMs ?? 6000);
	if (!isWebFont(name) || typeof document === "undefined" || !("fonts" in document)) {
		return Promise.resolve(false);
	}
	const weights = opts?.weights ?? [400, 700];
	const key = `${name.toLowerCase()}|${weights.join(",")}`;
	const existing = loads.get(key);
	if (existing) return existing;
	const timeoutMs = opts?.timeoutMs ?? 6000;
	const load = (async () => {
		try {
			const usable = (async () => {
				if (!(await stylesheetReady(name, weights, key))) {
					// Not from Google. A font installed here still draws; one Google
					// refused that is not installed is unknown, and running the render
					// again will not change that.
					if (installedFont(name)) return true;
					const href = sheets.get(key)?.link.href;
					if (href && (await googleAnswered(href))) noteFontProblem(name, "unknown");
					return false;
				}
				const faces = await Promise.all(
					weights.map((w) => document.fonts.load(`${w} 32px "${name}"`)),
				);
				return faces.some((set) => set.length > 0);
			})();
			const ok = await within(usable, timeoutMs, false);
			if (ok) noteFontProblem(name, null);
			return ok;
		} catch {
			return false;
		}
	})();
	loads.set(key, load);
	void load.then((ok) => {
		if (!ok && loads.get(key) === load) forgetFont(key);
	});
	return load;
}

/** Fetch and wait for every family in the list; returns the ones that loaded. */
export async function ensureWebFonts(
	families: Iterable<string>,
	opts?: { weights?: number[]; timeoutMs?: number },
): Promise<string[]> {
	const unique = [...new Set([...families].map((f) => f.trim()).filter(Boolean))];
	const results = await Promise.all(unique.map((f) => ensureWebFont(f, opts)));
	return unique.filter((_, i) => results[i]);
}

/**
 * A font a template brings itself (ShotStack `timeline.fonts`): a file URL, and
 * a family name when whoever wrote the entry added one. ShotStack's own entries
 * are `{ src }` only: the clips name the family the file declares inside.
 */
export interface CustomFont {
	family?: string;
	src?: string;
}

const customLoads = new Map<string, Promise<boolean>>();

/** Lowercased family → the template font files registered for it, for inlining into graphics. */
const templateFiles = new Map<string, Set<string>>();

const noteTemplateFile = (family: string, src: string) => {
	const key = family.toLowerCase();
	templateFiles.set(key, new Set([...(templateFiles.get(key) ?? []), src]));
};

/** The template's own font files for a family (markup-fonts.ts inlines them into graphics). */
export function templateFontFiles(family: string): string[] {
	return [...(templateFiles.get(cleanFamily(family).toLowerCase()) ?? [])];
}

const dropFace = (face: FontFace) => {
	try {
		document.fonts.delete(face);
	} catch {
		// Not on the page.
	}
};

/** Add a face to the page under `family` and wait for it; a failure is tried again next time. */
function registerFace(
	family: string,
	src: string,
	source: string | ArrayBuffer,
	descriptors: FontFaceDescriptors | undefined,
	timeoutMs: number,
): Promise<boolean> {
	if (typeof document === "undefined" || !("fonts" in document) || typeof FontFace === "undefined") {
		return Promise.resolve(false);
	}
	const key = `${family.toLowerCase()}|${src}`;
	const existing = customLoads.get(key);
	if (existing) return existing;
	const load = (async () => {
		let face: FontFace | undefined;
		try {
			face = new FontFace(family, source, descriptors);
			// On the page before it loads, so the page's `loadingdone` reports it
			// and a paused preview draws again (onFontsSettled).
			document.fonts.add(face);
			const loaded = await within(
				face.load().then(() => true),
				timeoutMs,
				false,
			);
			if (!loaded) dropFace(face);
			return loaded;
		} catch {
			if (face) dropFace(face);
			return false;
		}
	})();
	customLoads.set(key, load);
	void load.then((ok) => {
		if (!ok && customLoads.get(key) === load) customLoads.delete(key);
	});
	return load;
}

/**
 * Register a template's own font file under the family its entry names and
 * wait for it. Nothing did this before: a custom family was sent to Google
 * Fonts by name, which has never heard of it, and the text drew in the fallback.
 */
export function ensureCustomFont(font: CustomFont, timeoutMs = 8000): Promise<boolean> {
	const family = cleanFamily(font.family ?? "");
	const src = (font.src ?? "").trim();
	if (!family || !src) return Promise.resolve(false);
	noteTemplateFile(family, src);
	return registerFace(family, src, `url(${JSON.stringify(src)})`, undefined, timeoutMs);
}

/**
 * Load a family a font pack registered (font-packs.ts) from its file. False
 * when no pack has the family or the file did not load.
 */
export async function ensureRegisteredFont(family: string, timeoutMs = 8000): Promise<boolean> {
	const font = registeredFont(family);
	if (!font) return false;
	const ok = await ensureCustomFont({ family: font.family, src: font.src }, timeoutMs);
	if (ok) noteFontProblem(font.family, null);
	return ok;
}

/** One @font-face rule of a Google Fonts stylesheet. */
export interface WebFontFace {
	src: string;
	weight: string;
	style: string;
	unicodeRange?: string;
}

/** The faces a Google Fonts stylesheet declares, in order. */
export function parseFontFaceCss(css: string): WebFontFace[] {
	const faces: WebFontFace[] = [];
	for (const rule of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
		const body = rule[1];
		const prop = (name: string) => new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`).exec(body)?.[1]?.trim();
		const src = /url\(\s*(['"]?)([^'")]+)\1\s*\)/.exec(body)?.[2];
		if (!src) continue;
		const unicodeRange = prop("unicode-range");
		faces.push({
			src,
			weight: prop("font-weight") ?? "400",
			style: prop("font-style") ?? "normal",
			...(unicodeRange ? { unicodeRange } : {}),
		});
	}
	return faces;
}

/** The css2 URL for one family at these weights, upright or italic. */
export function googleFontCssUrl(family: string, weights: readonly number[], italic = false): string {
	const name = encodeURIComponent(cleanFamily(family)).replace(/%20/g, "+");
	const ws = [...new Set(weights)].sort((a, b) => a - b);
	const axis = italic ? `ital,wght@${ws.map((w) => `1,${w}`).join(";")}` : `wght@${ws.join(";")}`;
	return `https://fonts.googleapis.com/css2?family=${name}:${axis}&display=swap`;
}

const faceSheets = new Map<string, Promise<WebFontFace[] | null>>();

/**
 * Google's faces for a family, read from its stylesheet, which answers CORS,
 * for faces registered by hand: an alias, and a font inlined into an SVG.
 * Fetched once per page; a failure is fetched again next time.
 */
export function fetchWebFontFaces(
	family: string,
	weights: readonly number[],
	italic: boolean,
	timeoutMs: number,
): Promise<WebFontFace[] | null> {
	const url = googleFontCssUrl(family, weights, italic);
	const existing = faceSheets.get(url);
	if (existing) return existing;
	const load = (async () => {
		if (typeof fetch !== "function") return null;
		const abort = typeof AbortController === "undefined" ? null : new AbortController();
		const timer = setTimeout(() => abort?.abort(), timeoutMs);
		try {
			const res = await fetch(url, abort ? { signal: abort.signal } : undefined);
			if (!res.ok) return null;
			const faces = parseFontFaceCss(await res.text());
			return faces.length > 0 ? faces : null;
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
	})();
	faceSheets.set(url, load);
	void load.then((faces) => {
		if (!faces && faceSheets.get(url) === load) faceSheets.delete(url);
	});
	return load;
}

const aliasLoads = new Map<string, Promise<boolean>>();

/**
 * Register a ShotStack name as a family of its own, backed by Google's files
 * for the family it stands for at its weight and slope, and wait for it. The
 * faces answer every weight, because the weight is part of the name: a clip
 * set to bold draws the same ExtraBold with no synthetic bold on top. An
 * italic alias answers upright requests too, so its glyphs are not slanted
 * twice. Script faces load on demand by their unicode ranges, like Google's.
 */
function ensureAliasFont(name: string, alias: FontAlias, timeoutMs: number): Promise<boolean> {
	if (typeof document === "undefined" || !("fonts" in document) || typeof FontFace === "undefined") {
		return Promise.resolve(false);
	}
	const key = name.toLowerCase();
	const existing = aliasLoads.get(key);
	if (existing) return existing;
	const load = (async () => {
		const added: FontFace[] = [];
		try {
			const faces = await fetchWebFontFaces(alias.family, [alias.weight], alias.style === "italic", timeoutMs);
			if (!faces) return false;
			const styles = alias.style === "italic" ? ["normal", "italic"] : ["normal"];
			for (const face of faces) {
				for (const style of styles) {
					const registered = new FontFace(name, `url(${JSON.stringify(face.src)})`, {
						weight: "1 1000",
						style,
						...(face.unicodeRange ? { unicodeRange: face.unicodeRange } : {}),
					});
					document.fonts.add(registered);
					added.push(registered);
				}
			}
			const ok = await within(
				document.fonts.load(`${alias.weight} 32px "${name}"`).then((set) => set.length > 0),
				timeoutMs,
				false,
			);
			if (ok) noteFontProblem(name, null);
			else for (const face of added) dropFace(face);
			return ok;
		} catch {
			for (const face of added) dropFace(face);
			return false;
		}
	})();
	aliasLoads.set(key, load);
	void load.then((ok) => {
		if (!ok && aliasLoads.get(key) === load) aliasLoads.delete(key);
	});
	return load;
}

/** What a font file says about itself: its names, and its weight and slope. */
export interface FontFileInfo {
	names: string[];
	weight?: number;
	italic?: boolean;
}

/**
 * The names a TrueType or OpenType file gives itself (`name` table: family,
 * full name, typographic family) and its weight and slope (`OS/2`). A
 * collection answers for its first font. WOFF and WOFF2 are compressed and
 * answer null, as does anything that is not a font.
 */
export function readFontFileInfo(bytes: ArrayBuffer): FontFileInfo | null {
	try {
		const view = new DataView(bytes);
		const tag = (at: number) =>
			String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
		const base = tag(0) === "ttcf" ? view.getUint32(12) : 0;
		if (view.getUint32(base) !== 0x00010000 && tag(base) !== "OTTO" && tag(base) !== "true") return null;
		const tables = new Map<string, number>();
		const numTables = view.getUint16(base + 4);
		for (let i = 0; i < numTables; i++) {
			const record = base + 12 + i * 16;
			tables.set(tag(record), view.getUint32(record + 8));
		}
		const nameTable = tables.get("name");
		if (nameTable === undefined) return null;
		const count = view.getUint16(nameTable + 2);
		const strings = nameTable + view.getUint16(nameTable + 4);
		const names = new Set<string>();
		for (let i = 0; i < count; i++) {
			const record = nameTable + 6 + i * 12;
			const platform = view.getUint16(record);
			const nameId = view.getUint16(record + 6);
			if (nameId !== 1 && nameId !== 4 && nameId !== 16) continue;
			const length = view.getUint16(record + 8);
			const at = strings + view.getUint16(record + 10);
			let name = "";
			if (platform === 0 || platform === 3) {
				// UTF-16BE.
				for (let j = 0; j + 1 < length; j += 2) name += String.fromCharCode(view.getUint16(at + j));
			} else if (platform === 1) {
				// Mac Roman; the names a clip can type are ASCII.
				for (let j = 0; j < length; j++) name += String.fromCharCode(view.getUint8(at + j));
			}
			if (name.trim()) names.add(name.trim());
		}
		const os2 = tables.get("OS/2");
		const weight = os2 === undefined ? undefined : view.getUint16(os2 + 4);
		return {
			names: [...names],
			...(weight !== undefined && weight >= 1 && weight <= 1000 ? { weight } : {}),
			...(os2 !== undefined ? { italic: (view.getUint16(os2 + 62) & 1) === 1 } : {}),
		};
	} catch {
		return null;
	}
}

const fontFiles = new Map<string, Promise<{ bytes: ArrayBuffer; info: FontFileInfo | null } | null>>();

/** Fetch a font file once per page; a failure is fetched again next time. */
export function fetchFontFile(src: string, timeoutMs: number) {
	const existing = fontFiles.get(src);
	if (existing) return existing;
	const load = (async () => {
		const abort = typeof AbortController === "undefined" ? null : new AbortController();
		const timer = setTimeout(() => abort?.abort(), timeoutMs);
		try {
			const res = await fetch(src, abort ? { signal: abort.signal } : undefined);
			if (!res.ok) return null;
			const bytes = await res.arrayBuffer();
			return { bytes, info: readFontFileInfo(bytes) };
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
	})();
	fontFiles.set(src, load);
	void load.then((file) => {
		if (!file && fontFiles.get(src) === load) fontFiles.delete(src);
	});
	return load;
}

const squash = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Register a font file whose entry names no family under every family the
 * clips use that the file declares itself. A WOFF, whose names cannot be read
 * here, is matched by its file name instead ("Montserrat-ExtraBold.woff2" for
 * "Montserrat ExtraBold"). Returns the families it provides, each with whether
 * it loaded.
 */
async function fontsFromFile(
	src: string,
	families: readonly string[],
	timeoutMs: number,
): Promise<Map<string, boolean>> {
	const provided = new Map<string, boolean>();
	const file = await fetchFontFile(src, timeoutMs);
	if (!file) return provided;
	const declared = new Set((file.info?.names ?? []).map((name) => name.toLowerCase()));
	const fileName = squash(src.split(/[?#]/)[0].split("/").pop() ?? "");
	const descriptors: FontFaceDescriptors | undefined = file.info?.weight
		? { weight: String(file.info.weight), style: file.info.italic ? "italic" : "normal" }
		: undefined;
	for (const family of families) {
		const matches =
			declared.size > 0
				? declared.has(family.toLowerCase())
				: squash(family).length >= 3 && fileName.includes(squash(family));
		if (!matches) continue;
		noteTemplateFile(family, src);
		provided.set(family.toLowerCase(), await registerFace(family, src, file.bytes, descriptors, timeoutMs));
	}
	return provided;
}

/** What a render is about to draw text with. */
export interface RenderFontSource {
	/** The live text clips (the TitleEngine's), not the project's load-time copy. */
	textClips?: ReadonlyArray<{
		text?: string;
		style?: { fontFamily?: string; fontWeight?: number | string };
		/** Words in a family or weight of their own (core text/styled-runs.ts). */
		styledRuns?: StyledRuns;
	}>;
	subtitles?: ReadonlyArray<{
		text?: string;
		style?: { fontFamily?: string };
		captionStyle?: { font?: { family?: string; weight?: number } };
	}>;
	customFonts?: ReadonlyArray<CustomFont> | null;
}

/** Every family the source draws with: text clips, captions (Inter when unnamed), custom fonts. */
export function renderFontFamilies(source: RenderFontSource): string[] {
	return projectFontFamilies({
		textClips: source.textClips,
		timeline: { subtitles: source.subtitles },
	});
}

function numericWeight(weight: number | string | undefined): number | null {
	if (typeof weight === "number" && Number.isFinite(weight)) return weight;
	if (weight === "bold") return 700;
	if (weight === "normal") return 400;
	const n = typeof weight === "string" ? Number(weight) : Number.NaN;
	return Number.isFinite(n) && n >= 100 && n <= 900 ? n : null;
}

/** For each family (lowercased): the weights it is drawn at and the characters it draws. */
export function fontUsage(source: RenderFontSource): Map<string, { weights: Set<number>; chars: Set<string> }> {
	const uses = new Map<string, { weights: Set<number>; chars: Set<string> }>();
	const note = (family: string | undefined, weight: number | null, text: string | undefined) => {
		const key = cleanFamily(family ?? "").toLowerCase();
		if (!key) return;
		const use = uses.get(key) ?? { weights: new Set<number>(), chars: new Set<string>() };
		if (weight != null) use.weights.add(weight);
		for (const ch of text ?? "") use.chars.add(ch);
		uses.set(key, use);
	};
	for (const clip of source.textClips ?? []) {
		note(clip.style?.fontFamily, numericWeight(clip.style?.fontWeight), clip.text);
		// A bold word in a regular title needs the bold face too: without it the
		// browser drew a faked bold unless another clip happened to use that weight.
		const text = clip.text ?? "";
		for (const run of runsForText(clip.styledRuns, text)) {
			if (run.fontFamily || run.fontWeight != null) {
				note(
					run.fontFamily ?? clip.style?.fontFamily,
					numericWeight(run.fontWeight ?? clip.style?.fontWeight),
					text.slice(run.start, run.end),
				);
			}
		}
	}
	for (const subtitle of source.subtitles ?? []) {
		// The export draws captions at their own weight, bold when none is set
		// (video-engine.ts renderSubtitleToCanvasCtx).
		note(
			subtitle.captionStyle?.font?.family || subtitle.style?.fontFamily || "Inter",
			numericWeight(subtitle.captionStyle?.font?.weight || 700),
			subtitle.text,
		);
	}
	return uses;
}

/**
 * Load the faces that draw these characters. Google splits a family by script
 * (latin, latin-ext, cyrillic, greek, vietnamese), and `document.fonts.load`
 * with no text loads only the face holding a space, so a caption in Polish or
 * Russian drew those letters in the fallback until their face came in, part
 * way through the video. Latin-1 alone needs nothing more.
 */
async function loadGlyphs(family: string, weights: number[], chars: Set<string> | undefined, timeoutMs: number) {
	const text = [...(chars ?? [])].join("");
	if (![...text].some((ch) => (ch.codePointAt(0) ?? 0) > 0xff)) return;
	try {
		await within(
			Promise.all(weights.map((w) => document.fonts.load(`${w} 32px "${family}"`, text))),
			timeoutMs,
			[],
		);
	} catch {
		// The Latin face is in; a script whose face did not come draws in the fallback.
	}
}

/**
 * Load every font a render needs and name the ones that did not load. A family
 * the template ships a file for is registered from that file, and one a font
 * pack registered from the pack's; every other non-system family comes from Google Fonts at regular, bold and whatever
 * weights its clips and captions use, with the script faces their text needs.
 * System and generic families need nothing and are never reported.
 */
export async function ensureRenderFonts(
	source: RenderFontSource,
	opts?: { timeoutMs?: number },
): Promise<{ families: string[]; missing: string[] }> {
	const timeoutMs = opts?.timeoutMs ?? 8000;
	const families = [...new Set(renderFontFamilies(source).map(cleanFamily).filter(Boolean))];
	const usage = fontUsage(source);
	const named = new Map<string, CustomFont>();
	const unnamed: string[] = [];
	for (const font of source.customFonts ?? []) {
		const src = (font?.src ?? "").trim();
		if (!src) continue;
		const family = cleanFamily(font?.family ?? "");
		if (family) named.set(family.toLowerCase(), { family, src });
		else unnamed.push(src);
	}
	// A file that names no family says inside which one it is. Read those first,
	// so a family the template ships is never asked of Google.
	const fromFiles = new Map<string, boolean>();
	const unclaimed = families.filter((family) => !named.has(family.toLowerCase()));
	for (const provided of await Promise.all(unnamed.map((src) => fontsFromFile(src, unclaimed, timeoutMs)))) {
		for (const [key, ok] of provided) fromFiles.set(key, ok || fromFiles.get(key) === true);
	}
	const results = await Promise.all(
		families.map(async (family) => {
			const key = family.toLowerCase();
			const own = named.get(key);
			if (own) return ensureCustomFont(own, timeoutMs);
			if (fromFiles.has(key)) return fromFiles.get(key) === true;
			// A font pack's family (font-packs.ts), when the template brings no file of its own for it.
			if (registeredFont(family)) return ensureRegisteredFont(family, timeoutMs);
			if (!isWebFont(family)) return true;
			const use = usage.get(key);
			const weights = [...new Set([400, 700, ...(use?.weights ?? [])])].sort((a, b) => a - b);
			if (!(await ensureWebFont(family, { weights, timeoutMs }))) return false;
			await loadGlyphs(family, weights, use?.chars, timeoutMs);
			return true;
		}),
	);
	// A named file no clip uses yet is registered for a later edit, without
	// holding up this render.
	for (const [key, font] of named) {
		if (!families.some((family) => family.toLowerCase() === key)) void ensureCustomFont(font, timeoutMs);
	}
	return { families, missing: families.filter((_, i) => !results[i]) };
}

/**
 * What a tool result or a notice says when a render went ahead without some
 * of its fonts. Only a font that could not be reached is worth another try;
 * a name nobody has, ShotStack's own fonts and a font too big to embed in a
 * graphic each say what to do instead.
 */
export function fontsMissingWarning(missing: readonly string[], when: "render" | "export" = "render"): string {
	// A tool result reports a render that is done; the editor's notice comes as its export starts.
	const done = when === "render" ? "The render finished" : "The export goes ahead";
	const drew = when === "render" ? "the render drew" : "the export draws";
	const again = when === "render" ? "Run it again" : "Export again";
	const kind = (problem: FontProblem | undefined) => missing.filter((family) => fontProblem(family) === problem);
	const notes: string[] = [];
	const retry = kind(undefined);
	if (retry.length > 0) {
		notes.push(
			`Could not load ${retry.length === 1 ? "the font" : "these fonts"}: ${retry.join(", ")}. ${done}, with the text that uses ${retry.length === 1 ? "it" : "them"} drawn in a fallback font. ${again} to retry, or pick another font.`,
		);
	}
	const unknown = kind("unknown");
	if (unknown.length > 0) {
		notes.push(
			`Unknown ${unknown.length === 1 ? "font" : "fonts"}: ${unknown.join(", ")}. No font by ${unknown.length === 1 ? "that name" : "those names"} is on Google Fonts, among the template's own fonts or installed here, so ${drew} that text in a fallback font, and trying again will not change that. Pick another font, or add the font file to the template's fonts.`,
		);
	}
	const shotstack = kind("shotstack");
	if (shotstack.length > 0) {
		notes.push(
			`${shotstack.join(", ")}: ShotStack's own ${shotstack.length === 1 ? "font, which has" : "fonts, which have"} no copy on Google Fonts, so ${drew} that text in a fallback font. Pick another font, or add the font file to the template's fonts.`,
		);
	}
	const large = kind("too-large");
	if (large.length > 0) {
		notes.push(
			`${large.join(", ")}: too large to put inside an SVG or HTML graphic, so ${drew} the graphic's text in a fallback font. Use fewer different characters in the graphic, or a font with fewer.`,
		);
	}
	return notes.join(" ");
}

/** Fired on the document when fonts for SVG or HTML graphics are ready to inline (markup-fonts.ts). */
export const FONTS_READY_EVENT = "openreel:fonts-ready";

/**
 * Call `onSettled` once fonts stop arriving: after the page's `loadingdone`
 * (a stylesheet face, a template file, an alias) or a graphic's fonts being
 * ready to inline, debounced. Returns the unsubscribe. The paused preview
 * draws its frame again with it, so the screen does not keep a fallback the
 * export will not draw.
 */
export function onFontsSettled(onSettled: () => void, delayMs = 120): () => void {
	if (typeof document === "undefined") return () => {};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const schedule = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			onSettled();
		}, delayMs);
	};
	const fonts = "fonts" in document ? document.fonts : undefined;
	fonts?.addEventListener("loadingdone", schedule);
	document.addEventListener(FONTS_READY_EVENT, schedule);
	return () => {
		if (timer) clearTimeout(timer);
		fonts?.removeEventListener("loadingdone", schedule);
		document.removeEventListener(FONTS_READY_EVENT, schedule);
	};
}

/** The shape of a project as far as its font families go. */
export interface ProjectFontSource {
	textClips?: ReadonlyArray<{ style?: { fontFamily?: string }; styledRuns?: StyledRuns }>;
	timeline?: {
		subtitles?: ReadonlyArray<{
			style?: { fontFamily?: string };
			captionStyle?: { font?: { family?: string } };
		}>;
	};
}

/**
 * Every family the project's text clips and captions draw with. The export
 * engine draws captions with `captionStyle.font.family`, then the legacy
 * `style.fontFamily`, then "Inter" (video-engine.ts renderSubtitleToCanvasCtx),
 * so a project with captions always needs Inter at least.
 */
export function projectFontFamilies(project: ProjectFontSource | null | undefined): string[] {
	const families = new Set<string>();
	for (const clip of project?.textClips ?? []) {
		if (clip.style?.fontFamily) families.add(clip.style.fontFamily);
		for (const run of clip.styledRuns?.runs ?? []) if (run.fontFamily) families.add(run.fontFamily);
	}
	const subtitles = project?.timeline?.subtitles ?? [];
	for (const subtitle of subtitles) {
		families.add(subtitle.captionStyle?.font?.family || subtitle.style?.fontFamily || "Inter");
	}
	return [...families];
}

/**
 * A font string for a canvas context with a generic fallback, so a face that
 * is not available yet still draws in a sans serif rather than the browser's
 * default serif.
 */
export function canvasFontFamily(family: string): string {
	// A ShotStack name also names the Google family it stands for (font-aliases.ts).
	return fontFamilyStack(family);
}
