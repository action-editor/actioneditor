/**
 * What the social copy of a video nobody speaks in is written from when its
 * clip idea says nothing either: the words on the slides it was made from.
 *
 * Pure: the server's text job and a page's own one both ask it.
 */

import { groupForQueueItem } from "@/lib/clip/copy-context";
import { type GroundingChoice, MIN_GROUNDING_WORDS } from "@/lib/social/copy-text";
import type { PlannedSlide } from "@/lib/video-template/types";
import { plannedSlidesFromGroup } from "./planned-slides";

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
	// A call to action is not what a video is about. On its own it came out as
	// "Short Clip With a Quick Call to Follow for More Videos" (2026-12-26).
	if (parts.length === 0) return "";
	const cta = (ctaLine ?? "").trim();
	if (cta && !parts.some((p) => p.includes(cta))) parts.push(cta);
	return parts.join(". ").replace(/\s+/g, " ").trim();
}

/** The slides of the video template this queue item was made with, or null when it has none. */
export function slidesGrounding(
	social: Record<string, unknown>,
	groups: Parameters<typeof groupForQueueItem>[1],
	ctaLine?: string,
): GroundingChoice | null {
	const group = groupForQueueItem(social, groups);
	const slides = group ? plannedSlidesFromGroup(group as Parameters<typeof plannedSlidesFromGroup>[0]) : [];
	const text = silentSlideshowTranscript(slides, ctaLine);
	if (!text) return null;
	const words = silentSlideshowTranscript(slides).split(/\s+/).length;
	return {
		text,
		basis: "idea",
		lowConfidence: words < MIN_GROUNDING_WORDS,
		note: "No transcript for this clip; the copy was written from the words on its slides.",
	};
}
