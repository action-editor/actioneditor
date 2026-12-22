/**
 * How many social accounts an account may connect through our shared
 * HighLevel location (plan step 4).
 *
 * Rows in `user_social_connections` on the shared location count against
 * `user_entitlements.max_hosted_social_accounts`; rows imported from the
 * user's own HighLevel (lib/ghl/own-accounts.ts) never do.
 * The limit is per platform: 0 on Free, 3 on Action Editor (three YouTube
 * channels and three TikTok accounts and so on), 20 on Team, and none on the
 * plans sold before those limits (lib/plan/grants.ts). Accounts connected in
 * the user's own HighLevel Social Planner are theirs and never count, on any
 * plan, Free or paid: through their own HighLevel there is no limit. Only
 * connections the user owns count, not ones shared with them.
 *
 * A team shares one count, as it shares its storage: Team's 20 on a platform
 * are every seat's accounts on it together. The team is the storage pool
 * (`user_entitlements.storage_pool_owner_id`, lib/storage/pool.ts).
 *
 * Over the limit after a downgrade, existing connections stay and
 * reconnecting one of them is allowed; only adding another is not. On Free
 * (a limit of 0) they stay connected but do not post: posting through the
 * shared location needs a plan that connects accounts there
 * (lib/posting/shared-posting-plan.ts); their own HighLevel posts on any plan.
 *
 * Shadow mode (ENTITLEMENTS_ENFORCE=0) logs `[social] would deny` and
 * allows.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { entitlementsEnforced, getEntitlements } from "@/lib/plan/entitlements-read";
import { requireSharedGhlLocationId } from "@/lib/ghl";
import { HOSTED_POSTING_ENDED_CODE, HOSTED_POSTING_ENDED_MESSAGE, hostedPostingEnabled, POSTING_KEYS_PATH } from "@/lib/posting/hosted";

export interface SocialConnectQuota {
	allowed: boolean;
	/**
	 * Profiles connected on `platform`, across the team when there is one.
	 * Without a platform, the count on the fullest one.
	 */
	used: number;
	/** On each platform. `null` = no limit. */
	limit: number | null;
	/** The platform `used` was counted on, when the check named one. */
	platform?: string;
	/** Connecting through our shared HighLevel is off on this install (lib/posting/hosted.ts): not a plan matter. */
	ended?: boolean;
}

interface ConnectionRow {
	platform: string | null;
	origin_id: string | null;
	ghl_account_id: string | null;
	display_name: string | null;
}

function profileKey(row: ConnectionRow): string {
	return `${row.platform ?? ""}:${row.origin_id || row.display_name || row.ghl_account_id || ""}`;
}

/**
 * Pure: distinct profiles on the account's platform, and whether `account` is
 * one of them. Reconnecting adds rows for the same profile, so rows overcount.
 * Without an account, `used` is the count on the fullest platform: the one
 * nearest its limit.
 */
export function countSocialProfiles(
	rows: readonly ConnectionRow[],
	account?: { platform: string; originId?: string | null; accountId?: string | null },
): { used: number; existing: boolean } {
	const perPlatform = new Map<string, Set<string>>();
	for (const row of rows) {
		const platform = row.platform ?? "";
		const profiles = perPlatform.get(platform) ?? new Set<string>();
		profiles.add(profileKey(row));
		perPlatform.set(platform, profiles);
	}
	const used = account
		? (perPlatform.get(account.platform)?.size ?? 0)
		: Math.max(0, ...[...perPlatform.values()].map((profiles) => profiles.size));
	const existing = Boolean(
		account &&
			rows.some(
				(r) =>
					r.platform === account.platform &&
					((account.originId && r.origin_id === account.originId) ||
						(account.accountId && r.ghl_account_id === account.accountId)),
			),
	);
	return { used, existing };
}

/** Pure: whether one more connection fits on a platform. A reconnect of an existing one always does. */
export function socialQuotaAllows(opts: { used: number; limit: number | null; reconnect?: boolean }): boolean {
	if (opts.reconnect) return true;
	if (opts.limit === null) return true;
	return opts.used < opts.limit;
}

/** The per-platform limit, and the team whose accounts count against it together (null = this account alone). */
export async function hostedSocialLimit(
	supabase: SupabaseClient,
	userId: string,
): Promise<{ limit: number | null; poolOwnerId: string | null }> {
	const entitlements = await getEntitlements(userId, supabase);
	const limit = entitlements.maxHostedSocialAccounts;
	return { limit, poolOwnerId: limit === 0 ? null : entitlements.storagePoolOwnerId };
}

