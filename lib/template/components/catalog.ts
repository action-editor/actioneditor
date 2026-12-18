/**
 * Builtin kind definitions + per-ratio zone catalogs.
 */

import { dimensionsForRatio } from "@/lib/mcp/video-format";
import type {
	ComponentRatio,
	KindDef,
	KindMotion,
	RecipeOption,
	RecipeSpec,
	ZoneMap,
	ZoneRect,
} from "./types";
import { getGraphicKind } from "./graphics-catalog";
import { COMPONENT_RATIOS } from "./types";

const TEXT_SEQUENCE: RecipeSpec = {
	recipe: "sequence_lines",
	secondsPerItem: 2,
	enter: "slide-left",
	inDuration: 0.5,
	stack: "accumulate",
};

const TEXT_ONCE: RecipeSpec = {
	recipe: "all_at_once",
	enter: "fade",
	inDuration: 0.5,
};

const MEDIA_HOLD: RecipeSpec = { recipe: "hold", enter: "fade" };
const MEDIA_CONTAIN: RecipeSpec = {
	recipe: "contain",
	barFill: "black",
	verticalAlign: 0.5,
};
const MEDIA_COVER: RecipeSpec = { recipe: "cover" };
const MEDIA_XFADE: RecipeSpec = {
	recipe: "crossfade",
	secondsPerItem: 3,
	enter: "fade",
};

const TEXT_OPTIONS: RecipeOption[] = [
	{
		id: "all_at_once",
		when: "titles and short labels",
		params: { enter: "fade" },
	},
	{
		id: "stagger_lines",
		when: "fast line build, not a pause per bullet",
		params: { enter: "slide-up" },
	},
	{
		id: "sequence_lines",
		when: "3–6 bullets; wait ~2s per line",
		params: { secondsPerItem: 2, enter: "slide-left", stack: "accumulate" },
	},
	{
		id: "alternate_lr",
		when: "kinetic bullets left then right",
		params: { secondsPerItem: 2, stack: "accumulate" },
	},
	{
		id: "with_speech",
		when: "narration on; wait for each line to be spoken",
		params: { stack: "accumulate" },
	},
];

const MEDIA_OPTIONS: RecipeOption[] = [
	{ id: "hold", when: "single still or clip" },
	{ id: "ken_burns", when: "one photo that should feel alive" },
	{ id: "sequence", when: "3–8 photos in one zone" },
	{ id: "crossfade", when: "photo slideshow" },
	{ id: "alternate_push", when: "left, then right, then fade" },
	{ id: "cover", when: "matching-ratio footage, crop-to-fill" },
	{ id: "contain", when: "mismatched ratio, letterbox/pillarbox" },
];

function motion(
	defaults: Record<string, RecipeSpec>,
	options: RecipeOption[],
): KindMotion {
	return { defaults, options };
}

