/**
 * Aspect ratios for an image-to-template group. Preset ids match the
 * Generate size list. A custom pair reduces onto a preset when it is the
 * same shape.
 */

import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { sizeKeyFromPixels } from "@/lib/bulk-generate/row-templates";

export const IMAGE_TEMPLATE_RATIO_PRESETS = [
	{ id: "9:16", label: "9:16", desc: "Portrait" },
	{ id: "2:3", label: "2:3", desc: "Portrait still" },
	{ id: "1:1", label: "1:1", desc: "Square" },
	{ id: "4:5", label: "4:5", desc: "Instagram" },
	{ id: "3:2", label: "3:2", desc: "Horizontal still" },
	{ id: "4:3", label: "4:3", desc: "Classic" },
	{ id: "16:9", label: "16:9", desc: "Landscape" },
	{ id: "21:9", label: "21:9", desc: "Cinematic" },
] as const;

export const IMAGE_TEMPLATE_PLATFORM_SHORTCUTS = [
	{ label: "TikTok / Reels", ratios: ["9:16"] },
	{ label: "Instagram Feed", ratios: ["1:1", "4:5"] },
	{ label: "YouTube", ratios: ["16:9"] },
	{ label: "All Platforms", ratios: ["9:16", "1:1", "16:9"] },
] as const;

/** Reduce `1080:1920` or `1080x1920` to a preset id when the shape matches. */
export function reduceRatioInput(raw: string): string | null {
	const text = raw.trim().toLowerCase().replace(/\s+/g, "");
	const parts = text.split(/[:x/]/);
	if (parts.length !== 2) return null;
	const w = Number(parts[0]);
	const h = Number(parts[1]);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
	return sizeKeyFromPixels(w, h);
}

export function ratioIsLandscape(ratioId: string): boolean {
	const size = dimensionsForRatio(ratioId, "1080p");
	return size.width > size.height;
}

export function canvasForRatio(ratioId: string): { width: number; height: number } {
	return dimensionsForRatio(ratioId, "1080p");
}
