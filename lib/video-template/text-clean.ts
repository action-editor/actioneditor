/**
 * video-template/text-clean.ts — Strip "LLM filler" from generated copy.
 *
 * Ported and adapted from grog3Pro.py `clean_text()`. Local instruction-tuned
 * models love to prefix output with "Sure, here is…", restate the task, or wrap
 * content in markdown. This scrubs those artifacts so slide copy reads clean.
 */

const BAD_PATTERNS: RegExp[] = [
	/^\s*sure[,!]?\s+here.{0,40}?:?\s*/i,
	/^\s*certainly[,!]?.{0,40}?:?\s*/i,
	/^\s*here(?:'s| is)\s+(?:the|some|an|a)\b.{0,60}?:?\s*/i,
	/^\s*below is\b.{0,60}?:?\s*/i,
	/^\s*the following\b.{0,60}?:?\s*/i,
	/^\s*in this slide\b.{0,60}?:?\s*/i,
	/^\s*this slide\b.{0,60}?:?\s*/i,
	/\bas an ai language model\b.*/i,
	/\bi(?:'m| am) an ai\b.*/i,
];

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

	// Remove markdown emphasis, bullets, heading markers, smart quotes noise.
	text = text.replace(/[*_#`>]+/g, "");
	// Leading list markers on each line ("- ", "1. ", "• ").
	text = text.replace(/^[\t ]*(?:[-•]|\d+[.)])\s+/gm, "");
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
 * Split a long paragraph into chunks no longer than maxChars, breaking on
 * sentence boundaries where possible (ported from grog3Pro `split_into_chunks`).
 */
export function splitIntoChunks(text: string, maxChars = 700): string[] {
	const clean = cleanLlmText(text);
	if (clean.length <= maxChars) return clean ? [clean] : [];

	const chunks: string[] = [];
	let rest = clean;
	while (rest.length > maxChars) {
		let splitPos = rest.lastIndexOf(".", maxChars);
		if (splitPos <= 0) splitPos = rest.lastIndexOf(" ", maxChars);
		if (splitPos <= 0) splitPos = maxChars;
		chunks.push(rest.slice(0, splitPos + 1).trim());
		rest = rest.slice(splitPos + 1).trim();
	}
	if (rest) chunks.push(rest);
	return chunks.filter(Boolean);
}