export const KIND_DEFS: KindDef[] = [
	{
		slug: "title",
		name: "Title",
		description: "Opening card: large title and optional subtitle.",
		role: "title",
		slots: [
			{
				key: "TITLE",
				type: "text",
				required: true,
				maxLength: 80,
				hint: "Headline",
			},
			{ key: "SUBTITLE", type: "text", required: false, maxLength: 120 },
		],
		background: { color: "#0a0a0a" },
		motion: motion({ TITLE: TEXT_ONCE, SUBTITLE: TEXT_ONCE }, TEXT_OPTIONS),
		tags: ["open"],
		sortOrder: 10,
		isBuiltin: true,
	},
	{
		slug: "section",
		name: "Section",
		description: "Chapter break — one title.",
		role: "section",
		slots: [{ key: "TITLE", type: "text", required: true, maxLength: 60 }],
		background: { color: "#0a0a0a" },
		motion: motion({ TITLE: TEXT_ONCE }, TEXT_OPTIONS),
		tags: ["break"],
		sortOrder: 20,
		isBuiltin: true,
	},
	{
		slug: "title_body",
		name: "Title and paragraph",
		description: "Title with a paragraph of body copy.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "BODY", type: "text", required: true, maxLength: 400 },
		],
		background: { color: "#0a0a0a" },
		motion: motion({ TITLE: TEXT_ONCE, BODY: TEXT_ONCE }, TEXT_OPTIONS),
		tags: ["text"],
		sortOrder: 30,
		isBuiltin: true,
	},
	{
		slug: "title_bullets",
		name: "Title and bullets",
		description:
			"Title plus a bulleted list. Default: one line every 2s, lines stay on.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{
				key: "BODY",
				type: "text",
				required: true,
				multi: true,
				hint: "Newline or markdown bullets",
			},
		],
		background: { color: "#0a0a0a" },
		motion: motion({ TITLE: TEXT_ONCE, BODY: TEXT_SEQUENCE }, TEXT_OPTIONS),
		tags: ["text", "list"],
		sortOrder: 40,
		isBuiltin: true,
	},
	{
		slug: "split_media_start",
		name: "Media then copy",
		description:
			"Media first (top on portrait, left on landscape), then title and body.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "MEDIA", type: "media", required: true },
			{ key: "BODY", type: "text", required: false, multi: true },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{ TITLE: TEXT_ONCE, BODY: TEXT_SEQUENCE, MEDIA: MEDIA_HOLD },
			[...TEXT_OPTIONS, ...MEDIA_OPTIONS],
		),
		tags: ["split", "media"],
		sortOrder: 50,
		isBuiltin: true,
	},
	{
		slug: "split_media_end",
		name: "Copy then media",
		description:
			"Title and body first, then media (bottom on portrait, right on landscape).",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "BODY", type: "text", required: false, multi: true },
			{ key: "MEDIA", type: "media", required: true },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{ TITLE: TEXT_ONCE, BODY: TEXT_SEQUENCE, MEDIA: MEDIA_HOLD },
			[...TEXT_OPTIONS, ...MEDIA_OPTIONS],
		),
		tags: ["split", "media"],
		sortOrder: 60,
		isBuiltin: true,
	},
	{
		slug: "split_video_end",
		name: "Copy then video",
		description:
			"Title and body first, then a playing clip (bottom on portrait, right on landscape).",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "BODY", type: "text", required: false, multi: true },
			{ key: "CLIP_SRC", type: "video", required: true },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{ TITLE: TEXT_ONCE, BODY: TEXT_SEQUENCE, CLIP_SRC: MEDIA_HOLD },
			[...TEXT_OPTIONS, ...MEDIA_OPTIONS],
		),
		tags: ["split", "footage"],
		sortOrder: 61,
		isBuiltin: true,
	},
	{
		slug: "video_and_image",
		name: "Video beside a photo",
		description:
			"A playing clip next to a still (stacked on portrait, side by side on landscape), with a title.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: false, maxLength: 80 },
			{ key: "CLIP_SRC", type: "video", required: true },
			{ key: "MEDIA", type: "media", required: true },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{ TITLE: TEXT_ONCE, CLIP_SRC: MEDIA_HOLD, MEDIA: MEDIA_HOLD },
			[...TEXT_OPTIONS, ...MEDIA_OPTIONS],
		),
		tags: ["split", "footage", "media"],
		sortOrder: 62,
		isBuiltin: true,
	},
	{
		slug: "media_frame",
		name: "Title and media",
		description: "Title with a large still or video.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "MEDIA", type: "media", required: true, multi: true },
		],
		background: { color: "#0a0a0a" },
		motion: motion({ TITLE: TEXT_ONCE, MEDIA: MEDIA_HOLD }, MEDIA_OPTIONS),
		tags: ["media"],
		sortOrder: 70,
		isBuiltin: true,
	},
	{
		slug: "full_bleed",
		name: "Full-bleed media",
		description: "Media fills the frame with a title overlay.",
		role: "content",
		slots: [
			{ key: "MEDIA", type: "media", required: true },
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
		],
		background: { color: "#000000" },
		motion: motion({ TITLE: TEXT_ONCE, MEDIA: MEDIA_COVER }, MEDIA_OPTIONS),
		tags: ["media"],
		sortOrder: 80,
		isBuiltin: true,
	},
	{
		slug: "media_sequence",
		name: "Media sequence",
		description: "Full-frame still slideshow (crossfade by default).",
		role: "content",
		slots: [{ key: "MEDIA", type: "media", required: true, multi: true }],
		background: { color: "#000000" },
		motion: motion({ MEDIA: MEDIA_XFADE }, MEDIA_OPTIONS),
		tags: ["media", "slideshow"],
		sortOrder: 90,
		isBuiltin: true,
	},
	{
		slug: "media_sequence_title",
		name: "Titled media sequence",
		description: "Title plus a still reel.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "MEDIA", type: "media", required: true, multi: true },
		],
		background: { color: "#000000" },
		motion: motion({ TITLE: TEXT_ONCE, MEDIA: MEDIA_XFADE }, [
			...TEXT_OPTIONS,
			...MEDIA_OPTIONS,
		]),
		tags: ["media", "slideshow"],
		sortOrder: 100,
		isBuiltin: true,
	},
	{
		slug: "two_column",
		name: "Two columns",
		description: "Title plus left and right body columns.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "BODY_LEFT", type: "text", required: true, multi: true },
			{ key: "BODY_RIGHT", type: "text", required: true, multi: true },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{ TITLE: TEXT_ONCE, BODY_LEFT: TEXT_SEQUENCE, BODY_RIGHT: TEXT_SEQUENCE },
			TEXT_OPTIONS,
		),
		tags: ["text", "compare"],
		sortOrder: 110,
		isBuiltin: true,
	},
	{
		slug: "quote",
		name: "Quote",
		description: "Large quote with delayed attribution.",
		role: "content",
		slots: [
			{ key: "QUOTE", type: "text", required: true, maxLength: 240 },
			{ key: "ATTRIBUTION", type: "text", required: false, maxLength: 80 },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{
				QUOTE: TEXT_ONCE,
				ATTRIBUTION: {
					recipe: "all_at_once",
					enter: "slide-up",
					inDuration: 0.5,
				},
			},
			TEXT_OPTIONS,
		),
		tags: ["quote"],
		sortOrder: 120,
		isBuiltin: true,
	},
	{
		slug: "stat",
		name: "Stat",
		description: "Big number, label, and context.",
		role: "content",
		slots: [
			{ key: "STAT", type: "text", required: true, maxLength: 24 },
			{ key: "LABEL", type: "text", required: false, maxLength: 40 },
			{ key: "CONTEXT", type: "text", required: false, maxLength: 160 },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{ STAT: TEXT_ONCE, LABEL: TEXT_ONCE, CONTEXT: TEXT_ONCE },
			TEXT_OPTIONS,
		),
		tags: ["stat"],
		sortOrder: 130,
		isBuiltin: true,
	},
	{
		slug: "three_up",
		name: "Three cards",
		description: "Title plus three cards that stagger in left to right.",
		role: "content",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "ITEM_1", type: "text", required: true, maxLength: 80 },
			{ key: "ITEM_2", type: "text", required: true, maxLength: 80 },
			{ key: "ITEM_3", type: "text", required: true, maxLength: 80 },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{
				TITLE: TEXT_ONCE,
				ITEM_1: { recipe: "all_at_once", enter: "pop", inDuration: 0.4 },
				ITEM_2: { recipe: "all_at_once", enter: "pop", inDuration: 0.4 },
				ITEM_3: { recipe: "all_at_once", enter: "pop", inDuration: 0.4 },
			},
			TEXT_OPTIONS,
		),
		tags: ["cards"],
		sortOrder: 140,
		isBuiltin: true,
	},
	{
		slug: "cta",
		name: "Call to action",
		description: "Closing card with title, body, and CTA line.",
		role: "outro",
		slots: [
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "BODY", type: "text", required: false, maxLength: 160 },
			{ key: "CTA", type: "text", required: true, maxLength: 80 },
		],
		background: { color: "#0a0a0a" },
		motion: motion(
			{ TITLE: TEXT_ONCE, BODY: TEXT_ONCE, CTA: TEXT_ONCE },
			TEXT_OPTIONS,
		),
		tags: ["close"],
		sortOrder: 150,
		isBuiltin: true,
	},
	{
		slug: "footage",
		name: "Footage",
		description: "Full-bleed clip, crop-to-fill.",
		role: "footage",
		slots: [{ key: "CLIP_SRC", type: "video", required: true }],
		background: { color: "#000000" },
		motion: motion({ CLIP_SRC: MEDIA_COVER }, MEDIA_OPTIONS),
		tags: ["footage"],
		sortOrder: 160,
		isBuiltin: true,
	},
	{
		slug: "footage_title",
		name: "Footage with title",
		description: "Full-bleed clip with a title overlay.",
		role: "footage",
		slots: [
			{ key: "CLIP_SRC", type: "video", required: true },
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
		],
		background: { color: "#000000" },
		motion: motion({ CLIP_SRC: MEDIA_COVER, TITLE: TEXT_ONCE }, [
			...TEXT_OPTIONS,
			...MEDIA_OPTIONS,
		]),
		tags: ["footage"],
		sortOrder: 170,
		isBuiltin: true,
	},
	{
		slug: "footage_lower_third",
		name: "Footage lower third",
		description: "Full-bleed clip with name/title over the lower third.",
		role: "footage",
		slots: [
			{ key: "CLIP_SRC", type: "video", required: true },
			{ key: "TITLE", type: "text", required: true, maxLength: 80 },
			{ key: "BODY", type: "text", required: false, maxLength: 80 },
		],
		background: { color: "#000000" },
		motion: motion(
			{ CLIP_SRC: MEDIA_COVER, TITLE: TEXT_ONCE, BODY: TEXT_ONCE },
			[...TEXT_OPTIONS, ...MEDIA_OPTIONS],
		),
		tags: ["footage"],
		sortOrder: 180,
		isBuiltin: true,
	},
	{
		slug: "fitted_media",
		name: "Fitted media",
		description:
			"Contain a mismatched clip (9:16 in 16:9 or the reverse) with letterbox/pillarbox.",
		role: "footage",
		slots: [{ key: "CLIP_SRC", type: "video", required: true }],
		background: { color: "#000000" },
		motion: motion({ CLIP_SRC: MEDIA_CONTAIN }, MEDIA_OPTIONS),
		tags: ["footage", "fitted"],
		sortOrder: 190,
		isBuiltin: true,
	},
	{
		slug: "fitted_media_title",
		name: "Fitted media + title",
		description: "Contained clip with 2–3 lines of title in the leftover bar.",
		role: "footage",
		slots: [
			{ key: "CLIP_SRC", type: "video", required: true },
			{ key: "TITLE", type: "text", required: true, maxLength: 120 },
		],
		background: { color: "#000000" },
		motion: motion({ CLIP_SRC: MEDIA_CONTAIN, TITLE: TEXT_ONCE }, [
			...TEXT_OPTIONS,
			...MEDIA_OPTIONS,
		]),
		tags: ["footage", "fitted"],
		sortOrder: 200,
		isBuiltin: true,
	},
	{
		slug: "fitted_media_captions",
		name: "Fitted media + captions",
		description: "Contained clip with karaoke captions in the opposite bar.",
		role: "footage",
		slots: [
			{ key: "CLIP_SRC", type: "video", required: true },
			{ key: "CAPTIONS", type: "captions", required: false },
		],
		background: { color: "#000000" },
		motion: motion({ CLIP_SRC: MEDIA_CONTAIN }, MEDIA_OPTIONS),
		tags: ["footage", "fitted", "captions"],
		sortOrder: 210,
		isBuiltin: true,
	},
	{
		slug: "fitted_media_title_captions",
		name: "Fitted media + title + captions",
		description:
			"White title (2–3 lines) in the primary bar, contained media centered, karaoke captions in the other bar.",
		role: "footage",
		slots: [
			{ key: "CLIP_SRC", type: "video", required: true },
			{ key: "TITLE", type: "text", required: true, maxLength: 120 },
			{ key: "CAPTIONS", type: "captions", required: false },
		],
		background: { color: "#000000" },
		motion: motion({ CLIP_SRC: MEDIA_CONTAIN, TITLE: TEXT_ONCE }, [
			...TEXT_OPTIONS,
			...MEDIA_OPTIONS,
		]),
		tags: ["footage", "fitted", "captions"],
		sortOrder: 220,
		isBuiltin: true,
	},
	{
		slug: "slideshow",
		name: "AI slideshow",
		description:
			"Expander: plans N inner slides from SOURCE/MEDIA, each an atomic catalog kind. Repeatable; sits beside footage and CTAs.",
		role: "expander",
		slots: [
			{
				key: "SOURCE",
				type: "text",
				required: true,
				hint: "Long-form text or PDF extract",
			},
			{ key: "MEDIA", type: "media", required: false, multi: true },
		],
		background: { color: "#0a0a0a" },
		motion: motion({}, TEXT_OPTIONS),
		tags: ["expander", "slideshow"],
		sortOrder: 230,
		isBuiltin: true,
		preferredChildKinds: {
			"9:16": ["title_bullets", "split_media_start", "media_frame", "quote"],
			"4:5": ["title_bullets", "split_media_start", "media_frame", "quote"],
			"1:1": ["title_bullets", "split_media_start", "two_column", "quote"],
			"16:9": ["title_bullets", "split_media_end", "two_column", "quote"],
		},
	},
];

