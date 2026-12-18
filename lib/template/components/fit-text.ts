import type { ZoneRect } from "./types";

/** Line height the canvas text engine draws with, as a multiple of font size. */
export const LINE_HEIGHT = 1.2;

/** Estimate font size so `text` wraps to at most `maxLines` inside the zone. */
export function fitFontSize(
	text: string,
	zone: ZoneRect,
	canvasHeight: number,
	opts?: { maxLines?: number; minPx?: number; maxPx?: number; canvasWidth?: number },
): { fontSize: number; lineCount: number } {
	const maxLines = opts?.maxLines ?? 3;
	const minPx = opts?.minPx ?? 18;
	const maxPx = opts?.maxPx ?? Math.round(canvasHeight * zone.h * 0.55);
	const widthPx = Math.max(40, zone.w * (canvasHeight * (zone.w > 0 ? 1 : 1)));
	// The zone's width in pixels. Without the canvas width a 1080-wide frame
	// is assumed, which sized a 16:9 column's text for half its real width.
	const zoneWidthPx = Math.max(80, zone.w * (opts?.canvasWidth ?? 1080));
	const chars = Math.max(1, text.trim().length);
	const zoneHeightPx = Math.max(24, zone.h * canvasHeight);
	let fontSize = maxPx;
	let lineCount = 1;
	while (fontSize > minPx) {
		const charsPerLine = Math.max(
			8,
			Math.floor(zoneWidthPx / (fontSize * 0.52)),
		);
		lineCount = Math.max(1, Math.ceil(chars / charsPerLine));
		// The wrapped block has to fit the zone's height too: four bullets that
		// each wrapped to two lines ran off the bottom of the slide into the
		// caption band when only the line count was checked.
		const blockPx = lineCount * fontSize * LINE_HEIGHT;
		if (lineCount <= maxLines && blockPx <= zoneHeightPx) break;
		fontSize -= 2;
	}
	void widthPx;
	return { fontSize: Math.max(minPx, Math.min(maxPx, fontSize)), lineCount };
}

export function stackLineZone(
	parent: ZoneRect,
	index: number,
	count: number,
): ZoneRect {
	const n = Math.max(1, count);
	const h = parent.h / n;
	return {
		x: parent.x,
		y: parent.y + h * index,
		w: parent.w,
		h,
		align: parent.align,
	};
}
