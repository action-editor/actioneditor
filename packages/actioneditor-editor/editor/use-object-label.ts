/**
 * An object label from vision (a COCO class such as "cell phone", see
 * lib/source/vision/coco-labels.ts) in the person's language, for display
 * only: search, stored rows and the API keep the English label. A label that
 * is not a COCO class (a saved object's own name) comes back as it is.
 */

import { useTranslations } from "use-intl";
import { useCallback } from "react";
import { normalizeCocoLabel } from "@/lib/source/vision/coco-labels";

/** "cell phone" → "cellPhone": the message key for a COCO label. */
export function objectLabelKey(label: string): string {
	return normalizeCocoLabel(label).replace(/ (\w)/g, (_, c: string) => c.toUpperCase());
}

export function useObjectLabel(): (label: string) => string {
	const t = useTranslations("objectLabels.labels");
	return useCallback(
		(label: string) => {
			const key = objectLabelKey(label);
			return /^[A-Za-z]+$/.test(key) && t.has(key as never) ? t(key as never) : label;
		},
		[t],
	);
}
