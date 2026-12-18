/**
 * A tour's words in the person's language, looked up by tour and step id under
 * `tours` (lib/i18n/messages/<locale>/tours.json, read from the step files by
 * scripts/i18n-tours.mjs). The step files stay the English source and the
 * fallback.
 */
import { useTranslations } from "use-intl";
import { useMemo } from "react";

export interface TourWords {
	/** The tour's name. */
	tour(tourId: string, english: string): string;
	/** One of a step's words: "title", "description", "tips.0", "actionLabel"… */
	step(tourId: string, stepId: string, key: string, english: string): string;
}

export function useTourWords(): TourWords {
	const t = useTranslations("tours");
	return useMemo(() => {
		const look = (key: string, english: string) => (t.has(key as never) ? t(key as never) : english);
		return {
			tour: (tourId, english) => look(`${tourId}.label`, english),
			step: (tourId, stepId, key, english) => look(`${tourId}.steps.${stepId}.${key}`, english),
		};
	}, [t]);
}
