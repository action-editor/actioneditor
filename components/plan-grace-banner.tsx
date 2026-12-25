"use client";

import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import type { GraceLoss } from "@/lib/plan/grace-notice";
import type { Feature } from "@/lib/plan/grants";
import { FEATURE_COPY, requestUpgrade } from "@/lib/plan/upgrade-offers";

const DAY_MS = 86_400_000;

/**
 * Which reminder this is: dismissing one hides it until the next, so the
 * banner comes back 7 days and 1 day before the grace month ends.
 */
function stage(daysLeft: number): string {
	if (daysLeft <= 1) return "day";
	if (daysLeft <= 7) return "week";
	return "month";
}

/** "Your team plan ended" while a downgrade grace month lasts. */
export function PlanGraceBanner({
	reason,
	graceUntil,
	losing,
	upgradeFeature,
}: {
	reason: "team_ended" | "plan_ended";
	graceUntil: string;
	losing: GraceLoss[];
	upgradeFeature: Feature;
}) {
	const t = useTranslations("plans.graceBanner");
	const tFeature = useTranslations("plans.featureUpgrade");
	const format = useFormatter();
	const daysLeft = Math.max(0, Math.ceil((Date.parse(graceUntil) - Date.now()) / DAY_MS));
	const key = `ec:grace-dismissed:${graceUntil}:${stage(daysLeft)}`;
	const [hidden, setHidden] = useState(true);
	useEffect(() => {
		let dismissed = false;
		try {
			dismissed = window.localStorage.getItem(key) === "1";
		} catch {}
		setHidden(dismissed);
	}, [key]);
	if (hidden) return null;

	// Each loss in the reader's language; a feature with no message yet keeps its English name.
	const lost = losing.map((loss) => {
		if ("limit" in loss) return t(`losing.${loss.limit}`);
		const key = `featureCopy.${loss.feature}.title`;
		return tFeature.has(key as never) ? tFeature(key as never) : FEATURE_COPY[loss.feature].title;
	});
	const title = reason === "team_ended" ? t("teamEnded") : t("planEnded");
	const keep =
		daysLeft <= 1
			? t("keepAfterToday")
			: t("keepUntil", { days: daysLeft, date: format.dateTime(new Date(graceUntil), { month: "long", day: "numeric" }) });
	return (
		<div
			role="status"
			className="mx-3 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-8/40 bg-amber-9/10 px-3 py-2"
		>
			<p className="text-1 text-text-secondary">
				<span className="font-semibold text-text-primary">{title}</span> {keep}
				{lost.length > 0 ? ` ${t("upgradeToKeep", { features: format.list(lost, { type: "conjunction" }) })}` : ""}{" "}
				{t("stays")}
			</p>
			<div className="flex items-center gap-2">
				<button
					type="button"
					onClick={() => requestUpgrade(upgradeFeature)}
					className="rounded-md bg-amber-9 px-2.5 py-1 text-1 font-semibold text-black hover:bg-amber-10"
				>
					{t("upgrade")}
				</button>
				<button
					type="button"
					onClick={() => {
						try {
							window.localStorage.setItem(key, "1");
						} catch {}
						setHidden(true);
					}}
					className="rounded-md px-2 py-1 text-1 text-text-secondary hover:text-text-primary"
				>
					{t("dismiss")}
				</button>
			</div>
		</div>
	);
}
