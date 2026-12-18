/**
 * The site's design (lib/site/design.ts) for pages that cannot load the app's
 * stylesheet (lib/theme/standalone-page.ts: sign-in results, sign-in pop-ups,
 * consent pages) and for emails' buttons. Those pages write colours into
 * their HTML, so they get the values themselves, not CSS variables.
 *
 * Light pages take the whole palette, as the site's public pages do; dark ones
 * (and the app) take the accent and brand only. Pure.
 */

import { designColors, type SiteDesign, textOn } from "@/lib/site/design";
import { accentScale, brandColors } from "@/lib/site/design-scale";
import type { StandaloneColors, StandaloneSiteColors } from "@/lib/theme/standalone-page";

let last: { key: string; out: StandaloneSiteColors | null } | null = null;

export function standaloneSiteColors(design: SiteDesign | null | undefined): StandaloneSiteColors | null {
	const c = design?.colors;
	if (!c || !Object.values(c).some(Boolean)) return null;
	const key = JSON.stringify(c);
	if (last?.key === key) return last.out;

	const pub = designColors(design as SiteDesign);
	const light: Partial<StandaloneColors> = {};
	if (pub.page) light.page = pub.page;
	if (pub.surface) light.surface = pub.surface;
	if (pub.surfaceRaised) light.surfaceRaised = pub.surfaceRaised;
	if (pub.border) light.border = pub.border;
	if (pub.borderStrong) light.borderStrong = pub.borderStrong;
	if (pub.text) light.text = pub.text;
	if (pub.muted) light.muted = pub.muted;
	if (c.accent) {
		light.accent = c.accent;
		light.accentHover = pub.accentHover;
		light.onAccent = pub.onAccent;
	}
	if (pub.link) light.accentText = pub.link;

	const dark: Partial<StandaloneColors> = {};
	if (c.accent) {
		const scale = accentScale(c.accent, "dark").solid;
		dark.accent = scale[8];
		dark.accentHover = scale[9];
		dark.accentText = scale[10];
		dark.onAccent = textOn(scale[8]);
	}
	if (c.brand) {
		const lb = brandColors(c.brand, "light");
		const db = brandColors(c.brand, "dark");
		light.brand = lb.brand;
		light.onBrand = lb.contrast;
		dark.brand = db.brand;
		dark.onBrand = db.contrast;
	}
	const button = c.accent ? { background: c.accent, text: textOn(c.accent) } : null;
	const out = { light, dark, button };
	last = { key, out };
	return out;
}

