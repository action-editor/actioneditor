/**
 * video-template/layout-engine.ts — Deterministic, non-overlapping slide layout.
 *
 * The LLM may pick a layout template per slide, but final placement/sizing is
 * resolved here so text, images, and SVGs can NEVER overlap regardless of copy
 * length:
 *   - `LAYOUT_TEMPLATES` defines named templates as non-overlapping zone rects.
 *   - `resolveSlideLayout` picks/validates a template from the available assets.
 *   - `fitTextToZone` measures + word-wraps + shrinks text to fit its zone.
 *   - `placeInZone` centers + scales an image/SVG to fit inside its zone.
 *
 * All zones are normalized (0..1) relative to the canvas. Returned text/element
 * positions are CENTER points (normalized) to match the editor's transform API.
 */

import type {
	LayoutTemplate,
	LayoutZoneRect,
	LayoutZones,
	PlannedSlide,
} from "./types";

// ─── Templates (zones guaranteed non-overlapping) ─────────────────────────────

export const LAYOUT_TEMPLATES: Record<LayoutTemplate, LayoutZones> = {
	centered: {
		heading: { x: 0.08, y: 0.30, w: 0.84, h: 0.22 },
		body: { x: 0.10, y: 0.54, w: 0.80, h: 0.26 },
	},
	"text-top-image-bottom": {
		heading: { x: 0.08, y: 0.08, w: 0.84, h: 0.16 },
		body: { x: 0.10, y: 0.25, w: 0.80, h: 0.18 },
		image: { x: 0.10, y: 0.46, w: 0.80, h: 0.48 },
	},
	"image-top-text-bottom": {
		image: { x: 0.10, y: 0.06, w: 0.80, h: 0.48 },
		heading: { x: 0.08, y: 0.57, w: 0.84, h: 0.16 },
		body: { x: 0.10, y: 0.74, w: 0.80, h: 0.20 },
	},
	"text-left-svg-right": {
		heading: { x: 0.06, y: 0.18, w: 0.50, h: 0.22 },
		body: { x: 0.06, y: 0.42, w: 0.50, h: 0.40 },
		svg: { x: 0.60, y: 0.25, w: 0.36, h: 0.50 },
	},
	"svg-left-text-right": {
		svg: { x: 0.04, y: 0.25, w: 0.36, h: 0.50 },
		heading: { x: 0.44, y: 0.18, w: 0.50, h: 0.22 },
		body: { x: 0.44, y: 0.42, w: 0.50, h: 0.40 },
	},
	"svg-top-text-bottom": {
		svg: { x: 0.30, y: 0.08, w: 0.40, h: 0.38 },
		heading: { x: 0.08, y: 0.50, w: 0.84, h: 0.16 },
		body: { x: 0.10, y: 0.67, w: 0.80, h: 0.24 },
	},
	title: {
		heading: { x: 0.08, y: 0.36, w: 0.84, h: 0.20 },
		body: { x: 0.12, y: 0.58, w: 0.76, h: 0.14 },
	},
	outro: {
		heading: { x: 0.08, y: 0.40, w: 0.84, h: 0.18 },
		body: { x: 0.12, y: 0.60, w: 0.76, h: 0.12 },
	},
};

export const ALLOWED_LAYOUTS: LayoutTemplate[] = Object.keys(
	LAYOUT_TEMPLATES,
) as LayoutTemplate[];

// ─── Resolve a template for a slide ───────────────────────────────────────────

export interface ResolveLayoutOpts {
	hasImage: boolean;
	hasSvg: boolean;
	/**
	 * Feature G: normalized (0..1) rects of baked-in text detected on an uploaded
	 * background/character image. When provided, the layout engine prefers a
	 * template whose heading/SVG zones least overlap these regions.
	 */
	avoidZones?: LayoutZoneRect[];
}

/** Overlap area between two normalized rects (0 when disjoint). */
function overlapArea(a: LayoutZoneRect, b: LayoutZoneRect): number {
	const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
	const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
	return x * y;
}

/** Total overlap of a template's text/SVG zones with avoid regions. */
function layoutAvoidPenalty(zones: LayoutZones, avoid: LayoutZoneRect[]): number {
	const placed = [zones.heading, zones.body, zones.svg].filter(Boolean) as LayoutZoneRect[];
	let penalty = 0;
	for (const z of placed) for (const a of avoid) penalty += overlapArea(z, a);
	return penalty;
}

/**
 * Detector boxes are in the source image's pixels (it scales back up from its
 * 640x360 working canvas), so normalize by the image's own size.
 */
