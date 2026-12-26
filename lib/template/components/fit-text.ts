import { breakParagraph } from "@/packages/actioneditor-core/src/text/line-breaks";
import type { ZoneRect } from "./types";

/** Line height the canvas text engine draws with, as a multiple of font size. */
export const LINE_HEIGHT = 1.2;

/**
 * Letter widths as multiples of the font size, measured in Inter at its heaviest, the widest face a
 * Look uses. Decks are composed on the server, which has no canvas to measure with. One average for
 * every letter made "WOW" half its real width, and it ran off both sides of a vertical video.
 */
const LETTER_WIDTHS: ReadonlyArray<readonly [letters: string, width: number]> = [
	[" iIjl", 0.3],
	[".,:;'’!()/|t", 0.4],
	["1fr-", 0.47],
	["acekszxEFJL7?\"“”*", 0.62],
	["bdghnopquvy25", 0.65],
	["BPRSTZ34689&$#+", 0.7],
	["ACDGHKNOQUVXY0", 0.79],
	["mw", 0.94],
	["MW%@—…", 1.1],
];
const WIDTH_OF = new Map(LETTER_WIDTHS.flatMap(([letters, width]) => [...letters].map((c) => [c, width] as const)));

function letterWidth(char: string): number {
	// An accent or a joiner is drawn over its letter.
	if (/[\p{Mn}\u200d]/u.test(char)) return 0;
	if (/\p{Extended_Pictographic}/u.test(char)) return 1.3;
	// "é" is as wide as "e"; CJK, kana and hangul fill a square.
	return WIDTH_OF.get(char.normalize("NFD")[0] ?? char) ?? (/[⺀-鿿가-힯豈-﫿＀-￯]/.test(char) ? 1 : 0.75);
}

/**
 * How a text wraps, estimated: its lines in a box `widthPx` wide at a font size, and the widest of
 * them in pixels. Lines break where the text engine breaks them, so a long word is wider than its box.
 */
export function textWrapper(text: string): (fontSize: number, widthPx: number) => { lines: number; widest: number } {
	const paragraphs = text
		.trim()
		.split("\n")
		.map((para) => {
			// The width of everything before each character.
			const before = [0];
			for (const char of para) {
				const end = (before[before.length - 1] ?? 0) + letterWidth(char);
				for (let i = 0; i < char.length; i++) before.push(end);
			}
			return { para, before };
		});
	return (fontSize, widthPx) => {
		let lines = 0;
		let widest = 0;
		for (const { para, before } of paragraphs) {
			const width = (start: number, end: number) => (before[end] - before[start]) * fontSize;
			for (const line of breakParagraph(para, (start, end) => width(start, end) <= widthPx)) {
				lines += 1;
				widest = Math.max(widest, width(line.start, line.end));
			}
		}
		return { lines, widest };
	};
}

/**
 * The largest font size, in steps of 2 px down from `maxPx`, at which `text` stays inside the zone:
 * at most `maxLines` lines (or one for each line it is written in), no taller than the zone, and no
 * word wider than it.
 */
export function fitFontSize(
	text: string,
	zone: ZoneRect,
	canvasHeight: number,
	opts?: { maxLines?: number; minPx?: number; maxPx?: number; canvasWidth?: number },
): { fontSize: number; lineCount: number } {
	const minPx = opts?.minPx ?? 18;
	const maxPx = opts?.maxPx ?? Math.round(canvasHeight * zone.h * 0.55);
	// The zone's width in pixels. Without the canvas width a 1080-wide frame
	// is assumed, which sized a 16:9 column's text for half its real width.
	const zoneWidthPx = Math.max(80, zone.w * (opts?.canvasWidth ?? 1080));
	const zoneHeightPx = Math.max(24, zone.h * canvasHeight);
	const maxLines = Math.max(opts?.maxLines ?? 3, text.trim().split("\n").length);
	const wrap = textWrapper(text);
	const fits = (fontSize: number) => {
		const { lines, widest } = wrap(fontSize, zoneWidthPx);
		return lines <= maxLines && widest <= zoneWidthPx && lines * fontSize * LINE_HEIGHT <= zoneHeightPx;
	};
	// A size that fits still fits when smaller, so halve the steps instead of trying each.
	let steps = 0;
	let last = Math.max(0, Math.ceil((maxPx - minPx) / 2));
	while (steps < last) {
		const middle = Math.floor((steps + last) / 2);
		if (fits(maxPx - 2 * middle)) last = middle;
		else steps = middle + 1;
	}
	const fontSize = Math.max(minPx, maxPx - 2 * steps);
	return { fontSize, lineCount: wrap(fontSize, zoneWidthPx).lines };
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