export const KIND_BY_SLUG = new Map(KIND_DEFS.map((k) => [k.slug, k]));

export function getKind(slug: string): KindDef | undefined {
	return KIND_BY_SLUG.get(slug) ?? getGraphicKind(slug);
}

export function isPortraitRatio(ratio: string): boolean {
	return ratio === "9:16" || ratio === "4:5";
}

export function isLandscapeRatio(ratio: string): boolean {
	return ratio === "16:9" || ratio === "21:9";
}

export function parseRatioPair(ratio: string): { w: number; h: number } {
	const [a, b] = ratio.split(":").map(Number);
	if (!a || !b) return { w: 9, h: 16 };
	return { w: a, h: b };
}

/** Contained media rect (0–1) for sourceRatio on canvasRatio, verticalAlign 0–1. */
export function containedMediaRect(
	canvasRatio: string,
	sourceRatio: string,
	verticalAlign = 0.5,
): ZoneRect {
	const c = parseRatioPair(canvasRatio);
	const s = parseRatioPair(sourceRatio);
	const canvasA = c.w / c.h;
	const sourceA = s.w / s.h;
	if (sourceA > canvasA) {
		const h = canvasA / sourceA;
		const y = (1 - h) * verticalAlign;
		return { x: 0, y, w: 1, h };
	}
	const w = sourceA / canvasA;
	const x = (1 - w) * 0.5;
	return { x, y: 0, w, h: 1 };
}

