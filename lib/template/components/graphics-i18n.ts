/**
 * Which slots of a graphic kind hold words a viewer reads, so a translated
 * deck translates them too. Pure.
 *
 * Wiring note for the lead: the language route is `lib/mcp/language-route.ts`
 * (`routeLanguageToBrowser`) and the translation planner is
 * `lib/browser-ai/translate-models.ts` (`planTranslation`), used by the
 * `translate` tool in `lib/mcp/tools/ai-models.ts`. When a composed deck is
 * translated, walk every `AtomicScene` whose kind `isGraphicKind`, and every
 * `overlays[]` entry, and send `values[key]` for each key in
 * `graphicTextSlots(kind)` through the same call as the slide text; the
 * `__durationGiven`, option keys (mode, direction, shape, FOCUS) and media
 * slots stay as they are.
 */

import { getGraphicKind } from "./graphics-catalog";

/** Slot keys that carry words, on any kind that has them. */
export const GRAPHIC_TEXT_SLOT_KEYS: readonly string[] = [
	"TEXT",
	"LABELS",
	"ITEMS",
	"LABEL",
	"NAME",
	"ROLE",
	"TITLE",
	"QUOTE",
	"ATTRIBUTION",
	"STAT",
	"NUMBER",
	"EMOJI",
];

/** Slots that are text-typed but not language: URLs, SVG markup, emoji. */
const NOT_LANGUAGE = new Set(["URL", "SVG", "EMOJI", "NUMBER"]);

/**
 * The slot keys of a kind to translate, in catalog order. `STAT` is included
 * because its label-like suffix ("per month") reads as words; the digits are
 * left alone by any sane translator.
 */
export function graphicTextSlots(kind: string): string[] {
	const def = getGraphicKind(kind);
	if (!def) return [];
	return def.slots
		.filter((s) => s.type === "text" && !NOT_LANGUAGE.has(s.key))
		.map((s) => s.key);
}

/** True when a slot of a kind should go through translation. */
export function isGraphicTextSlot(kind: string, slotKey: string): boolean {
	return graphicTextSlots(kind).includes(slotKey);
}
