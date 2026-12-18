/**
 * One language's messages, with English underneath so a key a language has
 * not translated yet shows in English. Used by each request's config
 * (lib/i18n/request.ts) and by server code that needs another language's text
 * than the reader's (lib/pages/store.ts, the homepage seed for /admin).
 */

import en from "./messages/en";
import { DEFAULT_LOCALE, type Locale } from "./locales";

export type Messages = Record<string, unknown>;

function withEnglishFallback(base: Messages, overlay: Messages): Messages {
	const out: Messages = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		const under = base[key];
		out[key] =
			value && typeof value === "object" && under && typeof under === "object"
				? withEnglishFallback(under as Messages, value as Messages)
				: value;
	}
	return out;
}

/** Each language's messages, loaded only when a request needs it. */
const LOADERS: Record<Locale, () => Promise<{ default: Messages }>> = {
	en: async () => ({ default: en }),
	es: () => import("./messages/es"),
	fr: () => import("./messages/fr"),
	it: () => import("./messages/it"),
	pt: () => import("./messages/pt"),
	hi: () => import("./messages/hi"),
	ja: () => import("./messages/ja"),
	zh: () => import("./messages/zh"),
};

export async function loadMessages(locale: Locale): Promise<Messages> {
	if (locale === DEFAULT_LOCALE) return en;
	const own = (await LOADERS[locale]()).default;
	return withEnglishFallback(en, own);
}
