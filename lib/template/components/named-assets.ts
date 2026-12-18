/**
 * Named assets in a storyboard. A `visual` line names what it shows in
 * brackets — "[Coin 1] and [Coin 2] fall into [the pool]" — and every slide
 * that names the same thing shows the same picture: it is generated once, on
 * the first slide that names it, and later slides reference the attached
 * copy by index. "[Coin 1, glowing]" is a variant: a new asset of its own,
 * prompted from the base one. Pure.
 */

import type { MediaValue } from "./media-value";
import { parseBracketedNames } from "./parse-slots";

export interface NamedAssetPlan {
	name: string;
	/** Zero-based index of the first slide that names it. */
	firstSlide: number;
	prompt: string;
	removeBackground: boolean;
	/** The base asset a variant ("Coin 1, glowing") builds on. */
	variantOf?: string;
	/** Every slide that names it, in order (the first one included). */
	slides: number[];
}

export interface SlideWithVisual {
	visual?: string;
	imagePrompt?: string;
	title?: string;
}

/** Bracketed names in a `visual` line, in order, each once. */
export function extractAssetNames(visual: string | undefined): string[] {
	return parseBracketedNames(visual);
}

/**
 * The one bracketed name a visual line is a picture of, or null when it names
 * none or several (a composition of two names is its own picture).
 */
export function singleAssetName(visual: string | undefined): string | null {
	const names = extractAssetNames(visual);
	return names.length === 1 ? names[0] : null;
}

/** Names compare without case, spacing or punctuation differences. */
export function normalizeAssetName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/** "Coin 1, glowing" → base "Coin 1" and the variant note "glowing". */
export function splitVariant(name: string): { base: string; variant?: string } {
	const m = name.match(/^(.*?)\s*,\s*(.+)$/);
	if (!m) return { base: name.trim() };
	const base = m[1].trim();
	const variant = m[2].trim();
	return base && variant ? { base, variant } : { base: name.trim() };
}

/** A merge key per asset: ASSET_COIN_1, or DECK_ASSET_COIN_1 inside a named deck. */
export function assetKey(deckId: string | null | undefined, name: string): string {
	const slug = name
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	const deck = String(deckId ?? "")
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return deck ? `${deck}_ASSET_${slug}` : `ASSET_${slug}`;
}

/** Backdrops and places keep their background; props and characters are cut out. */
function cutsOut(name: string): boolean {
	const n = normalizeAssetName(name);
	return !/^(the )?(background|backdrop|scene|setting|room|sky|pool|sea|ocean|city|street|landscape|field|forest|beach|wall|floor|table)$/.test(n);
}

function promptFor(name: string, variantOf: string | undefined, visual: string | undefined): string {
	const context = (visual ?? "").replace(/\[([^\]]+)\]/g, "$1").replace(/\s+/g, " ").trim();
	const subject = variantOf ? `${variantOf} (${splitVariant(name).variant ?? name})` : name;
	const rest = context && normalizeAssetName(context) !== normalizeAssetName(name) ? `, from the shot: ${context}` : "";
	return `${subject}${rest}`.slice(0, 400);
}

/**
 * The assets a deck needs, each once, with the slide that first names it. A
 * variant is its own entry carrying `variantOf`.
 */
export function planNamedAssets(slides: readonly SlideWithVisual[]): NamedAssetPlan[] {
	const byKey = new Map<string, NamedAssetPlan>();
	slides.forEach((slide, index) => {
		for (const name of extractAssetNames(slide.visual)) {
			const key = normalizeAssetName(name);
			if (!key) continue;
			const existing = byKey.get(key);
			if (existing) {
				if (!existing.slides.includes(index)) existing.slides.push(index);
				continue;
			}
			const { base, variant } = splitVariant(name);
			const variantOf = variant && byKey.has(normalizeAssetName(base)) ? byKey.get(normalizeAssetName(base))?.name : undefined;
			byKey.set(key, {
				name,
				firstSlide: index,
				prompt: promptFor(name, variantOf, slide.visual),
				removeBackground: cutsOut(base),
				...(variantOf ? { variantOf } : {}),
				slides: [index],
			});
		}
	});
	return [...byKey.values()];
}

export type SlideAssetRefs = Record<string, MediaValue>;

/**
 * Per slide, the media value each named asset resolves to: the first slide
 * that names an asset generates it (`ai_image`), later slides attach it by
 * index once a URL exists. `generated` maps asset name → URL; an asset with
 * no URL yet stays `ai_image` everywhere, with its name, so `resolveMediaValue`
 * fills every slide the moment the job reports done.
 */
export function attachGeneratedAssets(
	slides: readonly SlideWithVisual[],
	generated: Map<string, string> | Record<string, string>,
): { attached: string[]; refs: SlideAssetRefs[]; plan: NamedAssetPlan[] } {
	const plan = planNamedAssets(slides);
	const urls = generated instanceof Map ? generated : new Map(Object.entries(generated));
	const lookup = new Map<string, string>();
	for (const [name, url] of urls) if (url) lookup.set(normalizeAssetName(name), url);
	const attached: string[] = [];
	const indexOf = new Map<string, number>();
	for (const asset of plan) {
		const url = lookup.get(normalizeAssetName(asset.name));
		if (!url) continue;
		indexOf.set(asset.name, attached.length);
		attached.push(url);
	}
	const refs: SlideAssetRefs[] = slides.map(() => ({}));
	for (const asset of plan) {
		const index = indexOf.get(asset.name);
		for (const slideIndex of asset.slides) {
			refs[slideIndex][asset.name] =
				index != null
					? { from: "attached", index }
					: { from: "ai_image", prompt: asset.prompt, name: asset.name, removeBackground: asset.removeBackground };
		}
	}
	return { attached, refs, plan };
}