function zonesForKind(slug: string, ratio: ComponentRatio): ZoneMap {
	const portrait = isPortraitRatio(ratio);
	const edge = portrait ? 0.08 : 0.06;

	if (slug === "title") {
		return {
			TITLE: { x: 0.08, y: 0.34, w: 0.84, h: 0.2, align: "center" },
			SUBTITLE: { x: 0.12, y: 0.56, w: 0.76, h: 0.14, align: "center" },
		};
	}
	if (slug === "section") {
		return { TITLE: { x: 0.08, y: 0.4, w: 0.84, h: 0.2, align: "center" } };
	}
	if (slug === "title_body" || slug === "title_bullets") {
		return {
			TITLE: { x: 0.08, y: edge, w: 0.84, h: 0.16, align: "left" },
			BODY: { x: 0.08, y: edge + 0.2, w: 0.84, h: 0.62, align: "left" },
		};
	}
	// Portrait splits leave the caption band (below 0.78) to the captions
	// from the start: a body that ran to 0.90 and was then squeezed above the
	// band gave four bullets 32 px each on a 1920 px frame.
	if (slug === "split_media_start") {
		if (portrait) {
			return {
				MEDIA: { x: 0.08, y: 0.06, w: 0.84, h: 0.36 },
				TITLE: { x: 0.08, y: 0.44, w: 0.84, h: 0.1, align: "left" },
				BODY: { x: 0.08, y: 0.55, w: 0.84, h: 0.23, align: "left" },
			};
		}
		return {
			MEDIA: { x: 0.04, y: 0.18, w: 0.42, h: 0.64 },
			TITLE: { x: 0.5, y: 0.18, w: 0.46, h: 0.18, align: "left" },
			BODY: { x: 0.5, y: 0.4, w: 0.46, h: 0.42, align: "left" },
		};
	}
	if (slug === "split_media_end") {
		if (portrait) {
			return {
				TITLE: { x: 0.08, y: edge, w: 0.84, h: 0.1, align: "left" },
				BODY: { x: 0.08, y: 0.19, w: 0.84, h: 0.23, align: "left" },
				MEDIA: { x: 0.08, y: 0.44, w: 0.84, h: 0.46 },
			};
		}
		return {
			TITLE: { x: 0.04, y: 0.18, w: 0.46, h: 0.18, align: "left" },
			BODY: { x: 0.04, y: 0.4, w: 0.46, h: 0.42, align: "left" },
			MEDIA: { x: 0.54, y: 0.18, w: 0.42, h: 0.64 },
		};
	}
	if (slug === "split_video_end") {
		if (portrait) {
			return {
				TITLE: { x: 0.08, y: edge, w: 0.84, h: 0.1, align: "left" },
				BODY: { x: 0.08, y: 0.19, w: 0.84, h: 0.23, align: "left" },
				CLIP_SRC: { x: 0.08, y: 0.44, w: 0.84, h: 0.46 },
			};
		}
		return {
			TITLE: { x: 0.04, y: 0.18, w: 0.46, h: 0.18, align: "left" },
			BODY: { x: 0.04, y: 0.4, w: 0.46, h: 0.42, align: "left" },
			CLIP_SRC: { x: 0.54, y: 0.18, w: 0.42, h: 0.64 },
		};
	}
	if (slug === "video_and_image") {
		if (portrait) {
			return {
				TITLE: { x: 0.08, y: edge, w: 0.84, h: 0.08, align: "center" },
				CLIP_SRC: { x: 0.06, y: 0.18, w: 0.88, h: 0.34 },
				MEDIA: { x: 0.06, y: 0.54, w: 0.88, h: 0.23 },
			};
		}
		return {
			TITLE: { x: 0.06, y: 0.06, w: 0.88, h: 0.12, align: "center" },
			CLIP_SRC: { x: 0.04, y: 0.22, w: 0.45, h: 0.6 },
			MEDIA: { x: 0.51, y: 0.22, w: 0.45, h: 0.6 },
		};
	}
	if (slug === "media_frame" || slug === "media_sequence_title") {
		return {
			TITLE: { x: 0.08, y: edge, w: 0.84, h: 0.12, align: "center" },
			MEDIA: { x: 0.08, y: edge + 0.16, w: 0.84, h: 0.66 },
		};
	}
	if (
		slug === "full_bleed" ||
		slug === "media_sequence" ||
		slug === "footage"
	) {
		return {
			MEDIA: { x: 0, y: 0, w: 1, h: 1 },
			CLIP_SRC: { x: 0, y: 0, w: 1, h: 1 },
			TITLE: { x: 0.08, y: 0.72, w: 0.84, h: 0.16, align: "center" },
		};
	}
	if (slug === "footage_title") {
		return {
			CLIP_SRC: { x: 0, y: 0, w: 1, h: 1 },
			TITLE: { x: 0.08, y: 0.12, w: 0.84, h: 0.16, align: "center" },
		};
	}
	if (slug === "footage_lower_third") {
		return {
			CLIP_SRC: { x: 0, y: 0, w: 1, h: 1 },
			TITLE: { x: 0.08, y: 0.72, w: 0.7, h: 0.1, align: "left" },
			BODY: { x: 0.08, y: 0.83, w: 0.7, h: 0.08, align: "left" },
		};
	}
	if (slug === "two_column") {
		if (portrait) {
			return {
				TITLE: { x: 0.08, y: edge, w: 0.84, h: 0.12, align: "left" },
				BODY_LEFT: { x: 0.08, y: 0.24, w: 0.84, h: 0.32, align: "left" },
				BODY_RIGHT: { x: 0.08, y: 0.58, w: 0.84, h: 0.32, align: "left" },
			};
		}
		return {
			TITLE: { x: 0.06, y: 0.1, w: 0.88, h: 0.16, align: "left" },
			BODY_LEFT: { x: 0.06, y: 0.32, w: 0.42, h: 0.56, align: "left" },
			BODY_RIGHT: { x: 0.52, y: 0.32, w: 0.42, h: 0.56, align: "left" },
		};
	}
	if (slug === "quote") {
		return {
			QUOTE: { x: 0.1, y: 0.28, w: 0.8, h: 0.36, align: "center" },
			ATTRIBUTION: { x: 0.2, y: 0.68, w: 0.6, h: 0.1, align: "center" },
		};
	}
	if (slug === "stat") {
		return {
			STAT: { x: 0.1, y: 0.22, w: 0.8, h: 0.28, align: "center" },
			LABEL: { x: 0.15, y: 0.52, w: 0.7, h: 0.1, align: "center" },
			CONTEXT: { x: 0.12, y: 0.66, w: 0.76, h: 0.16, align: "center" },
		};
	}
	if (slug === "three_up") {
		if (portrait) {
			return {
				TITLE: { x: 0.08, y: edge, w: 0.84, h: 0.1, align: "left" },
				ITEM_1: { x: 0.08, y: 0.22, w: 0.84, h: 0.2, align: "left" },
				ITEM_2: { x: 0.08, y: 0.46, w: 0.84, h: 0.2, align: "left" },
				ITEM_3: { x: 0.08, y: 0.7, w: 0.84, h: 0.2, align: "left" },
			};
		}
		return {
			TITLE: { x: 0.06, y: 0.1, w: 0.88, h: 0.14, align: "left" },
			ITEM_1: { x: 0.06, y: 0.32, w: 0.28, h: 0.5, align: "center" },
			ITEM_2: { x: 0.36, y: 0.32, w: 0.28, h: 0.5, align: "center" },
			ITEM_3: { x: 0.66, y: 0.32, w: 0.28, h: 0.5, align: "center" },
		};
	}
	if (slug === "cta") {
		return {
			TITLE: { x: 0.08, y: 0.3, w: 0.84, h: 0.16, align: "center" },
			BODY: { x: 0.12, y: 0.5, w: 0.76, h: 0.14, align: "center" },
			CTA: { x: 0.15, y: 0.68, w: 0.7, h: 0.12, align: "center" },
		};
	}
	if (slug.startsWith("fitted_media")) {
		return fittedZones(slug, ratio);
	}
	return {};
}

