/**
 * Translations on the server: the request's language, its messages and a
 * translator (use-intl). Server only. The language and its messages come
 * from lib/i18n/request.ts.
 */
import { createTranslator } from "use-intl";
import requestConfig from "@/lib/i18n/request";

type RequestConfig = { locale: string; messages: Record<string, unknown>; timeZone?: string };

/** Marks lib/i18n/request.ts's function as the request config; it is returned as given. */
export function getRequestConfig<T extends () => Promise<RequestConfig>>(fn: T): T {
	return fn;
}

export async function getRequestIntl(): Promise<RequestConfig> {
	return (requestConfig as unknown as () => Promise<RequestConfig>)();
}

export async function getLocale(): Promise<string> {
	return (await getRequestIntl()).locale;
}

export async function getMessages(): Promise<Record<string, unknown>> {
	return (await getRequestIntl()).messages;
}

export async function getTranslations(arg?: string | { locale?: string; namespace?: string }) {
	const { locale, messages } = await getRequestIntl();
	const namespace = typeof arg === "string" ? arg : arg?.namespace;
	return createTranslator({
		locale: (typeof arg === "object" && arg.locale) || locale,
		messages,
		namespace,
	} as Parameters<typeof createTranslator>[0]);
}
