/**
 * Sound effects for a clip: a whoosh on every cut and a pop when a
 * name card lands. The files are tiny synthesized WAVs under public/sfx, so a
 * build never waits on a sound library, and the editor's own catalog
 * (`editor_add_sound`) remains the way to pick something richer. Pure.
 */

import type { SlidePlanItem } from "../template/components/slide-plan";
import { slideSeconds, type SlideNarration } from "../template/components/slide-plan";

export const SFX_LIBRARY = {
	whoosh: { path: "/sfx/whoosh.wav", durationSec: 0.45 },
	pop: { path: "/sfx/pop.wav", durationSec: 0.18 },
	// Motion-graphic defaults (lib/template/components/motion-sound.ts).
	riser: { path: "/sfx/riser.wav", durationSec: 1.2 },
	hit: { path: "/sfx/hit.wav", durationSec: 0.35 },
	tick: { path: "/sfx/tick.wav", durationSec: 0.6 },
	swish: { path: "/sfx/swish.wav", durationSec: 0.3 },
	click: { path: "/sfx/click.wav", durationSec: 0.08 },
	shimmer: { path: "/sfx/shimmer.wav", durationSec: 0.9 },
} as const;

export type SfxName = keyof typeof SFX_LIBRARY;

export interface SfxHit {
	url: string;
	start: number;
	duration: number;
	volume: number;
}

/** Absolute URL for a library sound, given the app origin the render fetches from. */
export function sfxUrl(name: SfxName, origin: string): string {
	return `${origin.replace(/\/+$/, "")}${SFX_LIBRARY[name].path}`;
}

/**
 * Hits for a storyboard: a whoosh at each cut after the first shot (centered
 * on the boundary, so it starts just before the new shot), and a pop where a
 * name card appears (its overlay start, or the shot start).
 */
export function sfxForSlides(
	slides: SlidePlanItem[],
	narration: SlideNarration,
	origin: string,
): SfxHit[] {
	const hits: SfxHit[] = [];
	let t = 0;
	slides.forEach((slide, index) => {
		if (index > 0) {
			hits.push({
				url: sfxUrl("whoosh", origin),
				start: Math.max(0, t - SFX_LIBRARY.whoosh.durationSec / 2),
				duration: SFX_LIBRARY.whoosh.durationSec,
				volume: 0.7,
			});
		}
		if (slide.format === "lower_third" && slide.title) {
			hits.push({
				url: sfxUrl("pop", origin),
				start: t + (slide.overlayAt?.startSec ?? 0) + 0.05,
				duration: SFX_LIBRARY.pop.durationSec,
				volume: 0.6,
			});
		}
		t += slideSeconds(slide, narration);
	});
	return hits.map((hit) => ({ ...hit, start: Math.round(hit.start * 100) / 100 }));
}
