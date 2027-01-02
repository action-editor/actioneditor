/**
 * Which template a generate job loads for one row × ratio.
 */

import type { MergeRow } from "./merge-data";

/** One of a row's own templates, as /api/pipeline-row-fork answers with them. */
export interface RowTemplate {
	id: string;
	name: string;
	/** When it was last saved. */
	updatedAt: string;
	/** Nobody has saved it since it was made. */
	untouched: boolean;
}

const PRESET_RATIOS: Array<{ id: string; w: number; h: number }> = [
	{ id: "9:16", w: 9, h: 16 },
	{ id: "2:3", w: 2, h: 3 },
	{ id: "3:4", w: 3, h: 4 },
	{ id: "4:5", w: 4, h: 5 },
	{ id: "1:1", w: 1, h: 1 },
	{ id: "3:2", w: 3, h: 2 },
	{ id: "4:3", w: 4, h: 3 },
	{ id: "16:9", w: 16, h: 9 },
	{ id: "21:9", w: 21, h: 9 },
];

export function canvasRatioId(width: number, height: number): string {
	return sizeKeyFromPixels(width, height);
}

/**
 * Reduce pixel dimensions to a slot id (`1000×1500` → `2:3`, `1920×1080` → `16:9`).
 * Preset ids win when the ratio is within 2%.
 */
export function sizeKeyFromPixels(width: number, height: number): string {
	const w = Math.round(width);
	const h = Math.round(height);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
		return "9:16";
	}
	const value = w / h;
	for (const preset of PRESET_RATIOS) {
		if (Math.abs(value - preset.w / preset.h) < 0.02) return preset.id;
	}
	const g = gcd(w, h) || 1;
	return `${w / g}:${h / g}`;
}

function gcd(a: number, b: number): number {
	return b === 0 ? Math.abs(a) : gcd(b, a % b);
}

export function pickForkId(
	map: Record<string, string> | undefined,
	width: number,
	height: number,
): string | undefined {
	if (!map) return undefined;
	const ratio = canvasRatioId(width, height);
	const hit = map[ratio]?.trim();
	if (hit) return hit;
	return Object.values(map).find((id) => id?.trim());
}

export function resolveRowTemplate(
	masters: Record<string, string> | null | undefined,
	row: Pick<MergeRow, "templatesByRatio"> | null | undefined,
	ratioId: string,
): string | undefined {
	const override = row?.templatesByRatio?.[ratioId]?.trim();
	if (override) return override;
	const master = masters?.[ratioId]?.trim();
	return master || undefined;
}