function fittedZones(
	slug: string,
	ratio: ComponentRatio,
	sourceRatio?: string,
): ZoneMap {
	const assumed = sourceRatio ?? (isPortraitRatio(ratio) ? "16:9" : "9:16");
	const media = containedMediaRect(ratio, assumed, 0.5);
	const zones: ZoneMap = { CLIP_SRC: media, MEDIA: media };
	const portrait = isPortraitRatio(ratio);
	const edge = portrait ? 0.08 : 0.06;
	const gap = 0.02;
	if (portrait) {
		const topH = Math.max(0.08, media.y - edge - gap);
		const botY = media.y + media.h + gap;
		const botH = Math.max(0.08, 1 - botY - edge);
		if (slug.includes("title")) {
			zones.TITLE = { x: 0.08, y: edge, w: 0.84, h: topH, align: "center" };
		}
		if (slug.includes("caption")) {
			zones.CAPTIONS = { x: 0.08, y: botY, w: 0.84, h: botH, align: "center" };
		}
	} else {
		const leftW = Math.max(0.12, media.x - 0.03 - gap);
		const rightX = media.x + media.w + gap;
		const rightW = Math.max(0.12, 1 - rightX - 0.03);
		if (slug.includes("title")) {
			zones.TITLE = { x: 0.03, y: 0.12, w: leftW, h: 0.76, align: "left" };
		}
		if (slug.includes("caption")) {
			zones.CAPTIONS = {
				x: rightX,
				y: 0.12,
				w: rightW,
				h: 0.76,
				align: "left",
			};
		}
	}
	return zones;
}

