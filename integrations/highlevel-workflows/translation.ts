/**
 * What a translation step asks for, checked before anything runs: for a paid run (paid.ts) and for
 * one that a machine of the location's or its agency's makes with no AI key (actions.ts). The models
 * that only translate (lib/fleet/machine-translate.ts) know the languages of the step's list and have
 * to be told which of them a text is in.
 *
 * Pure: no I/O.
 */

import { hasWords, textLanguage } from "@/lib/translate/text-language";
import { LANGUAGE_CHOICES } from "./catalog";
import { languagesOf, text } from "./logic";

export interface TranslationRules {
	/** What a refusal calls it: "A paid translation". */
	called: string;
	/** The characters of a text it takes, and what to do about a longer one. */
	most: number;
	longer: string;
	/** Whether what translates has to be told the language of the text. An AI sees it by itself. */
	told: boolean;
}

/** The step's input with the language its text is in, as far as it is known, and how many languages are left to make; or what is wrong with it, as a sentence. */
export function translationInput(data: Record<string, unknown>, rules: TranslationRules): { data: Record<string, unknown>; toMake: number } | { wrong: string } {
	const words = text(data.text);
	if (!words) return { wrong: "Text is required." };
	if (words.length > rules.most) {
		return { wrong: `${rules.called} takes at most ${rules.most.toLocaleString("en-US")} characters, and this text has ${words.length.toLocaleString("en-US")}. ${rules.longer}` };
	}
	const into = languagesOf(data);
	if (into.length === 0) return { wrong: "Pick at least one language." };
	// Both are written into the question to an AI: what is not in the list is refused, or a step could ask it anything.
	const from = text(data.source).toLowerCase();
	const listed = (code: string) => LANGUAGE_CHOICES.some((c) => c.value === code);
	const names = LANGUAGE_CHOICES.map((c) => c.label).join(", ");
	if (!into.every(listed)) return { wrong: `${rules.called} is into ${names} only.` };
	if (from && !listed(from)) return { wrong: `${rules.called} is from ${names} only. Pick one of them, or leave From empty.` };
	// An emoji, a number or an address is the same in every language: it comes back as it is.
	if (!hasWords(words)) return { data: { ...data, languages: into }, toMake: 0 };
	const source = from || (rules.told ? textLanguage(words) : "");
	if (!source && rules.told) return { wrong: "Which language this text is in could not be told for certain. Choose it under From in the step." };
	// Nor is a text translated into its own language.
	return { data: { ...data, languages: into, source }, toMake: into.filter((code) => code !== source).length };
}
