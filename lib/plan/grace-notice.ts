/**
 * What the "your plan ended" banner says during a downgrade grace month
 * (lib/plan/entitlement-grace.ts): why it started, when it ends, and what the
 * account loses then. Server-only; the banner gets the result as props.
 */

import { type GraceReason, isGraceActive } from "@/lib/plan/entitlement-grace";
import { type Feature, TEAM_GRANTS } from "@/lib/plan/grants";
import { getServiceSupabase } from "@/lib/supabase/service";
import { FEATURE_COPY } from "@/lib/plan/upgrade-offers";

export interface PlanGraceNotice {
	reason: GraceReason;
	graceUntil: string;
	/** What stops at the end of the month, as phrases for a list. */
	losing: string[];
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
	const losing: string[] = [];
	if (reason === "team_ended") {
		for (const f of TEAM_GRANTS.features) {
			if (!kept.has(f)) losing.push(FEATURE_COPY[f].title);
		}
		losing.push("the team's shared 100 GB of storage", "the team's 20 social accounts on each platform");
	} else if (!kept.has("cloud_compute")) {
		losing.push(FEATURE_COPY.cloud_compute.title, "storage beyond 500 MB");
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
