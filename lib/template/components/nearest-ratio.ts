/**
 * Map any pipeline ratio onto the four component zone catalogs.
 * Output pixels still use the requested ratio; only zone layout snaps.
 */

import type { ComponentRatio } from "./types";
import { COMPONENT_RATIOS } from "./types";

function parseParts(id: string): { w: number; h: number } | null {
	const m = id.trim().match(/^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)$/i);
	if (!m) return null;
	const w = Number(m[1]);
	const h = Number(m[2]);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0)
		return null;
	return { w, h };
}

/** Nearest catalog ratio for zones. Portrait → 9:16 or 4:5; landscape → 16:9; square → 1:1. */
export function nearestComponentRatio(ratioId: string): ComponentRatio {
	const id = ratioId.trim();
	if ((COMPONENT_RATIOS as readonly string[]).includes(id)) {
		return id as ComponentRatio;
	}
	const parts = parseParts(id);
	if (!parts) return "9:16";
	const value = parts.w / parts.h;
	if (Math.abs(value - 1) < 0.08) return "1:1";
	if (value > 1) return "16:9";
	const d45 = Math.abs(value - 4 / 5);
	const d916 = Math.abs(value - 9 / 16);
	return d45 < d916 ? "4:5" : "9:16";
}
