/**
 * The AWS editor server's own pages (pages.ts) in the editor's languages. page-text.json holds each English text
 * (HTML allowed, {named} parts filled in by the page) in every other language; test/aws-editor-pages.test.ts checks
 * that every language has every text pages.ts and server.ts use, with the same tags and parts.
 */

import TEXT from "./page-text.json";

/** Each language in its own words, for the picker (the editor's languages, lib/i18n/locales.ts). */
export const PAGE_LANGS = {
	en: "English",
	es: "Español",
	fr: "Français",
	it: "Italiano",
	pt: "Português",
	hi: "हिन्दी",
	ja: "日本語",
	zh: "中文",
} as const;

export type PageLang = keyof typeof PAGE_LANGS;

const isLang = (code: string): code is PageLang => Object.hasOwn(PAGE_LANGS, code);

/** The picker's ae_lang cookie, else the first of the browser's languages the page has, else English. */
export function pageLang(acceptLanguage: string | undefined, cookie: string | undefined): PageLang {
	const picked = /(?:^|;\s*)ae_lang=([a-z]{2})\b/.exec(cookie || "")?.[1];
	if (picked && isLang(picked)) return picked;
	for (const part of String(acceptLanguage || "").split(",")) {
		const code = part.split(";")[0].trim().toLowerCase().split("-")[0];
		if (isLang(code)) return code;
	}
	return "en";
}

const DICT = TEXT as Partial<Record<PageLang, Record<string, string>>>;

/** english in lang, with its {parts} filled in (parts are HTML the caller escaped). A text with no translation stays English. */
export function t(lang: PageLang, english: string, parts: Record<string, string> = {}): string {
	const text = (lang !== "en" && DICT[lang]?.[english]) || english;
	return text.replace(/\{([a-zA-Z]\w*)\}/g, (whole, name: string) => (Object.hasOwn(parts, name) ? parts[name] : whole));
}
