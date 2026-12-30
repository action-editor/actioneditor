"use client";

import { useFormatter, useTranslations } from "use-intl";
import type { ResearchState } from "@/lib/business/client-plan";

/** Who pays for the reading of posts in an analysis, and about how much at most. */
export function PostsCost({ state }: { state: ResearchState }) {
	const t = useTranslations("clientPlans");
	const format = useFormatter();
	if (state.firstReading) return <p>{t("firstReading")}</p>;
	return state.usd > 0 ? <p>{t(state.shared.apify ? "apifyShared" : "apifyOwn", { usd: format.number(Math.max(0.01, state.usd), { style: "currency", currency: "USD" }) })}</p> : null;
}
