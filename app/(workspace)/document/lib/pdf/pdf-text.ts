/**
 * PDF text-layer placement in PDF-point space (pdf.js TextLayer math).
 * Pure — no DOM, IndexedDB, or pdf.js runtime.
 */
import { newId } from "../model/ids";
import type { TextElement } from "../model/types";

export const MAX_TEXT_ITEMS_PER_PAGE = 2_000;
export const PDF_TEXT_HIT_FILL = "rgba(0,0,0,0)";
export const PDF_TEXT_EDIT_FILL = "#111827";
export const PDF_TEXT_EDIT_BACKGROUND = "#ffffff";
const DEFAULT_ASCENT = 0.8;

export type PdfTextContentLike = {
	items: Array<unknown>;
	styles?: Record<
		string,
		{
			ascent?: number;
			descent?: number;
			fontFamily?: string;
			vertical?: boolean;
		}
	>;
};

export type PdfViewportLike = {
	width: number;
	height: number;
	transform: number[];
};

export function isTransparentFill(fill: string | undefined | null): boolean {
	if (!fill) return true;
	const f = fill.trim().toLowerCase().replace(/\s+/g, "");
	return f === "transparent" || f === "rgba(0,0,0,0)" || f === "#0000";
}

export function isUnmodifiedPdfText(el: {
	type?: string;
	source?: string;
	fill?: string;
}): boolean {
	return (
		el.type === "text" && el.source === "pdf-text" && isTransparentFill(el.fill)
	);
}

/** 6-element matrix multiply — same formula as pdf.js `Util.transform`. */
export function multiplyTransform(m1: number[], m2: number[]): number[] {
	return [
		m1[0] * m2[0] + m1[2] * m2[1],
		m1[1] * m2[0] + m1[3] * m2[1],
		m1[0] * m2[2] + m1[2] * m2[3],
		m1[1] * m2[2] + m1[3] * m2[3],
		m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
		m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
	];
}

export function textContentToElements(
	content: PdfTextContentLike,
	viewport: PdfViewportLike,
	pageId: string,
): TextElement[] {
	const styles = content.styles ?? {};
	const elements: TextElement[] = [];
	const vpTransform = viewport.transform;

	for (const raw of content.items.slice(0, MAX_TEXT_ITEMS_PER_PAGE)) {
		const item = raw as {
			str?: string;
			transform?: number[];
			width?: number;
			height?: number;
			fontName?: string;
		};
		const str = typeof item.str === "string" ? item.str : "";
		if (!str.trim() || !item.transform || item.transform.length < 6) continue;

		const tx = multiplyTransform(vpTransform, item.transform);
		const fontSize = Math.hypot(tx[2] ?? 0, tx[3] ?? 0);
		if (!Number.isFinite(fontSize) || fontSize < 0.5) continue;

		const style = item.fontName ? styles[item.fontName] : undefined;
		const ascent =
			style?.ascent && style.ascent > 0 ? style.ascent : DEFAULT_ASCENT;
		const left = tx[4] ?? 0;
		const top = (tx[5] ?? 0) - fontSize * ascent;
		const width = item.width ?? str.length * fontSize * 0.5;
		const height = Math.max(
			fontSize,
			fontSize * (ascent - (style?.descent ?? 0)),
		);
		const angleRad = Math.atan2(tx[1] ?? 0, tx[0] ?? 1);
		const rotation = Math.abs(angleRad) < 0.01 ? 0 : (angleRad * 180) / Math.PI;

		elements.push({
			id: newId("el"),
			type: "text",
			pageId,
			x: left,
			y: top,
			width: Math.max(1, width),
			height: Math.max(1, height),
			rotation,
			flow: "locked",
			text: str,
			fontFamily: style?.fontFamily || "Helvetica, Arial, sans-serif",
			fontSize,
			fontWeight: "normal",
			fontStyle: "normal",
			underline: false,
			fill: PDF_TEXT_HIT_FILL,
			lineHeight: 1,
			textAlign: "left",
			source: "pdf-text",
		});
	}

	return elements;
}
