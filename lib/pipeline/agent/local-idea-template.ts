/**
 * A video idea (lib/pipeline/agent/local-doc-ideas.ts) as a slideshow
 * template, built in the browser the way the server builds a document
 * section's group (compose-group.ts → composeTemplateComponents): planned
 * slides → atomic scenes → compiled scenes → a template edit per size.
 *
 * Slides: a title slide (title + hook), one slide per point, and a closing
 * call-to-action slide when the pipeline has one. The values are baked into
 * the edit's merge defaults, so Generate renders it with no merge rows.
 *
 * An AI storyline idea is built as a slideshow of its scenes: generated video
 * scenes need an account's GPU workers, not this browser.
 *
 * Pure: services/local-doc-ideas.ts saves the edits and adds the groups.
 */

import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { compiledToEdit } from "@/lib/template/components/build-edit";
import { expandPlannedDeck } from "@/lib/template/components/expand-slideshow";
import { nearestComponentRatio } from "@/lib/template/components/nearest-ratio";
import { compileScenes } from "@/lib/template/components/recipes";
import type { PlannedSlide } from "@/lib/video-template/types";
import type { LocalDocIdea } from "./local-doc-ideas";

/** The sizes a new group gets when the pipeline has none yet. */
export const DEFAULT_IDEA_RATIOS = ["9:16"] as const;

/** The idea's slides, in order. */
export function ideaSlides(idea: Pick<LocalDocIdea, "title" | "hook" | "points" | "ctaLine">): PlannedSlide[] {
	const slides: PlannedSlide[] = [
		{ kind: "title", heading: idea.title, body: idea.hook, narration: idea.hook },
	];
	for (const point of idea.points) {
		slides.push({ kind: "content", heading: point, body: "", narration: point, layout: "centered" });
	}
	const cta = idea.ctaLine?.trim();
	if (cta) slides.push({ kind: "outro", heading: cta, body: cta, narration: cta });
	return slides;
}

export interface IdeaTemplate {
	ratio: string;
	name: string;
	edit: Record<string, unknown>;
	durationSec: number;
	slideCount: number;
}

/** "Hiring your first engineer (9:16)". */
export function ideaTemplateName(idea: Pick<LocalDocIdea, "title">, ratio: string): string {
	return `${idea.title.slice(0, 70)} (${ratio})`;
}

/** The idea as one template edit for one size. */
export function ideaTemplate(idea: LocalDocIdea, ratio: string): IdeaTemplate {
	const zone = nearestComponentRatio(ratio);
	const slides = ideaSlides(idea);
	const atomic = expandPlannedDeck(slides);
	const compiled = compileScenes(atomic, zone);
	const name = ideaTemplateName(idea, ratio);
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