export function textRegionsToZones(
	regions: Array<{ x: number; y: number; width: number; height: number }>,
	imageWidth: number,
	imageHeight: number,
): LayoutZoneRect[] {
	if (!(imageWidth > 0) || !(imageHeight > 0)) return [];
	const clamp = (v: number) => Math.min(1, Math.max(0, v));
	return regions.map((r) => {
		const x = clamp(r.x / imageWidth);
		const y = clamp(r.y / imageHeight);
		return {
			x,
			y,
			w: clamp((r.x + r.width) / imageWidth) - x,
			h: clamp((r.y + r.height) / imageHeight) - y,
		};
	});
}

/**
 * Detect baked-in text regions in an image and return them as normalized rects
 * (0..1). Returns [] when detection is unavailable or finds nothing.
 */
export async function detectImageTextRegions(
	imageUrl: string,
): Promise<LayoutZoneRect[]> {
	try {
		const { TextRegionDetector } = await import(
			"@/packages/actioneditor-core/src/ai/text-region-detector"
		);
		const res = await fetch(imageUrl, { credentials: "omit" });
		const bmp = await createImageBitmap(await res.blob());
		const detector = new TextRegionDetector();
		const regions = detector.detectTextRegions(bmp, 0);
		const W = bmp.width;
		const H = bmp.height;
		bmp.close();
		return textRegionsToZones(regions, W, H);
	} catch (err) {
		console.warn("[layout-engine] text-region detection failed:", err);
		return [];
	}
}

/**
 * Pick/validate the layout template for a slide. The LLM's `slide.layout` is
 * honored only if it's valid AND compatible with the available assets;
 * otherwise we fall back deterministically based on what's present. When
 * `avoidZones` are supplied, candidate templates are scored by overlap and the
 * least-overlapping compatible template wins.
 */
export function resolveSlideLayout(
	slide: PlannedSlide,
	opts: ResolveLayoutOpts,
): { template: LayoutTemplate; zones: LayoutZones } {
	const { hasImage, hasSvg, avoidZones } = opts;

	if (slide.kind === "title") return { template: "title", zones: LAYOUT_TEMPLATES.title };
	if (slide.kind === "outro") return { template: "outro", zones: LAYOUT_TEMPLATES.outro };

	const compatible = (z: LayoutZones): boolean =>
		(!z.image || hasImage) && (!z.svg || hasSvg);

	// When we have avoid zones, choose the compatible template with the least
	// text/SVG overlap (LLM choice used only as a tie-breaker).
	if (avoidZones && avoidZones.length > 0) {
		let best: { template: LayoutTemplate; penalty: number } | null = null;
		for (const template of ALLOWED_LAYOUTS) {
			const z = LAYOUT_TEMPLATES[template];
			if (!compatible(z)) continue;
			if (template === "title" || template === "outro") continue;
			const penalty = layoutAvoidPenalty(z, avoidZones) + (slide.layout === template ? -0.0001 : 0);
			if (!best || penalty < best.penalty) best = { template, penalty };
		}
		if (best) return { template: best.template, zones: LAYOUT_TEMPLATES[best.template] };
	}

	// Honor a valid LLM choice that matches the assets we actually have.
	const wanted = slide.layout;
	if (wanted && ALLOWED_LAYOUTS.includes(wanted)) {
		const z = LAYOUT_TEMPLATES[wanted];
		if (compatible(z)) return { template: wanted, zones: z };
	}

	// Deterministic fallback by asset presence.
	let template: LayoutTemplate;
	if (hasImage && hasSvg) template = "text-top-image-bottom";
	else if (hasImage) template = "image-top-text-bottom";
	else if (hasSvg) template = "text-left-svg-right";
	else template = "centered";

	return { template, zones: LAYOUT_TEMPLATES[template] };
}

// ─── Text measurement / fitting ───────────────────────────────────────────────

export interface FitTextStyle {
	fontFamily: string;
	fontWeight: number | string;
	fontStyle?: string;
	lineHeight?: number;
	/** Upper bound for font size in px (the design size). */
	maxFontSize: number;
	/** Lower bound for font size in px. */
	minFontSize?: number;
}

export interface FittedText {
	/** Resolved font size in px. */
	fontSize: number;
	/** Center position, normalized (0..1). */
	position: { x: number; y: number };
	/** Max text width in px (for the editor's wrapping). */
	maxWidth: number;
	/** Number of wrapped lines at the resolved size. */
	lineCount: number;
}

interface MeasureCtxLike {
	font: string;
	measureText(t: string): { width: number };
}

