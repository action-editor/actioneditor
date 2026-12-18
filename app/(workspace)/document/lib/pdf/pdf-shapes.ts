/**
 * Extract widget-sized vector rects from a pdf.js operator list.
 * Pure — no DOM, IndexedDB, or pdf.js runtime.
 */
import { newId } from "../model/ids";
import type { ShapeElement } from "../model/types";
import { multiplyTransform } from "./pdf-text";

/** pdf.js OPS ids (stable since v2; constructPath is 91). */
export const PDFJS_OPS = {
	save: 10,
	restore: 11,
	transform: 12,
	rectangle: 19,
	stroke: 20,
	fill: 22,
	fillStroke: 24,
	setStrokeGray: 56,
	setFillGray: 57,
	setStrokeRGBColor: 58,
	setFillRGBColor: 59,
	constructPath: 91,
} as const;

export type PdfOpsLike = {
	save: number;
	restore: number;
	transform: number;
	rectangle?: number;
	stroke?: number;
	fill?: number;
	fillStroke?: number;
	setStrokeGray?: number;
	setFillGray?: number;
	setStrokeRGBColor?: number;
	setFillRGBColor?: number;
	constructPath: number;
};

export type OperatorListLike = {
	fnArray: ArrayLike<number>;
	argsArray: ArrayLike<unknown>;
};

export type PdfViewportLike = {
	width: number;
	height: number;
	transform: number[];
};

export const MAX_PDF_SHAPES_PER_PAGE = 200;
export const PDF_SHAPE_HIT_FILL = "rgba(0,0,0,0)";

const MIN_W = 18;
const MIN_H = 12;
const MAX_W = 360;
const MAX_H = 96;

export function isUnmodifiedPdfShape(el: {
	type?: string;
	source?: string;
}): boolean {
	return el.type === "shape" && el.source === "pdf-shape";
}

function asNumbers(raw: unknown): number[] | null {
	if (!raw || typeof raw !== "object" || !("length" in raw)) return null;
	const list = raw as ArrayLike<unknown>;
	const out: number[] = [];
	for (let i = 0; i < list.length; i++) {
		const n = Number(list[i]);
		if (!Number.isFinite(n)) return null;
		out.push(n);
	}
	return out;
}

function colorFromArgs(args: unknown[]): string | null {
	if (args.length === 0) return null;
	const first = args[0];
	if (typeof first === "string") {
		const s = first.trim();
		if (s.startsWith("#") || s.startsWith("rgb")) return s;
	}
	if (args.length >= 3) {
		const r = Number(args[0]);
		const g = Number(args[1]);
		const b = Number(args[2]);
		if ([r, g, b].every(Number.isFinite)) return rgbToHex(r, g, b);
	}
	if (args.length === 1 && typeof first === "number") {
		return grayToHex(first);
	}
	return null;
}

function rgbToHex(r: number, g: number, b: number): string {
	const h = (n: number) =>
		Math.round(Math.min(1, Math.max(0, n)) * 255)
			.toString(16)
			.padStart(2, "0");
	return `#${h(r)}${h(g)}${h(b)}`;
}

function grayToHex(g: number): string {
	const v = Math.round(Math.min(1, Math.max(0, g)) * 255)
		.toString(16)
		.padStart(2, "0");
	return `#${v}${v}${v}`;
}

/** Last length-4 array with min<=max on both axes (pdf.js 6 minMax). */
export function readConstructPathMinMax(args: unknown[]): number[] | null {
	for (let i = args.length - 1; i >= 0; i--) {
		const nums = asNumbers(args[i]);
		if (!nums || nums.length !== 4) continue;
		const [x1, y1, x2, y2] = nums;
		if (x1 <= x2 && y1 <= y2) return [x1, y1, x2, y2];
	}
	return null;
}

