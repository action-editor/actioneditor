/**
 * A plugin status sentence (lib/desktop/plugin-status-text.ts) in the page's
 * language, for the places that show one outside React: the plugin broker's
 * toasts. The Plugins tab does the same with use-intl's `t`.
 *
 * It bundles every language's `plugins.json`, so the broker imports it only
 * when it has something to say, not with lib/i18n/page-text.ts (which much of
 * the editor loads).
 */

import { createTranslator } from "use-intl";
import { type PluginStatusTextKey, type PluginStatusValues, pluginStatusSentence } from "../desktop/plugin-status-text";
import type { Locale } from "./locales";
import en from "./messages/en/plugins.json";
import es from "./messages/es/plugins.json";
import fr from "./messages/fr/plugins.json";
import hi from "./messages/hi/plugins.json";
import it from "./messages/it/plugins.json";
import ja from "./messages/ja/plugins.json";
import pt from "./messages/pt/plugins.json";
import zh from "./messages/zh/plugins.json";
import { pageLocale } from "./page-text";

const STATUS_TEXT: Record<Locale, (typeof en)["statusText"]> = {
	en: en.statusText,
	es: es.statusText,
	fr: fr.statusText,
	hi: hi.statusText,
	it: it.statusText,
	ja: ja.statusText,
	pt: pt.statusText,
	zh: zh.statusText,
};

/** The sentence in the page's language when it is one of the app's own; anything else as it came. */
export function pluginStatusPageText(sentence: string, locale: Locale = pageLocale()): string {
	const t = createTranslator({ locale, messages: { statusText: STATUS_TEXT[locale] } as never, namespace: "statusText" as never });
	return pluginStatusSentence(sentence, (key: PluginStatusTextKey, values: PluginStatusValues) => t(key as never, values as never));
}