let sharedMeasureCtx: MeasureCtxLike | null | undefined;
function getMeasureCtx(): MeasureCtxLike | null {
	if (sharedMeasureCtx !== undefined) return sharedMeasureCtx;
	try {
		if (typeof document !== "undefined") {
			const c = document.createElement("canvas");
			sharedMeasureCtx = c.getContext("2d") as unknown as MeasureCtxLike | null;
		} else if (typeof OffscreenCanvas !== "undefined") {
			const c = new OffscreenCanvas(8, 8);
			sharedMeasureCtx = c.getContext("2d") as unknown as MeasureCtxLike | null;
		} else {
			sharedMeasureCtx = null;
		}
	} catch {
		sharedMeasureCtx = null;
	}
	return sharedMeasureCtx;
}

function fontWeightToken(weight: number | string): string {
	if (typeof weight === "number") return weight >= 700 ? "bold" : "normal";
	return weight === "bold" ? "bold" : "normal";
}

/** Count wrapped lines for `text` at `fontSize` within `maxWidthPx`. */
function countWrappedLines(
	ctx: MeasureCtxLike | null,
	text: string,
	style: FitTextStyle,
	fontSize: number,
	maxWidthPx: number,
): number {
	if (!text.trim()) return 0;
	if (!ctx) {
		// No measurement available — estimate ~1.9 chars per px of font width.
		const approxCharsPerLine = Math.max(8, Math.floor(maxWidthPx / (fontSize * 0.52)));
		return Math.max(1, Math.ceil(text.length / approxCharsPerLine));
	}
	ctx.font = `${style.fontStyle || "normal"} ${fontWeightToken(style.fontWeight)} ${fontSize}px "${style.fontFamily}"`;
	const words = text.split(/\s+/).filter(Boolean);
	let lines = 1;
	let current = "";
	for (const word of words) {
		const test = current ? `${current} ${word}` : word;
		if (ctx.measureText(test).width > maxWidthPx && current) {
			lines++;
			current = word;
		} else {
			current = test;
		}
	}
	return lines;
}

/**
 * Measure + word-wrap + shrink-to-fit `text` inside `zone`. The returned
 * `position` is the zone's center (so the editor centers the block there); the
 * caller may re-anchor by zone if needed.
 */
export function fitTextToZone(
	text: string,
	style: FitTextStyle,
	zone: LayoutZoneRect,
	canvas: { width: number; height: number },
): FittedText {
	const ctx = getMeasureCtx();
	const zoneWpx = zone.w * canvas.width;
	const zoneHpx = zone.h * canvas.height;
	const lineHeight = style.lineHeight ?? 1.2;
	const minFontSize = style.minFontSize ?? Math.max(10, Math.round(style.maxFontSize * 0.4));

	let fontSize = Math.round(style.maxFontSize);
	let lineCount = 1;
	for (; fontSize >= minFontSize; fontSize -= 1) {
		lineCount = countWrappedLines(ctx, text, style, fontSize, zoneWpx);
		const blockH = lineCount * fontSize * lineHeight;
		if (blockH <= zoneHpx) break;
	}
	fontSize = Math.max(minFontSize, fontSize);

	return {
		fontSize,
		position: { x: zone.x + zone.w / 2, y: zone.y + zone.h / 2 },
		maxWidth: Math.round(zoneWpx),
		lineCount,
	};
}

// ─── Element (image/SVG) placement ────────────────────────────────────────────

export interface PlacedElement {
	/** Center position, normalized (0..1). */
	position: { x: number; y: number };
	/** Uniform scale factor relative to the canvas-fit. */
	scale: number;
	/** Target rendered size in px (for fit math). */
	width: number;
	height: number;
}

/**
 * Center an element of intrinsic aspect ratio inside `zone` (contain-fit).
 * Returns the center position (normalized) and the rendered px size.
 */
export function placeInZone(
	zone: LayoutZoneRect,
	intrinsicAspect: number,
	canvas: { width: number; height: number },
): PlacedElement {
	const zoneWpx = zone.w * canvas.width;
	const zoneHpx = zone.h * canvas.height;
	const zoneAspect = zoneWpx / zoneHpx;

	let w: number;
	let h: number;
	if (intrinsicAspect > zoneAspect) {
		// Element is wider than the zone → width-bound.
		w = zoneWpx;
		h = zoneWpx / intrinsicAspect;
	} else {
		h = zoneHpx;
		w = zoneHpx * intrinsicAspect;
	}

	return {
		position: { x: zone.x + zone.w / 2, y: zone.y + zone.h / 2 },
		scale: 1,
		width: Math.round(w),
		height: Math.round(h),
	};
}

/** Convenience: does this template reserve an SVG zone? */
export function templateHasSvgZone(t: LayoutTemplate): boolean {
	return !!LAYOUT_TEMPLATES[t].svg;
}
