/**
 * Words and hashtags of a text in any script. Two things go wrong otherwise: the vowel signs of
 * हिन्दी are marks, not letters, so cutting at everything that is not a letter leaves "ह न द"; and
 * Japanese, Chinese and Thai put no spaces between words, so cutting at spaces finds one in a sentence.
 */

/** A letter with the marks and joiners on it. A mark on its own, such as the one an emoji ends with, is no word. */
const LETTER = "\\p{L}[\\p{M}\\u200C\\u200D]*";
const WORD = new RegExp(`(?:${LETTER}|\\p{N})+`, "gu");
const TAG = new RegExp(`(?:${LETTER}|[\\p{N}_])+`, "gu");
/** A hashtag in running text, its text in a group, for a RegExp with the "u" flag. Japanese keyboards type "＃". */
export const HASHTAG = `[#＃](${TAG.source})`;
const HASHTAGS = new RegExp(HASHTAG, "gu");
const UNSPACED = /[\p{sc=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/gu;
const NEEDLESS_SPACE = new RegExp(`(?<=${UNSPACED.source}) | (?=${UNSPACED.source})`, "gu");

/** The words of a text, lower case, without apostrophes ("don't" is "dont"). */
export function plainWords(text: string): string[] {
	return text.toLowerCase().replace(/[’']/g, "").match(WORD) ?? [];
}

/** A text's words as one line to compare with another's: a space only where the script writes one. */
export function plainText(text: string): string {
	return plainWords(text).join(" ").replace(NEEDLESS_SPACE, "");
}

/** How many words a person reads. In a script without spaces, two signs count as one. */
export function wordCount(text: string): number {
	const letters = text.replace(/[^\p{L}\p{N}\s]+/gu, "");
	const signs = letters.match(UNSPACED)?.length ?? 0;
	return Math.ceil(signs / 2) + letters.replace(UNSPACED, " ").split(/\s+/).filter(Boolean).length;
}

/** A phrase four times or more in a row. */
const LOOP = /(.{1,80}?)(?: ?\1){3,}/gu;

/**
 * A text without what it says four times or more in a row, and without its punctuation. Speech
 * recognition goes round like that over music or silence: "अपने अपने अपने अपने अपने".
 */
export function withoutLoops(text: string): string {
	return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]+/gu, "").replace(/\s+/g, " ").replace(LOOP, "");
}

/** The hashtags a text holds, without "#". */
export function hashtagsIn(text: string): string[] {
	return Array.from(text.matchAll(HASHTAGS), (m) => m[1]);
}

/** The parts of a text that can stand in a hashtag: letters with their marks, digits and "_". */
export function tagParts(text: string): string[] {
	return text.match(TAG) ?? [];
}

/**
 * The tags of a list, without "#" and what a hashtag cannot hold: "#a #b", "a, b", "#パン、#学生" and
 * "#面包#食物" are two each, and "#co-op!" is "coop".
 */
export function splitHashtags(list: string): string[] {
	return list
		.split(/[\s#＃,;、，､；،؛]+/)
		.map((tag) => tagParts(tag).join(""))
		.filter(Boolean);
}
