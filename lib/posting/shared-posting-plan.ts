/**
 * Who may post through our shared HighLevel location.
 *
 * Auto-posting, posting now and scheduling go through the user's own
 * HighLevel on any plan, Free included, or through the social accounts a paid
 * plan connects on our shared location (lib/posting/connect-quota.ts). Free
 * connects none there, so the only way a Free account still has accounts on
 * it is a downgrade: those stay connected, but do not post until the plan
 * connects accounts there again.
 *
 * Accounts a paid user has shared with someone (social_connection_shares)
 * post for them whatever their own plan: the owner's plan pays for them.
 *
 * Checked where every post on the shared location is created
 * (ghlFetchForPosting in lib/ghl/index.ts). Shadow mode (ENTITLEMENTS_ENFORCE
 * =0) logs `[social] would deny post` and allows, as connecting does.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { entitlementsEnforced } from "@/lib/plan/entitlements-read";
import { hostedSocialLimit } from "@/lib/posting/connect-quota";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";

export const SHARED_POSTING_NEEDS_PLAN =
	"Posting through Action Editor's HighLevel needs a paid plan. Connect your own HighLevel to post and auto-post on any plan, Free included.";

/**
 * Pure: whether a post to these accounts may go out. `limit` is the poster's
 * per-platform limit on the shared location (0 on Free, null for no limit);
 * `ownerLimits` maps each requested account to its owner's limit when someone
 * else owns it, or to undefined when the poster does or it is unknown.
 */
export function sharedPostingAllowed(opts: {
	limit: number | null;
	accountIds: readonly string[];
	ownerLimits: ReadonlyMap<string, number | null | undefined>;
}): boolean {
	if (opts.limit !== 0) return true;
	if (opts.accountIds.length === 0) return false;
	return opts.accountIds.every((id) => {
		const ownerLimit = opts.ownerLimits.get(id);
		return ownerLimit !== undefined && ownerLimit !== 0;
	});
}

/** Pure: the account ids a Social Planner create-post body names. */
export function postBodyAccountIds(body: unknown): string[] {
	let parsed = body;
	if (typeof body === "string") {
		try {
			parsed = JSON.parse(body);
		} catch {
			return [];
		}
	}
	const ids = (parsed as { accountIds?: unknown } | null)?.accountIds;
	return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}

export async function checkSharedPosting(
	supabase: SupabaseClient,
	userId: string,
	accountIds: readonly string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
	const { limit } = await hostedSocialLimit(supabase, userId);
	if (limit !== 0) return { ok: true };

	// Accounts on the shared location that someone else owns: theirs to pay for.
	const ownerLimits = new Map<string, number | null | undefined>();
	if (accountIds.length > 0) {
		const { data, error } = await supabase
			.from("user_social_connections")
			.select("user_id, ghl_account_id")
			.eq("ghl_location_id", requireSharedGhlLocationId())
			.in("ghl_account_id", [...accountIds]);
		if (error) throw new Error(error.message);
		const limits = new Map<string, number | null>();
		for (const row of (data ?? []) as Array<{ user_id: string; ghl_account_id: string }>) {
			if (row.user_id === userId) continue;
			if (!limits.has(row.user_id)) limits.set(row.user_id, (await hostedSocialLimit(supabase, row.user_id)).limit);
			ownerLimits.set(row.ghl_account_id, limits.get(row.user_id));
		}
	}

	if (sharedPostingAllowed({ limit, accountIds, ownerLimits })) return { ok: true };
	if (!entitlementsEnforced()) {
		console.warn("[social] would deny post", { userId, accountIds });
		return { ok: true };
	}
	return { ok: false, error: SHARED_POSTING_NEEDS_PLAN };
}
