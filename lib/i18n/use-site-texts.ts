"use client";

import { useMemo } from "react";
import { useLocale } from "use-intl";
import { publicSite } from "@/lib/site/public-site";

/**
 * French joins "de" and "que" to a name that starts with a vowel: "d'Action Editor", but "de Studio Nord". So a
 * French text that names a site says "de {site}" and "que {site}", and this joins them. Other languages: as it is.
 */
export function elided(text: string, name: string, locale: string): string {
	if (locale !== "fr" || !/^[aàâäæeéèêëiîïoôöœuùûü]/i.test(name)) return text;
	return text.split(name).reduce((before, after) => `${before.replace(/(^|\P{L})(d|qu)e $/iu, "$1$2'")}${name}${after}`);
}

/** The same translator for texts that name this site: `{site}` is its own name (/admin → Site), unless the text is given another. */
export function useSiteTexts<T extends (...args: never[]) => string>(t: T, site: string = publicSite().name): T {
	const locale = useLocale();
	return useMemo(() => {
		const plain = t as unknown as (key: string, values: object, formats?: unknown) => string;
		return Object.assign((key: string, values?: object, formats?: unknown) => elided(plain(key, { site, ...values }, formats), site, locale), t) as unknown as T;
	}, [t, site, locale]);
}
