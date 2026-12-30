/**
 * video-template/text-clean.ts — Strip "LLM filler" from generated copy.
 *
 * Ported and adapted from grog3Pro.py `clean_text()`. Local instruction-tuned
 * models love to prefix output with "Sure, here is…", restate the task, or wrap
 * content in markdown. This scrubs those artifacts so slide copy reads clean.
 */

// An opener is filler only when it runs up to a colon ("Sure, here is your
// caption: …"). The same words with no colon are real copy ("The following
// week we shipped it."), and a colon inside a time (10:30) is not the end of one.
const OPENER_END = String.raw`[^:\n]{0,60}:(?:\s+|$)`;
const BAD_PATTERNS: RegExp[] = [
	new RegExp(String.raw`^\s*sure[,!]?\s+here` + OPENER_END, "i"),
	new RegExp(String.raw`^\s*certainly[,!]?` + OPENER_END, "i"),
	new RegExp(String.raw`^\s*here(?:'s| is| are)\b` + OPENER_END, "i"),
	new RegExp(String.raw`^\s*below (?:is|are)\b` + OPENER_END, "i"),
	new RegExp(String.raw`^\s*the following\b` + OPENER_END, "i"),
	new RegExp(String.raw`^\s*in this slide\b` + OPENER_END, "i"),
	new RegExp(String.raw`^\s*this slide\b` + OPENER_END, "i"),
	/\bas an ai language model\b.*/i,
	/\bi(?:'m| am) an ai\b.*/i,
];

/** The marks Markdown puts around words. One that follows a letter opens nothing, and "_" none in a handle, a tag or an address. */
const EMPHASIS = [
	// **bold** and ***both***, over a line break too
	/(?<![\w*])\*{2,3}(?=\S)((?:.|\n(?!\n))+?)(?<=\S)\*{2,3}(?!\*)/g,
	// __bold__
	/(?<![\w@#/.])__(?=\S)(.+?)(?<=\S)__(?!\w)/g,
	// *italic*
	/(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g,
	// _italic_
	/(?<![\w@#/.])_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g,
];

/**
 * A text without Markdown's **bold** and *italic* marks, or a ** left with no partner. What is no
 * Markdown stays: snake_case, "f**k", @_ana_, 2 * 3.
 */
export function withoutEmphasis(text: string): string {
	return EMPHASIS.reduce((left, mark) => left.replace(mark, "$1"), text).replace(/(?<![\w*])\*{2,}/g, "");
}

/**
 * Clean a single block of LLM output text.
 *
 * - Removes leading filler phrases and AI disclaimers.
 * - Strips markdown emphasis / bullet / heading markers and stray citations.
 * - Collapses whitespace.
 */
export function cleanLlmText(input: string): string {
	if (!input || typeof input !== "string") return "";
	let text = input.trim();

	// Strip code fences the model sometimes wraps content in.
	text = text.replace(/^```[a-z]*\n?/i, "").replace(/```$/i, "");

	for (const pat of BAD_PATTERNS) {
		text = text.replace(pat, "");
	}

	// Remove Markdown only where it is Markdown, so snake_case, #1 and a > b stay.
	// Code backticks.
	text = text.replace(/`+/g, "");
	// A heading's # and a quote's > at the start of a line.
	text = text.replace(/^[\t ]*#{1,6}[\t ]+/gm, "").replace(/^[\t ]*(?:>[\t ]?)+/gm, "");
	text = withoutEmphasis(text);
	// Leading list markers on each line ("- ", "* ", "1. ", "• ").
	text = text.replace(/^[\t ]*(?:[-•*]|\d+[.)])\s+/gm, "");
	// Bracketed numeric citations like [1] [23].
	text = text.replace(/\[\s*\d+\s*\]/g, "");
	// Collapse whitespace (keep single spaces; trim).
	text = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();

	return text;
}

/** Clean text and clamp to a maximum character length on a word boundary. */
export function cleanAndClamp(input: string, maxChars: number): string {
	const cleaned = cleanLlmText(input);
	if (cleaned.length <= maxChars) return cleaned;
	const slice = cleaned.slice(0, maxChars);
	const lastSpace = slice.lastIndexOf(" ");
	return (lastSpace > maxChars * 0.6 ? slice.slice(0, lastSpace) : slice).trim();
}

/**
 * The last full stop at or before `limit` that ends a sentence: one followed by
 * a space or the end of the text. The point in 3.14 is not one. -1 when none.
 */
function lastSentenceEnd(text: string, limit: number): number {
	for (let i = Math.min(limit, text.length - 1); i > 0; i--) {
		if (text[i] === "." && (i === text.length - 1 || /\s/.test(text[i + 1]))) return i;
	}
	return -1;
}

/**
 * Split a long paragraph into chunks no longer than maxChars, breaking on
 * sentence boundaries where possible (ported from grog3Pro `split_into_chunks`).
 */
export function splitIntoChunks(text: string, maxChars = 700): string[] {
	const clean = cleanLlmText(text);
	if (clean.length <= maxChars) return clean ? [clean] : [];

	const chunks: string[] = [];
	let rest = clean;
	while (rest.length > maxChars) {
		let splitPos = lastSentenceEnd(rest, maxChars);
		if (splitPos <= 0) splitPos = rest.lastIndexOf(" ", maxChars);
		if (splitPos <= 0) splitPos = maxChars;
		chunks.push(rest.slice(0, splitPos + 1).trim());
		rest = rest.slice(splitPos + 1).trim();
	}
	if (rest) chunks.push(rest);
	return chunks.filter(Boolean);
}
