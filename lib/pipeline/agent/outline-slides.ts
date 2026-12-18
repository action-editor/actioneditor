/**
 * Slideshow-only: hook-first plannedSlides + critic. Storyline skips this.
 */

import type { PlannedSlide } from "@/lib/video-template/types";
import {
	assignStillsToSlides,
	type StillCandidate,
} from "./apply-stills";
import {
	critiqueDeck,
	heuristicThreeLineDeck,
	type CritiqueSlide,
} from "./critique-deck";

export function bulletsFromBody(body: string): string[] {
	return body
		.split(/\n|(?<=[.!?])\s+/)
		.map((s) => s.replace(/^[-*•]\s+/, "").trim())
		.filter(Boolean)
		.slice(0, 4);
}

export function critiqueSlidesToPlanned(
	slides: CritiqueSlide[],
	opts?: { narrate?: boolean; images?: string[] },
): PlannedSlide[] {
	const planned = slides.map((s, i) => {
		const heading = s.heading || `Slide ${i + 1}`;
		const body = s.bullets.join("\n");
		const narration = opts?.narrate
			? (s.narration || s.bullets.join(". ") || heading)
			: heading;
		return {
			kind: s.kind === "cta" ? "outro" : s.kind === "title" ? "title" : "content",
			heading,
			body,
			narration,
		} as PlannedSlide;
	});
	const candidates: StillCandidate[] = (opts?.images ?? []).map((url) => ({ url }));
	return assignStillsToSlides(planned, candidates);
}

export function planAutoSlideshow(opts: {
	title: string;
	text: string;
	ctaLine: string;
	narrate?: boolean;
	images?: string[];
}): PlannedSlide[] {
	const source = `${opts.title}\n${opts.text}`.trim();
	const draft = heuristicThreeLineDeck(source, opts.ctaLine);
	if (draft[0] && opts.title && !/^(introduction|background)/i.test(opts.title)) {
		draft[0] = {
			...draft[0],
			heading: opts.title.split(/\s+/).slice(0, 6).join(" "),
		};
	}
	const criticized = critiqueDeck(draft, {
		source,
		ctaLine: opts.ctaLine,
		narrate: opts.narrate === true,
	});
	return critiqueSlidesToPlanned(criticized.value, {
		narrate: opts.narrate,
		images: opts.images,
	});
}
