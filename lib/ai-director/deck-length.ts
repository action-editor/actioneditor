/**
 * Deterministic deck fixes that need no model: trim narration to the target
 * length, make sure a deck ends on a call to action, and lay out slides from
 * plain text when the writer's outline call fails.
 */

import type { PlannedSlide } from "../video-template/types";
import { heuristicDeckFromSource } from "../template/components/expand-slideshow";
import { type SlideNarration, type SlidePlanItem, slideSeconds } from "../template/components/slide-plan";
import { estimateSpeechSeconds } from "../template/components/speech-timing";

/** Seconds the deck plays, measured where a line was heard, estimated elsewhere. */
export function deckSeconds(slides: SlidePlanItem[], narration: SlideNarration): number {
	return slides.reduce((sum, slide) => sum + slideSeconds(slide, narration), 0);
}

function sentences(text: string): string[] {
	return text
		.split(/(?<=[.!?])\s+/)
		.map((s) => s.trim())
		.filter(Boolean);
}

/**
 * Bring a deck inside the target by shortening the longest spoken scripts a
 * sentence at a time, never below one sentence and never dropping a slide.
 * Returns the trimmed slides and how many seconds came off.
 */
export function trimDeckToTarget(
	slides: SlidePlanItem[],
	narration: SlideNarration,
	targetSeconds: number,
	tolerance = 0.12,
): { slides: SlidePlanItem[]; removedSeconds: number; changed: number[] } {
	if (narration.mode !== "explain") return { slides, removedSeconds: 0, changed: [] };
	const limit = targetSeconds * (1 + tolerance);
	const next = slides.map((s) => ({ ...s }));
	const changed = new Set<number>();
	let total = deckSeconds(next, narration);
	const before = total;
	let guard = 0;
	while (total > limit && guard++ < 60) {
		// The slide with the longest script loses its last sentence.
		let pick = -1;
		let longest = 0;
		next.forEach((slide, i) => {
			const parts = sentences(slide.spoken ?? "");
			if (parts.length < 2) return;
			const sec = estimateSpeechSeconds(slide.spoken ?? "");
			if (sec > longest) {
				longest = sec;
				pick = i;
			}
		});
		if (pick === -1) break;
		const parts = sentences(next[pick].spoken ?? "");
		next[pick].spoken = parts.slice(0, -1).join(" ");
		next[pick].spokenSec = undefined;
		changed.add(pick);
		total = deckSeconds(next, narration);
	}
	return { slides: next, removedSeconds: Math.max(0, Math.round(before - total)), changed: [...changed] };
}

type PlanLength = { targetSeconds: number; estimatedSeconds: number };

/** The seconds of a plan that are built: one whose script takes longer than was asked for is cut to that. */
const builtSeconds = (plan: PlanLength): number => Math.min(plan.targetSeconds, plan.estimatedSeconds);

/**
 * The length a plan is kept to with `more` seconds in it. Kept to its old one,
 * Build would cut what the voice says on the other slides. They go on top of
 * what is built and not of the whole script, or a slide more would turn the
 * twenty seconds somebody asked for into a minute.
 */
export function longerTarget(plan: PlanLength, more: number): number {
	return Math.max(plan.targetSeconds, Math.round(builtSeconds(plan) + more));
}

/** One more slide at the end of the plan on its card: empty, and the plan as much longer as its slides are on average. */
export function withNewSlide(plan: PlanLength & { slides: SlidePlanItem[] }): { slides: SlidePlanItem[]; targetSeconds: number } {
	return {
		slides: [...plan.slides, { format: "bullets", title: "", lines: [] }],
		targetSeconds: longerTarget(plan, builtSeconds(plan) / Math.max(1, plan.slides.length)),
	};
}

/** A deck ends on a call to action; add one when the writer left it out. */
const CTA_WORDS =
	/\b(follow|subscribe|link in bio|sign ?up|join|try|free trial|visit|learn more|get started|start (now|your)|download|comment|claim|book a|shop|buy|register|apply now)\b/i;
const VIDEO_SLIDE = new Set(["clip", "lower_third", "video", "ai_video", "text_and_video", "video_and_image"]);

export function ensureCtaSlide(slides: SlidePlanItem[], cta?: string): SlidePlanItem[] {
	if (slides.length === 0 || slides.some((s) => s.format === "cta")) return slides;
	const last = slides[slides.length - 1];
	// A closing slide that already reads like an ask becomes the CTA card,
	// whatever format the review gave it.
	if (
		!VIDEO_SLIDE.has(last.format) &&
		CTA_WORDS.test(`${last.title} ${last.lines.join(" ")} ${last.spoken ?? ""}`)
	) {
		return [...slides.slice(0, -1), { ...last, format: "cta", ...(cta ? { cta } : {}) }];
	}
	// Otherwise the deck gets a closing ask with words on it, so the card is
	// never blocked on an empty slide.
	const ask = cta || "Get started today";
	return [
		...slides,
		{ format: "cta", title: ask, lines: [ask], spoken: `${ask}.`, ...(cta ? { cta } : {}) },
	];
}

function plannedToSlide(slide: PlannedSlide, index: number, total: number): SlidePlanItem {
	const lines = sentences(slide.body).slice(0, 4).map((s) => s.slice(0, 90));
	const format: SlidePlanItem["format"] =
		slide.kind === "title" || (index === 0 && total > 1) ? "title" : slide.kind === "outro" ? "cta" : lines.length > 1 ? "bullets" : "title_body";
	return {
		format,
		title: slide.heading.slice(0, 80),
		lines: format === "title" ? lines.slice(0, 1) : lines,
		spoken: slide.narration || slide.body,
		...(slide.imageUrl ? { imageFrom: "source", mediaUrl: slide.imageUrl } : {}),
	};
}

/** Slides laid out by rules from the source text, when no model wrote an outline. */
export function heuristicSlidesFromText(text: string, count: number): SlidePlanItem[] {
	const planned = heuristicDeckFromSource(text, { slideCount: Math.max(3, Math.min(12, count)) });
	return planned.map((slide, i) => plannedToSlide(slide, i, planned.length));
}
