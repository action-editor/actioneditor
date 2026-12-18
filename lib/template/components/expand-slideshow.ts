/**
 * Expand a slideshow component into atomic catalog scenes.
 */

import { getKind } from "./catalog";
import type {
	PlannedSlide,
	VideoTemplateSettings,
} from "@/lib/video-template/types";
import { DEFAULT_VIDEO_TEMPLATE_SETTINGS } from "@/lib/video-template/types";
import type { AtomicScene, ComposeScene, ComponentRatio } from "./types";

const LAYOUT_TO_KIND: Record<string, string> = {
	title: "title",
	outro: "cta",
	centered: "title_body",
	"text-top-image-bottom": "split_media_end",
	"image-top-text-bottom": "split_media_start",
	"text-left-svg-right": "split_media_end",
	"svg-left-text-right": "split_media_start",
	"svg-top-text-bottom": "media_frame",
};

export function layoutToKind(layout?: string, slideKind?: string): string {
	if (slideKind === "title") return "title";
	if (slideKind === "outro") return "cta";
	if (layout && LAYOUT_TO_KIND[layout]) return LAYOUT_TO_KIND[layout];
	return "title_bullets";
}

export function plannedSlideToScene(slide: PlannedSlide): AtomicScene {
	const kind = layoutToKind(slide.layout, slide.kind);
	const values: Record<string, string | string[]> = {};
	if (kind === "title") {
		values.TITLE = slide.heading;
		values.SUBTITLE = slide.body;
	} else if (kind === "cta") {
		values.TITLE = slide.heading;
		values.CTA = slide.body || "Thanks";
		values.BODY = slide.body;
	} else if (kind === "quote") {
		values.QUOTE = slide.heading;
		values.ATTRIBUTION = slide.body;
	} else {
		values.TITLE = slide.heading;
		values.BODY = slide.body;
		if (slide.imageUrl) values.MEDIA = slide.imageUrl;
	}
	return { kind, values };
}

export function shouldSkipInnerChrome(
	neighbors: { prevRole?: string; nextRole?: string },
	expand?: ComposeScene["expand"],
): { skipTitle: boolean; skipOutro: boolean } {
	const skipTitle =
		expand?.includeTitleSlide === false ||
		(expand?.includeTitleSlide !== true && neighbors.prevRole === "title");
	const skipOutro =
		expand?.includeOutroSlide === false ||
		(expand?.includeOutroSlide !== true &&
			(neighbors.nextRole === "outro" || neighbors.nextRole === "title"));
	return { skipTitle, skipOutro };
}

export function filterPlannedDeck(
	slides: PlannedSlide[],
	neighbors: { prevRole?: string; nextRole?: string } = {},
	expand?: ComposeScene["expand"],
): PlannedSlide[] {
	const { skipTitle, skipOutro } = shouldSkipInnerChrome(neighbors, expand);
	return slides.filter((slide) => {
		if (slide.kind === "title" && skipTitle) return false;
		if (slide.kind === "outro" && skipOutro) return false;
		return true;
	});
}

export function expandPlannedDeck(
	slides: PlannedSlide[],
	neighbors: { prevRole?: string; nextRole?: string } = {},
	expand?: ComposeScene["expand"],
): AtomicScene[] {
	return filterPlannedDeck(slides, neighbors, expand).map(plannedSlideToScene);
}

function neighborRole(scene: ComposeScene | undefined): string | undefined {
	if (!scene) return undefined;
	return getKind(scene.kind)?.role;
}

/** Heuristic deck when planDeck is unavailable (no LLM). */
export function heuristicDeckFromSource(
	source: string,
	opts?: { slideCount?: number; images?: string[] },
): PlannedSlide[] {
	const n = Math.max(1, Math.min(12, opts?.slideCount ?? 5));
	const chunks = source
		.split(/\n{2,}|(?<=\.)\s+/)
		.map((s) => s.trim())
		.filter((s) => s.length > 20);
	const slides: PlannedSlide[] = [];
	for (let i = 0; i < n; i++) {
		const body = chunks[i] ?? chunks[0] ?? source.slice(0, 280);
		const heading = body.split(/[.!?]/)[0]?.slice(0, 80) || `Slide ${i + 1}`;
		slides.push({
			kind: "content",
			heading,
			body: body.slice(0, 400),
			narration: body.slice(0, 400),
			imageUrl: opts?.images?.[i],
			layout: opts?.images?.[i] ? "image-top-text-bottom" : "centered",
		});
	}
	return slides;
}

export async function expandSlideshowScene(
	scene: ComposeScene,
	index: number,
	all: ComposeScene[],
	_ratio: ComponentRatio,
): Promise<AtomicScene[]> {
	const prevRole = neighborRole(all[index - 1]);
	const nextRole = neighborRole(all[index + 1]);
	const neighbors = { prevRole, nextRole };
	const source = String(scene.values.SOURCE ?? "");
	const images = Array.isArray(scene.values.MEDIA)
		? scene.values.MEDIA.map(String)
		: scene.values.MEDIA
			? [String(scene.values.MEDIA)]
			: [];

	let planned: PlannedSlide[] = [];
	if (scene.expand?.plannedSlides?.length) {
		planned = scene.expand.plannedSlides;
	} else if (scene.expand?.heuristicOnly) {
		planned = heuristicDeckFromSource(source, {
			slideCount: scene.expand?.slideCount,
			images,
		});
	} else
		try {
			const { planDeck } = await import("@/lib/video-template/deck-planner");
			const settings: VideoTemplateSettings = {
				...DEFAULT_VIDEO_TEMPLATE_SETTINGS,
				slideCount: scene.expand?.slideCount ?? 5,
				includeTitleSlide: scene.expand?.includeTitleSlide === true,
				includeOutroSlide: scene.expand?.includeOutroSlide === true,
				narrationEnabled: scene.expand?.narrationEnabled ?? false,
				tone:
					(scene.expand?.tone as VideoTemplateSettings["tone"]) ?? "default",
				verbosity:
					(scene.expand?.verbosity as VideoTemplateSettings["verbosity"]) ??
					"standard",
			};
			planned = await planDeck({
				content: {
					topic: source.slice(0, 120) || "Deck",
					textBlocks: [source],
					images: images.map((url, i) => ({ url, name: `img-${i}` })),
				},
				settings,
			});
		} catch {
			planned = heuristicDeckFromSource(source, {
				slideCount: scene.expand?.slideCount,
				images,
			});
		}
	if (planned.length === 0) {
		planned = heuristicDeckFromSource(source, {
			slideCount: scene.expand?.slideCount,
			images,
		});
	}
	return expandPlannedDeck(planned, neighbors, scene.expand);
}

export async function flattenScenes(
	scenes: ComposeScene[],
	ratio: ComponentRatio,
): Promise<AtomicScene[]> {
	const out: AtomicScene[] = [];
	for (let i = 0; i < scenes.length; i++) {
		const scene = scenes[i];
		const kind = getKind(scene.kind);
		if (kind?.role === "expander") {
			const kids = await expandSlideshowScene(scene, i, scenes, ratio);
			out.push(...kids);
		} else {
			out.push(scene);
		}
	}
	return out;
}
