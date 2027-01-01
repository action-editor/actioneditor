/**
 * Words that library code builds outside React: thrown errors, toasts,
 * sign-up reasons, the download question, notes a search returns. They
 * cannot reach the use-intl provider, and they are only shown in the
 * browser, so the language is the page's own (<html lang>, set by the root
 * layout from the same cookie and header the provider uses). Off the page,
 * in tests and on the server, they are English.
 *
 * Only these small areas are bundled here, for every language:
 * deviceFit (what a phone cannot run), browserAi (in-browser models:
 * the download question, vision index notes, translation errors) and
 * libraryText (the editor's services, stores and bridges: upload and
 * history toasts, job results).
 */

import { createTranslator } from "use-intl";
import { DEFAULT_LOCALE, isLocale, LOCALES, type Locale } from "./locales";
import enAi from "./messages/en/browserAi.json";
import enFit from "./messages/en/deviceFit.json";
import enLib from "./messages/en/libraryText.json";
import esAi from "./messages/es/browserAi.json";
import esFit from "./messages/es/deviceFit.json";
import esLib from "./messages/es/libraryText.json";
import frAi from "./messages/fr/browserAi.json";
import frFit from "./messages/fr/deviceFit.json";
import frLib from "./messages/fr/libraryText.json";
import hiAi from "./messages/hi/browserAi.json";
import hiFit from "./messages/hi/deviceFit.json";
import hiLib from "./messages/hi/libraryText.json";
import itAi from "./messages/it/browserAi.json";
import itFit from "./messages/it/deviceFit.json";
import itLib from "./messages/it/libraryText.json";
import jaAi from "./messages/ja/browserAi.json";
import jaFit from "./messages/ja/deviceFit.json";
import jaLib from "./messages/ja/libraryText.json";
import ptAi from "./messages/pt/browserAi.json";
import ptFit from "./messages/pt/deviceFit.json";
import ptLib from "./messages/pt/libraryText.json";
import zhAi from "./messages/zh/browserAi.json";
import zhFit from "./messages/zh/deviceFit.json";
import zhLib from "./messages/zh/libraryText.json";

type Area = "deviceFit" | "browserAi" | "libraryText";
type AreaMessages = { deviceFit: typeof enFit; browserAi: typeof enAi; libraryText: typeof enLib };

const MESSAGES: Record<Locale, AreaMessages> = {
	en: { deviceFit: enFit, browserAi: enAi, libraryText: enLib },
	es: { deviceFit: esFit, browserAi: esAi, libraryText: esLib },
	fr: { deviceFit: frFit, browserAi: frAi, libraryText: frLib },
	it: { deviceFit: itFit, browserAi: itAi, libraryText: itLib },
	pt: { deviceFit: ptFit, browserAi: ptAi, libraryText: ptLib },
	hi: { deviceFit: hiFit, browserAi: hiAi, libraryText: hiLib },
	ja: { deviceFit: jaFit, browserAi: jaAi, libraryText: jaLib },
	zh: { deviceFit: zhFit, browserAi: zhAi, libraryText: zhLib },
};

/** The page's language, or English outside the browser. */
export function pageLocale(): Locale {
	if (typeof document === "undefined") return DEFAULT_LOCALE;
	const lang = document.documentElement?.lang;
	return isLocale(lang) ? lang : DEFAULT_LOCALE;
}

function textIn(locale: Locale, area: Area, key: string, values?: Record<string, string | number>): string {
	const t = createTranslator({ locale, messages: MESSAGES[locale] as never, namespace: area as never });
	return t(key as never, values as never);
}

/** A line under `area`, in the page's language. */
export function pageText(area: Area, key: string, values?: Record<string, string | number>): string {
	return textIn(pageLocale(), area, key, values);
}

/** A line under deviceFit, in the page's language. */
export function deviceFitText(key: string, values?: Record<string, string | number>): string {
	return pageText("deviceFit", key, values);
}

/** A line under browserAi, in the page's language. */
export function browserAiText(key: string, values?: Record<string, string | number>): string {
	return pageText("browserAi", key, values);
}

/** The same in every language the app is shown in: a saved chat may be in another one than the page is now. */
export const browserAiTexts = LOCALES.map((locale) => (key: string, values?: Record<string, string | number>): string => textIn(locale, "browserAi", key, values));

/** A line under libraryText (editor services, stores and bridges: toasts, notices), in the page's language. */
export function libraryTextText(key: string, values?: Record<string, string | number>): string {
	return pageText("libraryText", key, values);
}

/** A language code ("es") as its name in the page's language ("español"); the code when the browser cannot name it. */
export function pageLanguageName(code: string): string {
	try {
		return new Intl.DisplayNames([pageLocale()], { type: "language" }).of(code) ?? code;
	} catch {
		return code;
	}
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

/** formatBytes (lib/browser-ai/types.ts) in the page's language: "2,4 Go" in French. */
export function pageBytes(bytes: number): string {
	const number = (n: number) => new Intl.NumberFormat(pageLocale(), { useGrouping: false, maximumFractionDigits: 1 }).format(n);
	if (!Number.isFinite(bytes) || bytes <= 0) return deviceFitText("mb", { n: number(0) });
	if (bytes >= GiB) {
		const gb = bytes / GiB;
		return deviceFitText("gb", { n: number(gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10) });
	}
	return deviceFitText("mb", { n: number(Math.max(1, Math.round(bytes / MiB))) });
}

/** The raw message of `key` in every language: for code that recognizes a line by its words. */
export function pageTextInEveryLocale(area: Area, key: string): string[] {
	return LOCALES.map((locale) => {
		let node: unknown = MESSAGES[locale][area];
		for (const part of key.split(".")) node = (node as Record<string, unknown> | undefined)?.[part];
		return typeof node === "string" ? node : "";
	}).filter(Boolean);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A regular expression for a message with its `{name}` placeholders as named
 * groups. Only plain `{name}` placeholders: no plural or select.
 */
export function messagePattern(message: string): RegExp {
	let re = "";
	let last = 0;
	for (const m of message.matchAll(/\{(\w+)\}/g)) {
		re += `${escapeRe(message.slice(last, m.index))}(?<${m[1]}>.+?)`;
		last = (m.index ?? 0) + m[0].length;
	}
	return new RegExp(`^${re}${escapeRe(message.slice(last))}$`);
}

/**
 * An English line the code keeps in English (a constant other code compares,
 * a label another check reads) in the page's language: the key under
 * `area.section` whose English matches it, with the values it captured, each
 * passed through `mapValue`. The line as it came when no message matches.
 */
export function translateKnownEnglish(
	area: Area,
	section: string,
	english: string,
	mapValue: (name: string, value: string) => string = (_name, value) => value,
): string {
	const locale = pageLocale();
	if (locale === DEFAULT_LOCALE) return english;
	const entries = (MESSAGES.en[area] as unknown as Record<string, Record<string, string>>)[section] ?? {};
	for (const [key, message] of Object.entries(entries)) {
		const m = message.includes("{") ? english.match(messagePattern(message)) : message === english ? ([] as unknown as RegExpMatchArray) : null;
		if (!m) continue;
		const values: Record<string, string> = {};
		for (const [name, value] of Object.entries(m.groups ?? {})) values[name] = mapValue(name, value);
		return textIn(locale, area, `${section}.${key}`, values);
	}
	return english;
}
