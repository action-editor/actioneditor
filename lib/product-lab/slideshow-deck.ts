/**
 * A slideshow stack item of an offer (a "60s how-to", a membership's welcome) as a deck and as a
 * template the editor opens, built with no server: the same road a pipeline's document idea takes
 * in a browser (lib/pipeline/agent/local-idea-template.ts): planned slides → atomic scenes →
 * compiled scenes → a template edit. The Product Lab panel saves it on the device for an offer
 * kept in the browser, where a guest's Generate renders it (services/guest-generate.ts).
 *
 * Slides: a title slide (the item's title and the offer's promise), one slide per outline section
 * with its first lines as on-screen points, and a closing slide naming the product. Each slide
 * carries its narration, so Narrate slides has something to say.
 *
 * Pure.
 */
import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { compiledToEdit } from "@/lib/template/components/build-edit";
import { expandPlannedDeck } from "@/lib/template/components/expand-slideshow";
import { nearestComponentRatio } from "@/lib/template/components/nearest-ratio";
import { compileScenes } from "@/lib/template/components/recipes";
import type { PlannedSlide } from "@/lib/video-template/types";
import type { ProductLabPlan, ProductLabStackItem } from "./types";

/** The frame a new device pipeline's slideshow gets: something a buyer watches, so landscape. */
export const SLIDESHOW_DEFAULT_RATIO = "16:9";
/** A short video: the outline's first sections, not all of a 30-day calendar. */
export const SLIDESHOW_MAX_SECTIONS = 6;
const MAX_POINTS = 3;
const MAX_POINT_CHARS = 70;
const MAX_NARRATION_CHARS = 320;

function clip(text: string, max: number): string {
	const t = text.replace(/\s+/g, " ").trim();
	if (t.length <= max) return t;
	const cut = t.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:.\s]+$/, "")}…`;
}

function points(body: string): string[] {
	return body
		.split(/\n|(?<=[.!?])\s+/)
		.map((s) => s.replace(/^[-*•\d.)\s]+/, "").trim())
		.filter(Boolean)
		.slice(0, MAX_POINTS)
		.map((s) => clip(s, MAX_POINT_CHARS));
}

/** The item's slides, in order. */
export function slideshowSlides(
	item: Pick<ProductLabStackItem, "title" | "brief">,
	plan: Pick<ProductLabPlan, "name" | "promise" | "outline"> | null,
): PlannedSlide[] {
	const title = item.title.trim() || plan?.name || "Slideshow";
	const opening = (plan?.promise || item.brief || "").trim();
	const slides: PlannedSlide[] = [
		{ kind: "title", heading: clip(title, 80), body: clip(opening, 140), narration: clip(opening || title, MAX_NARRATION_CHARS) },
	];
	const sections = (plan?.outline ?? []).filter((s) => s.title.trim() || s.body.trim()).slice(0, SLIDESHOW_MAX_SECTIONS);
	if (sections.length === 0 && item.brief.trim()) {
		// No outline: the brief's own sentences are the content.
		sections.push({ title: title, body: item.brief });
	}
	for (const section of sections) {
		const heading = clip(section.title.trim() || title, 60);
		const lines = points(section.body);
		slides.push({
			kind: "content",
			heading,
			body: lines.join("\n"),
			narration: clip(section.body.trim() || heading, MAX_NARRATION_CHARS),
			layout: "centered",
		});
	}
	const product = plan?.name?.trim();
	if (product) {
		const close = `Open ${product} and start with step one.`;
		slides.push({ kind: "outro", heading: clip(product, 60), body: close, narration: close });
	}
	return slides;
}

export interface SlideshowTemplate {
	ratio: string;
	name: string;
	edit: Record<string, unknown>;
	durationSec: number;
	slideCount: number;
}

/** "Morning reset — welcome (16:9)". */
export function slideshowTemplateName(item: Pick<ProductLabStackItem, "title">, ratio: string): string {
	return `${item.title.slice(0, 70) || "Slideshow"} (${ratio})`;
}

/** The item as one template edit for one size. */
export function slideshowTemplate(
	item: Pick<ProductLabStackItem, "title" | "brief">,
	plan: Pick<ProductLabPlan, "name" | "promise" | "outline"> | null,
	ratio: string = SLIDESHOW_DEFAULT_RATIO,
): SlideshowTemplate {
	const zone = nearestComponentRatio(ratio);
	const slides = slideshowSlides(item, plan);
	const compiled = compileScenes(expandPlannedDeck(slides), zone);
	const name = slideshowTemplateName(item, ratio);
	let edit = compiledToEdit(compiled.scenes, zone, name);
	try {
		const size = dimensionsForRatio(ratio, "1080p");
		const output = { ...((edit.output ?? {}) as Record<string, unknown>) };
		edit = { ...edit, output: { ...output, format: output.format ?? "mp4", size } };
	} catch {
		/* keep the compiled size */
	}
	return { ratio, name, edit, durationSec: compiled.totalDuration, slideCount: slides.length };
}
