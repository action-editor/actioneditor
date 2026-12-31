"use client";

import { useFormatter, useTranslations } from "use-intl";
import type { ResearchState } from "@/lib/business/client-plan";

/** Who pays for the reading of posts in an analysis, about how much at most, and whether there is credit for it. */
export function PostsCost({ state }: { state: ResearchState }) {
	const t = useTranslations("clientPlans");
	const format = useFormatter();
	if (state.firstReading) return <p>{t("firstReading")}</p>;
	const { credit } = state;
	const date = credit ? format.dateTime(new Date(credit.until), { dateStyle: "medium" }) : "";
	if (credit?.over) {
		return (
			<p>
				{t("creditUsed", { date })} {t("creditWithout")}
			</p>
		);
	}
	if (!(state.usd > 0)) return null;
	return (
		<p>
			{t(state.shared.apify ? "apifyShared" : "apifyOwn", { usd: format.number(Math.max(0.01, state.usd), { style: "currency", currency: "USD" }) })} {credit?.enough === false ? t("creditLow", { date }) : ""}
		</p>
	);
}