/**
 * Karaoke / Auto captions sit in the bottom of the canvas (2 lines + padding).
 * Text zones may use that band when no captions will be drawn.
 */
export const CAPTION_BAND_TOP = 0.78;

const SKIP_CAPTION_NUDGE = new Set([
	"CLIP_SRC",
	"MEDIA",
	"CAPTIONS",
	"BACKGROUND",
]);

export function zoneIntersectsCaptionBand(zone: ZoneRect): boolean {
	return zone.y + zone.h > CAPTION_BAND_TOP + 1e-6;
}

/** Lift or shrink authored text so it ends above the karaoke band. */
export function nudgeTextZonesOffCaptionBand(zones: ZoneMap): ZoneMap {
	const next: ZoneMap = { ...zones };
	const shrink: string[] = [];
	const relocate: string[] = [];
	for (const [key, zone] of Object.entries(zones)) {
		if (SKIP_CAPTION_NUDGE.has(key) || !zone) continue;
		if (!zoneIntersectsCaptionBand(zone)) continue;
		const room = CAPTION_BAND_TOP - zone.y;
		if (zone.y < CAPTION_BAND_TOP && room >= 0.08) shrink.push(key);
		else relocate.push(key);
	}
	for (const key of shrink) {
		const zone = next[key];
		if (!zone) continue;
		next[key] = { ...zone, h: CAPTION_BAND_TOP - zone.y };
	}
	relocate.sort((a, b) => (next[b]?.y ?? 0) - (next[a]?.y ?? 0));
	let cursor = CAPTION_BAND_TOP;
	for (const key of relocate) {
		const zone = next[key];
		if (!zone) continue;
		const maxH = Math.max(0.06, cursor - 0.08);
		const h = Math.min(zone.h, maxH);
		cursor -= h;
		next[key] = { ...zone, y: Math.max(0.08, cursor), h };
		cursor -= 0.02;
	}
	return next;
}

