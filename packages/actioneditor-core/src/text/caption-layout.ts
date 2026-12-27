/**
 * caption-layout.ts — where each word of a karaoke caption sits on its line.
 *
 * Karaoke enlarges the word being spoken. Both renderers advanced the cursor by
 * the word's *unenlarged* width, so the popped word grew into its neighbour and
 * "particle effects" was drawn as "particleeffects" for exactly as long as one of
 * those two words was active. Only at some timestamps, which is why it survived
 * several passes of looking at rendered frames.
 *
 * Growing the gap only while a word is popped would fix the overlap and make the
 * line jump sideways on every word, so the room is reserved for the whole line
 * up front: the gap between two words is a space plus whatever the larger of them
 * needs when it pops. Positions are then the same at every timestamp, and the
 * only thing that changes over time is which word is big.
 */

/**
 * How much bigger the active word is drawn.
 *
 * Shared because preview used 1.15 and export used 1.1: the same caption grew by
 * a different amount depending on which one you were looking at, so a line that
 * fit in the editor could still collide in the MP4.
 */
export const CAPTION_ACTIVE_POP = 1.15;

/**
 * The most the "pop" animation enlarges a word: it overshoots CAPTION_ACTIVE_POP
 * by a tenth of the growth (an ease-out-back) on its way there.
 */
export const CAPTION_POP_PEAK = 1 + (CAPTION_ACTIVE_POP - 1) * 1.1;

/**
 * How much the active word grows in a given caption animation, so the layout can
 * reserve that room whether or not this particular renderer animates the size.
 * Keyed on the style so the reservation is a property of the caption rather than
 * of the moment it is drawn at.
 */
export function captionPopScale(style: string | undefined): number {
	switch (style) {
		case "word-highlight":
		// ShotStack's name for it, which a caption written before the names were
		// reconciled may still carry.
		case "highlight":
			return CAPTION_ACTIVE_POP;
		case "pop":
			// The word springs a little past its resting size before it settles.
			return CAPTION_POP_PEAK;
		case "karaoke":
			return 1.05;
		default:
			// word-by-word draws one word, typewriter reveals characters, bounce moves
			// vertically, fade and slide only bring a word in: none of them widen one.
			return 1;
	}
}

/** Just the part of `measureText` these layouts need. */
export interface TextMeasurer {
	measureText(text: string): { width: number };
}

/**
 * The advance width of a space in the context's current font.
 *
 * Measured on its own — and, when a canvas implementation reports nothing for
 * whitespace alone, as the difference two letters apart. A zero here is what
 * pushes words together, so it falls back rather than laying out with no gap.
 */
export function spaceWidth(ctx: TextMeasurer): number {
	const direct = ctx.measureText(" ").width;
	if (direct > 0) return direct;
	const spanned = ctx.measureText("n n").width - 2 * ctx.measureText("n").width;
	return spanned > 0 ? spanned : ctx.measureText("n").width / 3;
}

/**
 * Scripts written without spaces between words: Han (Chinese, Japanese kanji),
 * kana, Thai, Lao, Khmer and Myanmar, and the CJK punctuation that ends their
 * sentences. Whisper gives these one word per character or token.
 */
const UNSPACED = /[\u3000-\u303f\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/u;

/**
 * Whether two caption words that follow each other have a space between them.
 * Not when the first ends, or the second starts, in a script written without
 * spaces ("今天" "我" reads 今天我, and "动画" "OK" reads 动画OK).
 */
export function captionWordsSpaced(before: string, after: string): boolean {
	const last = Array.from(before.trimEnd()).pop() ?? "";
	const first = Array.from(after.trimStart())[0] ?? "";
	return !(UNSPACED.test(last) || UNSPACED.test(first));
}

/** Caption words as one line of text, spaced the way their script is written. */
export function joinCaptionWords(texts: readonly string[]): string {
	let out = "";
	let last = "";
	for (let i = 0; i < texts.length; i++) {
		const t = texts[i].trim();
		if (!t) continue;
		out += last && captionWordsSpaced(last, t) ? ` ${t}` : t;
		last = t;
	}
	return out;
}

export interface CaptionRowLayout {
	/** Left edge of each word, relative to the start of the row. */
	readonly offsets: number[];
	/** First word's left edge to the last word's right edge, unpopped. */
	readonly width: number;
}

/**
 * Lay out one line of caption words, leaving room for whichever one is popped.
 *
 * `popScale` is the factor the active word is drawn at, growing from its centre;
 * pass 1 for a style that does not resize anything (the layout is then plain
 * words separated by spaces).
 */
export function layoutCaptionRow(
	widths: readonly number[],
	space: number,
	popScale: number,
	/** The words themselves: no space between two in a script written without one. */
	texts?: readonly string[],
): CaptionRowLayout {
	const grow = Math.max(0, popScale - 1) / 2;
	const offsets: number[] = [];
	let x = 0;
	for (let i = 0; i < widths.length; i++) {
		offsets.push(x);
		if (i === widths.length - 1) break;
		// Either neighbour can be the one that pops, so the gap has to satisfy the
		// hungrier of the two.
		const room = Math.max(widths[i], widths[i + 1]) * grow;
		const gap = texts && !captionWordsSpaced(texts[i] ?? "", texts[i + 1] ?? "") ? 0 : space;
		x += widths[i] + gap + room;
	}
	const width = widths.length === 0 ? 0 : x + widths[widths.length - 1];
	return { offsets, width };
}

/**
 * Where to draw a word so that enlarging it keeps its centre.
 *
 * A bigger font drawn from the same left edge grows to the right only, which is
 * the asymmetric version of the same collision.
 */
export function poppedWordX(
	x: number,
	width: number,
	drawnWidth: number,
): number {
	return x - (drawnWidth - width) / 2;
}
