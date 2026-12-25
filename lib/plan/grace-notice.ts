/**
 * What the "your plan ended" banner says during a downgrade grace month
 * (lib/plan/entitlement-grace.ts): why it started, when it ends, and what the
 * account loses then. Server-only; the banner gets the result as props.
 */

import { type GraceReason, isGraceActive } from "@/lib/plan/entitlement-grace";
import { type Feature, TEAM_GRANTS } from "@/lib/plan/grants";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * One thing the account loses: a plan feature, or a limit the plan lifted.
 * The banner names it in the reader's language (plans.featureUpgrade.featureCopy
 * for a feature, plans.graceBanner.losing for a limit), so no wording is made here.
 */
export type GraceLoss = { feature: Feature } | { limit: "teamStorage" | "teamSocialAccounts" | "storageBeyondFree" };

export interface PlanGraceNotice {
	reason: GraceReason;
	graceUntil: string;
	/** What stops at the end of the month, in the order the banner lists it. */
	losing: GraceLoss[];
	/** The feature whose upgrade prompt brings it all back. */
	upgradeFeature: Feature;
}

/** Pure: the notice for a stored row, or null outside a grace month. */
export function graceNoticeFromRow(
	row: {
		grace_tier: string | null;
		grace_until: string | null;
		grace_reason: string | null;
		features: unknown;
		permanent_features: unknown;
	} | null,
	now: number = Date.now(),
): PlanGraceNotice | null {
	if (!row?.grace_until) return null;
	if (!isGraceActive({ graceTier: row.grace_tier, graceUntil: row.grace_until }, now)) return null;
	const reason: GraceReason = row.grace_reason === "team_ended" ? "team_ended" : "plan_ended";
	const kept = new Set<string>([
		...(Array.isArray(row.features) ? row.features : []),
		...(Array.isArray(row.permanent_features) ? row.permanent_features : []),
	]);
	const losing: GraceLoss[] = [];
	if (reason === "team_ended") {
		for (const f of TEAM_GRANTS.features) {
			if (!kept.has(f)) losing.push({ feature: f });
		}
		losing.push({ limit: "teamStorage" }, { limit: "teamSocialAccounts" });
	} else if (!kept.has("cloud_compute")) {
		losing.push({ feature: "cloud_compute" }, { limit: "storageBeyondFree" });
	}
	return {
		reason,
		graceUntil: row.grace_until,
		losing,
		upgradeFeature: reason === "team_ended" ? "team_share" : "cloud_compute",
	};
}

export async function getPlanGraceNotice(userId: string): Promise<PlanGraceNotice | null> {
	try {
		const { data, error } = await getServiceSupabase()
			.from("user_entitlements")
			.select("grace_tier, grace_until, grace_reason, features, permanent_features")
			.eq("user_id", userId)
			.maybeSingle();
		if (error) return null;
		return graceNoticeFromRow(data as Parameters<typeof graceNoticeFromRow>[0]);
	} catch {
		return null;
	}
}
