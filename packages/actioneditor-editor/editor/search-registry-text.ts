"use client";

import { useMemo } from "react";
import { useTranslations } from "use-intl";

/**
 * The feature search's text in the reader's language. search-registry.ts keeps
 * its English (registerFeatures and keyword matching read it); these are the
 * display copies, keyed by id under `featureSearch.items.<id>` and by
 * categoryKey() under `featureSearch.categories.<key>`. A missing key shows
 * the English.
 */

/** "Position & Size" → "positionSize", "AI" → "ai": the message key for a registry category. */
export function categoryKey(category: string): string {
	return category
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
		.join("");
}

export interface FeatureTextItem {
	id: string;
	name: string;
	description: string;
}

export interface FeatureText {
	name(item: FeatureTextItem): string;
	description(item: FeatureTextItem): string;
	category(english: string): string;
}

/** A plain translator: the keys are built at run time, which use-intl's key-checked signature can't follow. */
type PlainT = {
	(key: string): string;
	has(key: string): boolean;
};

export function useFeatureText(): FeatureText {
	const t = useTranslations("featureSearch") as unknown as PlainT;
	return useMemo(() => {
		const pick = (key: string, english: string) => (t.has(key) ? t(key) : english);
		return {
			name: (item) => pick(`items.${item.id}.name`, item.name),
			description: (item) => pick(`items.${item.id}.description`, item.description),
			category: (english) => pick(`categories.${categoryKey(english)}`, english),
		};
	}, [t]);
}