/** Everyone whose accounts count together: the team's seats, or just this account. */
async function countedUserIds(
	supabase: SupabaseClient,
	userId: string,
	poolOwnerId: string | null,
): Promise<string[]> {
	if (!poolOwnerId) return [userId];
	const { data, error } = await supabase
		.from("user_entitlements")
		.select("user_id")
		.eq("storage_pool_owner_id", poolOwnerId);
	if (error) throw new Error(error.message);
	const ids = new Set<string>([userId, poolOwnerId]);
	for (const row of (data ?? []) as { user_id: string }[]) ids.add(row.user_id);
	return [...ids];
}

/**
 * Whether this account may connect one more social account through the
 * shared location. `reconnect` is for an account it already has. With
 * `account`, the answer is for that account's platform; without one it is
 * whether the plan connects accounts at all, and the connect itself is
 * checked again once the platform is known.
 */
export async function checkSocialConnectQuota(
	supabase: SupabaseClient,
	userId: string,
	opts: {
		reconnect?: boolean;
		/** The profile being attached: one the account already has is a reconnect. */
		account?: { platform: string; originId?: string | null; accountId?: string | null };
		where?: string;
	} = {},
): Promise<SocialConnectQuota> {
	if (!userId) return { allowed: false, used: 0, limit: 0 };
	// Accounts are connected through people's own Upload-Post key or HighLevel
	// unless this install offers its shared location. A handle verified by a
	// code is not a posting connection, so it is still checked against the plan.
	if (!hostedPostingEnabled() && !opts.account?.accountId?.startsWith("code:")) {
		return { allowed: false, used: 0, limit: 0, ended: true };
	}
	let limit: number | null;
	let used: number;
	let existing = false;
	try {
		const plan = await hostedSocialLimit(supabase, userId);
		limit = plan.limit;
		// No limit: nothing to count across the team.
		const userIds = limit === null ? [userId] : await countedUserIds(supabase, userId, plan.poolOwnerId);
		const { data, error } = await supabase
			.from("user_social_connections")
			.select("platform, origin_id, ghl_account_id, display_name")
			.in("user_id", userIds)
			// Only accounts on our shared location count; ones imported from the user's own HighLevel never do.
			.eq("ghl_location_id", requireSharedGhlLocationId())
			.limit(5000);
		if (error) throw new Error(error.message);
		({ used, existing } = countSocialProfiles((data ?? []) as ConnectionRow[], opts.account));
	} catch (err) {
		// A read failure must not lock anyone out of connecting.
		console.warn("[social] quota read failed; allowing", userId, err instanceof Error ? err.message : err);
		return { allowed: true, used: 0, limit: null };
	}
	const platform = opts.account?.platform;
	// Without a platform there is nothing to be full yet: a plan that connects
	// accounts may try, and the connect is checked against its platform.
	const allowed = platform
		? socialQuotaAllows({ used, limit, reconnect: opts.reconnect || existing })
		: limit !== 0;
	const quota = { used, limit, ...(platform ? { platform } : {}) };
	if (!allowed && !entitlementsEnforced()) {
		console.warn("[social] would deny", { userId, used, limit, platform: platform ?? null, where: opts.where ?? null });
		return { allowed: true, ...quota };
	}
	return { allowed, ...quota };
}

const PLATFORM_NAMES: Record<string, string> = {
	youtube: "YouTube",
	tiktok: "TikTok",
	instagram: "Instagram",
	facebook: "Facebook",
	linkedin: "LinkedIn",
	pinterest: "Pinterest",
	twitter: "X",
	x: "X",
	threads: "Threads",
	bluesky: "Bluesky",
	gmb: "Google Business Profile",
	google: "Google Business Profile",
};

/** "YouTube" for "youtube"; an unknown platform reads as it was sent. */
export function socialPlatformName(platform: string): string {
	return PLATFORM_NAMES[platform.toLowerCase()] ?? platform;
}

/** The 402 a refused connect answers, which opens the social upgrade prompt. */
export function socialLimitResponse(quota: SocialConnectQuota): Response {
	// No upgrade prompt: no plan connects accounts there. The answer says where to go instead.
	if (quota.ended) {
		return Response.json(
			{ error: HOSTED_POSTING_ENDED_MESSAGE, code: HOSTED_POSTING_ENDED_CODE, settingsPath: POSTING_KEYS_PATH },
			{ status: 403 },
		);
	}
	const limit = quota.limit ?? 0;
	return Response.json(
		{
			error:
				limit === 0
					? "Connecting social accounts through our HighLevel needs a paid plan. You can still connect them in your own HighLevel for free."
					: `You've connected ${quota.used} of ${limit} ${quota.platform ? `${socialPlatformName(quota.platform)} accounts` : "social accounts on one platform"} on your plan. Upgrade to connect more, or connect them in your own HighLevel, where there is no limit.`,
			upgrade: {
				feature: "cloud_compute",
				social: {
					used: quota.used,
					limit,
					...(quota.platform ? { platform: socialPlatformName(quota.platform) } : {}),
				},
			},
		},
		{ status: 402 },
	);
}
