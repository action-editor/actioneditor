/**
 * The languages the app's text comes in, and how a request picks one.
 * Safe for the browser and the server: it imports nothing that needs a request.
 *
 * Adding a language: add its code to LOCALES and LOCALE_NAMES, and a
 * `messages/<code>/` folder with the same files and keys as `messages/en/`,
 * and a loader for it in request.ts
 * (test/i18n-messages.test.ts checks that). A key missing from a language
 * shows in English (see request.ts).
 */

export const LOCALES = ["en", "es", "fr", "it", "pt", "hi", "ja", "zh"] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

/** Set by the language picker; read on every request. The name is the one next-intl gave it, kept so a saved choice still holds. */
export const LOCALE_COOKIE = "NEXT_LOCALE";

/** Each language in its own words, so a reader can find theirs. */
export const LOCALE_NAMES: Record<Locale, string> = {
	en: "English",
	es: "Español",
	fr: "Français",
	it: "Italiano",
	pt: "Português",
	hi: "हिन्दी",
	ja: "日本語",
	zh: "中文",
};

export function isLocale(value: unknown): value is Locale {
	return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

/** What a model is told to write in: the English name of a language of the app, and English for anything else. */
export const languageToWrite = (locale: unknown): string => new Intl.DisplayNames(["en"], { type: "language" }).of(isLocale(locale) ? locale : DEFAULT_LOCALE) ?? "English";

/**
 * The best supported language for an Accept-Language header, by quality.
 * `es-MX` matches `es`; anything unsupported falls back to English.
 */
export function matchAcceptLanguage(header: string | null | undefined): Locale {
	if (!header) return DEFAULT_LOCALE;
	const ranked = header
		.split(",")
		.map((part, index) => {
			const [tag, ...params] = part.trim().split(";");
			const q = params
				.map((p) => p.trim())
				.find((p) => p.startsWith("q="));
			const quality = q ? Number.parseFloat(q.slice(2)) : 1;
			return { tag: tag.trim().toLowerCase(), quality: Number.isFinite(quality) ? quality : 0, index };
		})
		.filter((entry) => entry.tag && entry.quality > 0)
		.sort((a, b) => b.quality - a.quality || a.index - b.index);
	for (const { tag } of ranked) {
		if (isLocale(tag)) return tag;
		const base = tag.split("-")[0];
		if (isLocale(base)) return base;
	}
	return DEFAULT_LOCALE;
}

/** The language for a request: the picker's cookie first, then the browser's languages. */
export function resolveLocale(
	cookieValue: string | null | undefined,
	acceptLanguage: string | null | undefined,
): Locale {
	if (isLocale(cookieValue)) return cookieValue;
	return matchAcceptLanguage(acceptLanguage);
}
