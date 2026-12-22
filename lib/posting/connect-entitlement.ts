import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Whether this account may connect another social account through our shared
 * HighLevel: room under its plan's limit (lib/posting/connect-quota.ts).
 */
export async function canConnectSocialAccounts(
	supabase: SupabaseClient,
	internalUserId: string,
): Promise<boolean> {
	if (!internalUserId) return false;
	// Lazy: the quota module imports plan code this module must not load eagerly.
	const { checkSocialConnectQuota } = await import("@/lib/posting/connect-quota");
	return (await checkSocialConnectQuota(supabase, internalUserId, { where: "canConnectSocialAccounts" })).allowed;
}

export async function canConnectSocialAccountsForUser(
	internalUserId: string,
): Promise<boolean> {
	return canConnectSocialAccounts(getServiceSupabase(), internalUserId);
}
