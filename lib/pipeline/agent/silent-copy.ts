/**
 * Seed social-copy transcript from plannedSlides + CTA when Whisper is empty.
 */

import type { PlannedSlide } from "@/lib/video-template/types";

export function silentSlideshowTranscript(
	slides: Array<Pick<PlannedSlide, "heading" | "body" | "narration">> | undefined,
	ctaLine?: string,
): string {
	const parts: string[] = [];
	for (const slide of slides ?? []) {
		const heading = (slide.heading ?? "").trim();
		const spoken = (slide.narration ?? "").trim();
		const body = (slide.body ?? "").trim();
		if (heading) parts.push(heading);
		if (spoken && spoken !== heading) parts.push(spoken);
		else if (body) parts.push(body.replace(/\n+/g, ". "));
	}
	const cta = (ctaLine ?? "").trim();
	if (cta && !parts.some((p) => p.includes(cta))) parts.push(cta);
	return parts.join(". ").replace(/\s+/g, " ").trim();
}
