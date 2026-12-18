import { cookies, headers } from "@/src/web/request";
import { getRequestConfig } from "@/src/web/intl-server";
import type en from "./messages/en";
import { LOCALE_COOKIE, resolveLocale } from "./locales";
import { loadMessages } from "./load-messages";

/**
 * The per-request language and messages (read by src/web/intl-server.ts). There are no
 * locale prefixes in URLs: proxy.ts already decides paths per host, so the
 * language comes from the picker's cookie or the browser's Accept-Language.
 */

export default getRequestConfig(async () => {
	const locale = resolveLocale(
		(await cookies()).get(LOCALE_COOKIE)?.value,
		(await headers()).get("accept-language"),
	);
	return { locale, messages: (await loadMessages(locale)) as typeof en };
});