function transformPoint(m: number[], x: number, y: number): [number, number] {
	return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export function bboxFromMinMax(
	ctm: number[],
	minMax: number[],
): { x: number; y: number; width: number; height: number } {
	const [x1, y1, x2, y2] = minMax;
	const corners = [
		transformPoint(ctm, x1, y1),
		transformPoint(ctm, x2, y1),
		transformPoint(ctm, x1, y2),
		transformPoint(ctm, x2, y2),
	];
	const xs = corners.map((c) => c[0]);
	const ys = corners.map((c) => c[1]);
	const left = Math.min(...xs);
	const top = Math.min(...ys);
	return {
		x: left,
		y: top,
		width: Math.max(...xs) - left,
		height: Math.max(...ys) - top,
	};
}

function isWidgetSize(
	w: number,
	h: number,
	pageW: number,
	pageH: number,
): boolean {
	if (w < MIN_W || h < MIN_H) return false;
	if (w > MAX_W || h > MAX_H) return false;
	if (w > pageW * 0.65 || h > pageH * 0.4) return false;
	return true;
}

function roundKey(x: number, y: number, w: number, h: number): string {
	return `${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`;
}

type Candidate = {
	x: number;
	y: number;
	width: number;
	height: number;
	fill: string;
	stroke: string;
	strokeWidth: number;
};

function paintKind(
	op: number | undefined,
	ops: PdfOpsLike,
): "fill" | "stroke" | "both" | null {
	if (op === undefined || !Number.isFinite(op)) return "both";
	if (ops.fillStroke !== undefined && op === ops.fillStroke) return "both";
	if (ops.fill !== undefined && op === ops.fill) return "fill";
	if (ops.stroke !== undefined && op === ops.stroke) return "stroke";
	return "both";
}

export function operatorListToShapeElements(
	list: OperatorListLike,
	viewport: PdfViewportLike,
	pageId: string,
	ops: PdfOpsLike = PDFJS_OPS,
): ShapeElement[] {
	const pageW = viewport.width;
	const pageH = viewport.height;
	let ctm = viewport.transform.slice();
	const stack: number[][] = [];
	let fill = "#000000";
	let stroke = "#000000";
	let lineWidth = 1;
	const byKey = new Map<string, Candidate>();

	const consider = (
		box: { x: number; y: number; width: number; height: number },
		kind: "fill" | "stroke" | "both" | null,
	) => {
		if (!isWidgetSize(box.width, box.height, pageW, pageH)) return;
		const key = roundKey(box.x, box.y, box.width, box.height);
		const prev = byKey.get(key);
		const next: Candidate = prev ?? {
			x: box.x,
			y: box.y,
			width: box.width,
			height: box.height,
			fill: "transparent",
			stroke: stroke,
			strokeWidth: lineWidth,
		};
		if (kind === "fill" || kind === "both") next.fill = fill;
		if (kind === "stroke" || kind === "both") {
			next.stroke = stroke;
			next.strokeWidth = lineWidth;
		}
		byKey.set(key, next);
	};

	const n = list.fnArray.length;
	for (let i = 0; i < n; i++) {
		const fn = list.fnArray[i];
		const raw = list.argsArray[i];
		const args = Array.isArray(raw)
			? raw
			: raw && typeof raw === "object" && "length" in raw
				? Array.from(raw as ArrayLike<unknown>)
				: [];

		if (fn === ops.save) {
			stack.push(ctm.slice());
			continue;
		}
		if (fn === ops.restore) {
			const popped = stack.pop();
			if (popped) ctm = popped;
			continue;
		}
		if (fn === ops.transform) {
			const m = asNumbers(args);
			if (m && m.length >= 6) ctm = multiplyTransform(ctm, m.slice(0, 6));
			continue;
		}
		if (ops.setFillRGBColor !== undefined && fn === ops.setFillRGBColor) {
			fill = colorFromArgs(args) ?? fill;
			continue;
		}
		if (ops.setStrokeRGBColor !== undefined && fn === ops.setStrokeRGBColor) {
			stroke = colorFromArgs(args) ?? stroke;
			continue;
		}
		if (ops.setFillGray !== undefined && fn === ops.setFillGray) {
			fill = colorFromArgs(args) ?? fill;
			continue;
		}
		if (ops.setStrokeGray !== undefined && fn === ops.setStrokeGray) {
			stroke = colorFromArgs(args) ?? stroke;
			continue;
		}

		if (ops.rectangle !== undefined && fn === ops.rectangle) {
			const r = asNumbers(args);
			if (r && r.length >= 4) {
				consider(
					bboxFromMinMax(ctm, [r[0], r[1], r[0] + r[2], r[1] + r[3]]),
					"both",
				);
			}
			continue;
		}

		if (fn === ops.constructPath) {
			const minMax = readConstructPathMinMax(args);
			if (!minMax) continue;
			const op = typeof args[0] === "number" ? args[0] : undefined;
			consider(bboxFromMinMax(ctm, minMax), paintKind(op, ops));
		}
	}

	const elements: ShapeElement[] = [];
	for (const c of byKey.values()) {
		if (elements.length >= MAX_PDF_SHAPES_PER_PAGE) break;
		elements.push({
			id: newId("el"),
			type: "shape",
			shape: "rect",
			pageId,
			x: c.x,
			y: c.y,
			width: c.width,
			height: c.height,
			rotation: 0,
			flow: "locked",
			fill: c.fill,
			stroke: c.stroke,
			strokeWidth: Math.min(4, Math.max(0.75, c.strokeWidth)),
			source: "pdf-shape",
		});
	}
	return elements;
}
