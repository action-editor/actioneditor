import type { SupabaseClient } from "@supabase/supabase-js";
import { emailHasGhlReferralAccess } from "@/lib/ghl/referral-lifecycle";

/**
 * Entitlement check for the "premium" gates (editor billing, Product Lab).
 *
 * A user is **entitled** when:
 *   - They have an active paid plan (`users.has_upgraded = true`).
 *   - Or they have an in-window HighLevel affiliate grant (trial / paid / grace).
 *   - Or a pipeline owned by a paid (`has_upgraded`) user is shared with them
 *     (any role). That covers the "free user invited by a paying user" case:
 *     the paying owner is footing the bill for the shared work.
 *
 * Returns `{ entitled, reason }`. `reason` is the *why* — the upgrade screen
 * uses it to switch the CTA from "buy a plan" to "you already have access
 * through a teammate". The value `"project_member"` is kept from when the
 * sponsor was a project owner; it now means a shared pipeline.
 */

export type EntitlementReason = "paid" | "project_member";

export interface UserEntitlement {
	entitled: boolean;
	reason: EntitlementReason | null;
}

const NOT_ENTITLED: UserEntitlement = { entitled: false, reason: null };

/**
 * Resolve the user's entitlement. Single round-trip per branch:
 *   1. Read `users.has_upgraded` for the actor.
 *   2. If false, look up the pipelines shared with the actor
 *      (`pipeline_shares`) and whether any of their owners has upgraded.
 *
 * Errors are logged and treated as "not entitled" so a transient DB blip
 * never accidentally elevates a free user.
 */
export async function isUserEntitled(
	supabase: SupabaseClient,
	userId: string,
): Promise<UserEntitlement> {
	if (!userId) return NOT_ENTITLED;

	const { data: actor, error: actorErr } = await supabase
		.from("users")
		.select("has_upgraded, email")
		.eq("id", userId)
		.maybeSingle();
	if (actorErr) {
		console.warn(`[user-entitlement] users lookup failed for ${userId}:`, actorErr);
		return NOT_ENTITLED;
	}
	if ((actor as { has_upgraded?: boolean } | null)?.has_upgraded) {
		return { entitled: true, reason: "paid" };
	}
	if (
		await emailHasGhlReferralAccess(
			supabase,
			(actor as { email?: string | null } | null)?.email,
		)
	) {
		return { entitled: true, reason: "paid" };
	}

	// Three small reads, no embedded selects: the pipelines shared with the
	// actor, their owners, and whether any owner has upgraded.
	const { data: shares, error: shareErr } = await supabase
		.from("pipeline_shares")
		.select("pipeline_id")
		.eq("user_id", userId);
	if (shareErr) {
		console.warn(`[user-entitlement] pipeline_shares lookup failed for ${userId}:`, shareErr);
		return NOT_ENTITLED;
	}
	const pipelineIds = Array.from(
		new Set(
			((shares ?? []) as Array<{ pipeline_id: string | null }>)
				.map((row) => row.pipeline_id)
				.filter((id): id is string => typeof id === "string" && id.length > 0),
		),
	);
	if (pipelineIds.length === 0) return NOT_ENTITLED;

	const { data: pipelines, error: pipelineErr } = await supabase
		.from("pipeline_configs")
		.select("user_id")
		.in("id", pipelineIds);
	if (pipelineErr) {
		console.warn(`[user-entitlement] shared pipeline owner lookup failed for ${userId}:`, pipelineErr);
		return NOT_ENTITLED;
	}
	const ownerIds = Array.from(
		new Set(
			((pipelines ?? []) as Array<{ user_id: string | null }>)
				.map((row) => row.user_id)
				.filter(
					(id): id is string =>
						typeof id === "string" && id.length > 0 && id !== userId,
				),
		),
	);
	if (ownerIds.length === 0) return NOT_ENTITLED;

	const { data: paidOwners, error: ownerErr } = await supabase
		.from("users")
		.select("id")
		.in("id", ownerIds)
		.eq("has_upgraded", true)
		.limit(1);
	if (ownerErr) {
		console.warn(`[user-entitlement] sponsoring-owner lookup failed for ${userId}:`, ownerErr);
		return NOT_ENTITLED;
	}
	if ((paidOwners ?? []).length > 0) {
		return { entitled: true, reason: "project_member" };
	}
	return NOT_ENTITLED;
}

