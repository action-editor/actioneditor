"use client";

import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { loadResearch } from "@/lib/business/client";
import type { ResearchState } from "@/lib/business/client-plan";

/**
 * Who pays for the reading of posts in an analysis, about how much at most, and whether there is credit for
 * it. `chosen`: the subjects that are ticked now, saved or not: two of them can be two markets to search.
 */
export function PostsCost({ plan, state, chosen }: { plan: string; state: ResearchState; chosen: readonly string[] }) {
	const t = useTranslations("clientPlans");
	const format = useFormatter();
	const { offered, hasApify } = state;
	const numbers = (names: readonly string[]) => offered.flatMap((name, i) => (names.includes(name) ? [i] : [])).join();
	const picked = numbers(chosen);
	const unsaved = hasApify && picked !== numbers(state.chosen);
	const [price, setPrice] = useState<(Pick<ResearchState, "usd" | "credit"> & { of: string }) | null>(null);
	useEffect(() => {
		if (!unsaved) return;
		let wanted = true;
		void loadResearch(plan, picked).then(
			(got) => {
				if (wanted) setPrice({ of: picked, usd: got.usd, credit: got.credit });
			},
			() => undefined,
		);
		return () => {
			wanted = false;
		};
	}, [plan, picked, unsaved]);
	if (state.firstReading) return <p>{t("firstReading")}</p>;
	const { usd, credit } = unsaved && price?.of === picked ? price : state;
	const date = credit ? format.dateTime(new Date(credit.until), { dateStyle: "medium" }) : "";
	if (credit?.over) {
		return (
			<p>
				{t("creditUsed", { date })} {t("creditWithout")}
			</p>
		);
	}
	if (!(usd > 0)) return null;
	return (
		<p>
			{t(state.shared.apify ? "apifyShared" : "apifyOwn", { usd: format.number(Math.max(0.01, usd), { style: "currency", currency: "USD" }) })} {credit?.enough === false ? t("creditLow", { date }) : ""}
		</p>
	);
}
