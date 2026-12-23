import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { entitlementsEnforced, getEntitlements } from "@/lib/plan/entitlements-read";
import { checkSocialConnectQuota } from "@/lib/posting/connect-quota";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getEditorTrialMeter } from "@/lib/plan/editor-trial-meter";

/**
 * GET /api/ai-director/entitlements
 *
 * What the chat may promise before it plans: the plan's features and limits,
 * trial credits left per bucket, and how many hosted social accounts are in
 * use. Advisory: the server tools still enforce every gate.
 */
export async function GET(_request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	try {
		const [entitlements, trial, social] = await Promise.all([
			getEntitlements(userId, supabase),
			getEditorTrialMeter(userId, supabase).catch(() => null),
			checkSocialConnectQuota(supabase, userId).catch(() => null),
		]);
		return Response.json({
			enforced: entitlementsEnforced(),
			features: entitlements.features,
			maxStorageBytes: entitlements.maxStorageBytes,
			maxHostedSocialAccounts: entitlements.maxHostedSocialAccounts,
			uploadsBlocked: entitlements.uploadsBlocked,
			trialEligible: entitlements.trialEligible,
			trial,
			social: social ? { used: social.used, limit: social.limit } : null,
		});
	} catch (err) {
		// An outage reads as "allow": the gates behave the same way.
		return Response.json({
			enforced: false,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}
