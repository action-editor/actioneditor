import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { FONT_CATEGORIES } from "@/lib/fonts/categories";
import { fontCategories, listRegisteredFonts, offeredFontCategories, onFontPacksChanged } from "@/lib/fonts/font-packs";
import type { CustomFont } from "@/lib/fonts/web-fonts";
import { type RenderAnywhere, renderAnywhere, renderAnywhereNow } from "@/packages/actioneditor-editor/services/plugins/render-anywhere";

/**
 * The font picker's categories, built in and registered (font-packs.ts), kept
 * current as packs come and go. The server render shows the built-in ones.
 * A font picker reads this, not FONT_CATEGORIES, or a registered family is
 * missing from it.
 *
 * On a site whose owner asks that everything render anywhere
 * (services/plugins/render-anywhere.ts), a registered font no other renderer
 * could fetch is not offered: it is left out with no message, like a clip
 * kind that site does not allow. `templateFonts` is the open template's
 * `timeline.fonts`, for a picker that has them: a file the template brings
 * for the family keeps it on offer. The site is asked only when a pack is
 * registered.
 */
export function useFontCategories(templateFonts?: ReadonlyArray<CustomFont> | null): Record<string, string[]> {
	const all = useSyncExternalStore(onFontPacksChanged, fontCategories, () => FONT_CATEGORIES);
	const [rule, setRule] = useState<RenderAnywhere | null>(renderAnywhereNow);
	// `all` changes when a pack does, which is when the answer starts to matter.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `all` is the signal that the packs changed.
	useEffect(() => {
		if (listRegisteredFonts().length === 0) return;
		let live = true;
		void renderAnywhere().then((value) => {
			if (live) setRule(value);
		});
		return () => {
			live = false;
		};
	}, [all]);
	return useMemo(() => offeredFontCategories(all, templateFonts, rule), [all, templateFonts, rule]);
}
