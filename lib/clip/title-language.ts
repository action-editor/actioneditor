/**
 * The language a clip idea's title and reason are written in.
 *
 * The questions to the model are in English, and without this so were the
 * answers: a Hindi talk got English titles, and with them an English post
 * title and description. The model has to be told, by the language's name and
 * next to what it fills in. Pure and client-safe.
 */

import { clearScriptLang, LANG_NAME } from "../speech/script-lang";

/**
 * "in Hindi", for a question that asks for a title. The language the pipeline
 * writes its post texts in comes first, then the one spoken in the video. Empty
 * for a video in English, so its questions stay as they were tested.
 */
export function titleLanguage(chosen: string | null | undefined, said: string): string {
	const spoken = clearScriptLang(said);
	const code = (chosen ?? "").trim().split("-")[0].toLowerCase();
	const language = Object.hasOwn(LANG_NAME, code) ? code : spoken;
	if (language) return language === "en" && (spoken === "en" || !said.trim()) ? "" : `in ${LANG_NAME[language]}`;
	return said.trim() ? "in the speaker's language" : "";
}

/** Room for an answer in that language: other scripts take a model several times the tokens English does. */
export function roomFor(tokens: number, language: string | undefined): number {
	return language ? tokens * 3 : tokens;
}
