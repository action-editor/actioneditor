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
const UNSPACED_SIGN = new RegExp(UNSPACED.source, "u");
const NEEDLESS_SPACE = new RegExp(`(?<=${UNSPACED.source}) | (?=${UNSPACED.source})`, "gu");

/** The words of a text, lower case, cut at everything that is not a letter or a digit ("don't" is "don" and "t"). */
export function wordsIn(text: string): string[] {
	return text.toLowerCase().match(WORD) ?? [];
}

/** The words of a text, lower case, without apostrophes ("don't" is "dont"). */
export function plainWords(text: string): string[] {
	return wordsIn(text.replace(/[’']/g, ""));
}

/** A text's words as one line to compare with another's: a space only where the script writes one. */
export function plainText(text: string): string {
	return plainWords(text).join(" ").replace(NEEDLESS_SPACE, "");
}

/** Whether a text has a sign of a script that puts no spaces between words. */
export function hasUnspaced(text: string): boolean {
	return UNSPACED_SIGN.test(text);
}

/** Finds words by a dictionary where the script writes no spaces. A browser without it cuts between signs. */
const splitter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

/**
 * The last place in a text, `limit` at most, where a cut goes through no word and no hashtag: at a
 * space, or in a script without spaces, where the next word begins. 0 when the text up to there is
 * one word.
 */
export function lastWordEnd(text: string, limit: number): number {
	if (limit >= text.length) return text.length;
	if (/\s/.test(text.charAt(limit))) return limit;
	const space = Math.max(0, text.slice(0, limit).search(/\s\S*$/));
	if (!hasUnspaced(text.slice(space, limit))) return space;
	// Read on past the limit, so the word it falls in is seen whole.
	const run = text.slice(space, limit + 40);
	const words = splitter ? Array.from(splitter.segment(run), (part) => part.segment) : (run.match(/\P{M}\p{M}*/gu) ?? []);
	let end = space;
	let at = space;
	let before = "";
	for (const word of words) {
		if (at > limit) break;
		// Only beside such a script: the parts of a web address are words too.
		if (hasUnspaced(before) || (before && hasUnspaced(word))) end = at;
		at += word.length;
		before = word;
	}
	for (const tag of text.matchAll(HASHTAGS)) {
		if (tag.index < end && end < tag.index + tag[0].length) return tag.index;
	}
	return end;
}

/** The words of a text to search for, lower case. Where the script writes no spaces the dictionary finds them, and without one every two signs are a word. */
export function searchWords(text: string): string[] {
	return wordsIn(text).flatMap((word) => {
		if (!hasUnspaced(word)) return [word];
		if (splitter) return Array.from(splitter.segment(word)).flatMap((part) => (part.isWordLike ? [part.segment] : []));
		const signs = word.match(/\P{M}\p{M}*/gu) ?? [];
		return signs.length < 2 ? signs : signs.slice(1).map((sign, i) => signs[i] + sign);
	});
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
