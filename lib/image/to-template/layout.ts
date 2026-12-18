import { ratioIsLandscape } from "./ratios";
import type { TemplateLine } from "./types";

export type PlacedLine = TemplateLine & {
	x: number;
	y: number;
	size: number;
	align: "left" | "center";
};

/**
 * Square and portrait keep one stack. Landscape splits the stack into two
 * columns so a wide frame does not stretch a square poster.
 * Offsets are ShotStack fractions from center. Positive y is up.
 */
export function placeLines(ratioId: string, lines: TemplateLine[]): PlacedLine[] {
	const landscape = ratioIsLandscape(ratioId);
	const heading = new Set(["headline", "price", "eyebrow"]);
	if (!landscape || lines.length < 2) {
		return lines.map((line, index) => ({
			...line,
			x: -0.08,
			y: stackY(index, lines.length),
			size: sizeFor(line.role, false),
			align: "left",
		}));
	}
	const split = Math.max(1, Math.ceil(lines.length / 2));
	const left = lines.slice(0, split);
	const right = lines.slice(split);
	const place = (group: TemplateLine[], x: number) =>
		group.map((line, index) => ({
			...line,
			x,
			y: stackY(index, group.length),
			size: sizeFor(line.role, true),
			align: "left" as const,
		}));
	const leftPlaced = place(
		left.length ? left : lines.filter((line) => heading.has(line.role)),
		-0.22,
	);
	const rightPlaced = place(right.length ? right : lines.slice(leftPlaced.length), 0.18);
	return [...leftPlaced, ...rightPlaced];
}

function stackY(index: number, count: number): number {
	if (count <= 1) return 0.05;
	const top = 0.32;
	const bottom = -0.32;
	return top + ((bottom - top) * index) / (count - 1);
}

function sizeFor(role: TemplateLine["role"], landscape: boolean): number {
	const scale = landscape ? 0.85 : 1;
	switch (role) {
		case "headline":
			return Math.round(72 * scale);
		case "price":
			return Math.round(56 * scale);
		case "cta":
		case "brand":
			return Math.round(28 * scale);
		case "eyebrow":
			return Math.round(18 * scale);
		default:
			return Math.round(32 * scale);
	}
}
