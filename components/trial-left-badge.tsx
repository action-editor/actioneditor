"use client";

import { TRIAL_BUCKET_FEATURE, type TrialBucket } from "@/lib/job/requirements";
import { trialFree, useTrialLeft } from "@/lib/plan/trial-meter";
import { trialLeftLabel, upgradeOffersForFeature } from "@/lib/plan/upgrade-offers";

/**
 * "3 free left" on a button that spends a free credit, for pages outside the
 * editor. Shows nothing when the plan covers the work, or before the credits
 * are read; "Upgrade" once they are gone.
 */
export function TrialLeftBadge({ bucket }: { bucket: TrialBucket }) {
	const left = useTrialLeft(bucket);
	if (typeof left !== "number") return null;
	// "Upgrade" promises a plan: a site that sells none for this shows no mark.
	if (left <= 0 && upgradeOffersForFeature(TRIAL_BUCKET_FEATURE[bucket]).length === 0) return null;
	return (
		<span
			data-trial-left={left}
			className={`ml-1 inline-flex items-center rounded px-1 py-px text-9px font-semibold uppercase tracking-wide ${
				left > 0 ? "bg-emerald-9/15 text-emerald-11" : "bg-amber-9/15 text-amber-11"
			}`}
		>
			{left > 0 ? trialLeftLabel(left, trialFree(bucket)) : "Upgrade"}
		</span>
	);
}