export function zonesFor(
	slug: string,
	ratio: ComponentRatio,
	sourceRatio?: string,
	opts?: { reserveCaptionBand?: boolean },
): ZoneMap {
	const raw = slug.startsWith("fitted_media")
		? fittedZones(slug, ratio, sourceRatio)
		: zonesForKind(slug, ratio);
	return opts?.reserveCaptionBand ? nudgeTextZonesOffCaptionBand(raw) : raw;
}

export function variantFor(slug: string, ratio: ComponentRatio) {
	const dims = dimensionsForRatio(ratio, "1080p");
	const kind = getKind(slug);
	return {
		kindSlug: slug,
		ratio,
		width: dims.width,
		height: dims.height,
		zones: kind?.role === "expander" ? {} : zonesForKind(slug, ratio),
		durationSeconds: kind?.role === "footage" ? 8 : 5,
	};
}

export function allBuiltinVariants() {
	const out: ReturnType<typeof variantFor>[] = [];
	for (const kind of KIND_DEFS) {
		for (const ratio of COMPONENT_RATIOS) {
			out.push(variantFor(kind.slug, ratio));
		}
	}
	return out;
}

export function zonesOverlap(a: ZoneRect, b: ZoneRect): boolean {
	const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
	const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
	return x * y > 0.0001;
}

function isMediaKey(key: string): boolean {
	return key === "MEDIA" || key === "CLIP_SRC";
}

export function assertZonesNonOverlapping(zones: ZoneMap): string[] {
	const keys = Object.keys(zones).filter(
		(k) => k !== "MEDIA" || !zones.CLIP_SRC,
	);
	const issues: string[] = [];
	for (let i = 0; i < keys.length; i++) {
		for (let j = i + 1; j < keys.length; j++) {
			const a = keys[i];
			const b = keys[j];
			if (isMediaKey(a) && isMediaKey(b)) continue;
			const overlay =
				!isMediaKey(a) && isMediaKey(b)
					? a
					: !isMediaKey(b) && isMediaKey(a)
						? b
						: null;
			const media = overlay ? (isMediaKey(a) ? a : b) : null;
			if (overlay && media) {
				const mediaZone = zones[media];
				const fullBleed = mediaZone.w >= 0.99 && mediaZone.h >= 0.99;
				if (fullBleed) continue;
				if (zones[overlay].y >= 0.6 || zones[overlay].y <= 0.2) continue;
			}
			if (zonesOverlap(zones[a], zones[b])) {
				issues.push(`${a} overlaps ${b}`);
			}
		}
	}
	return issues;
}
