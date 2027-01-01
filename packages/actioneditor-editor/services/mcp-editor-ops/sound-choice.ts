/**
 * Which sound of the built-in library fits what is said of it.
 *
 * An id cannot be guessed, and an `add` often says what kind of sound it is to be instead: `{op:"add",
 * category:"music", subcategory:"upbeat"}` failed for want of an id (Qwen 3.5 4B, 2026-12-31).
 *
 * Pure.
 */

import type { SoundItem } from "@actioneditor/core";
import { pickMusicBed } from "../../editor/generate/music-bed";

/** They say that it is a sound, and not which one. */
const SAYS_NOTHING = new Set("a an and audio background effect effects for loop music of sfx some song sound sounds soundtrack the track tune with".split(" "));

const wordsOf = (text: string): string[] =>
	text
		.toLowerCase()
		.replace(/\b(lo|hip|sci)[- ](fi|hop)\b/g, "$1$2")
		.split(/[^\p{L}\p{N}]+/u)
		.filter((word) => word && !SAYS_NOTHING.has(word));

/** "Whooshes" is "whoosh". */
const alike = (a: string, b: string): boolean => a === b || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a)));

/** The sound that fits most of `said`: by its name first, then its kind and mood, then its tags. Null when none does. */
export function soundAsSaid(sounds: readonly SoundItem[], said: readonly string[]): SoundItem | null {
	const asked = [...new Set(said.flatMap(wordsOf))];
	if (!asked.length) return sounds.every(({ category }) => category === "music") ? pickMusicBed(sounds) : sounds.length === 1 ? sounds[0] : null;
	const fits = ({ name, subcategory, mood = [], tags }: SoundItem): number => {
		const [named, kinds, tagged] = [[name], [subcategory ?? "", ...mood], tags].map((texts) => texts.flatMap(wordsOf));
		const has = (words: readonly string[], one: string) => words.some((word) => alike(word, one));
		const found = asked.reduce((sum, one) => sum + (has(named, one) ? 3 : has(kinds, one) ? 2 : has(tagged, one) ? 1 : 0), 0);
		if (!found) return 0;
		const itsName = wordsOf(name).join(" ") === asked.join(" ") ? 3 : 0;
		// A whole track before a loop, and "calm" before "calm and playful".
		return found + itsName + (tags.includes("full") ? 2 : 0) - mood.filter((one) => !has(asked, one)).length / 10;
	};
	const [best] = sounds.map((sound) => ({ sound, fit: fits(sound) })).sort((a, b) => b.fit - a.fit);
	return best && best.fit > 0 ? best.sound : null;
}
