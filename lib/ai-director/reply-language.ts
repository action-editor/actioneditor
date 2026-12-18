/**
 * The AI Director in the app's language.
 *
 * Prompts stay English. One line names the language the user reads the app
 * in, so the model answers in it; the spoken reply then uses a Kokoro voice of
 * that language (its id's first letter picks the G2P rules in
 * lib/speech-g2p) unless the user chose a voice. Canned hub bubbles keep their
 * English for the model: hub-history.ts.
 */

import { DEFAULT_LOCALE, isLocale, type Locale } from "../i18n/locales";
import { detectScriptLang } from "../speech/script-lang";

/** The voice a reply is spoken with when nobody picked one (settings default too). */
export const DEFAULT_REPLY_VOICE = "af_heart";

/** A Kokoro v1.0 voice per language (public/cfs-web/kokoro-engine.js KOKORO_VOICE_IDS). */
export const REPLY_VOICE_BY_LANG: Record<string, string> = {
	en: DEFAULT_REPLY_VOICE,
	es: "ef_dora",
	fr: "ff_siwis",
	it: "if_sara",
	pt: "pf_dora",
	hi: "hf_alpha",
	ja: "jf_alpha",
	zh: "zf_xiaobei",
};

/** English names, for the one prompt line. */
const LANGUAGE_NAME: Record<Locale, string> = {
	en: "English",
	es: "Spanish",
	fr: "French",
	it: "Italian",
	pt: "Brazilian Portuguese",
	hi: "Hindi",
	ja: "Japanese",
	zh: "Simplified Chinese",
};

/** The app's language in this tab: the root layout sets `<html lang>`. English elsewhere. */
export function directorUiLocale(): Locale {
	if (typeof document === "undefined") return DEFAULT_LOCALE;
	const lang = (document.documentElement?.lang || "").toLowerCase();
	if (isLocale(lang)) return lang;
	const base = lang.split("-")[0];
	return isLocale(base) ? base : DEFAULT_LOCALE;
}

/** One line for a system prompt naming the user's language. Empty for English. */
export function directorLanguageLine(locale: string = directorUiLocale()): string {
	if (!isLocale(locale) || locale === "en") return "";
	const name = LANGUAGE_NAME[locale];
	return `The user reads the app in ${name}: write what you say to them in ${name}. Tool names, ids and tool lines stay as they are.`;
}

/** `system` with the language line appended when the app is not in English. */
export function withDirectorLanguage(system: string, locale?: string): string {
	const line = directorLanguageLine(locale ?? directorUiLocale());
	return line ? `${system}\n${line}` : system;
}

/**
 * The voice to speak a reply with. An explicit choice (anything but the stock
 * default) always wins. Otherwise the reply's own script decides when it is
 * clear (kana, hanzi, Devanagari, or a Latin language's common words), and the
 * app's language when it is not.
 */
export function replyVoiceFor(opts: { voiceId?: string | null; locale?: string | null; text?: string | null }): string {
	const chosen = String(opts.voiceId || "").trim();
	if (chosen && chosen !== DEFAULT_REPLY_VOICE) return chosen;
	const locale = isLocale(opts.locale) ? opts.locale : DEFAULT_LOCALE;
	let lang: string = locale;
	const detected = detectScriptLang(opts.text);
	// detectScriptLang calls Latin text with no clear words English, so an
	// "en" there is a guess: keep the app's language unless it needs a script
	// the text does not have.
	if (detected && detected !== "en") lang = detected;
	else if (detected === "en" && (locale === "ja" || locale === "zh" || locale === "hi")) lang = "en";
	// Kanji alone reads as Chinese; in a Japanese app it is Japanese.
	if (lang === "zh" && locale === "ja") lang = "ja";
	return REPLY_VOICE_BY_LANG[lang] ?? DEFAULT_REPLY_VOICE;
}
