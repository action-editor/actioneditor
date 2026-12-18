import { clearEntitlementsCache, getEntitlements } from "@/lib/plan/entitlements-read";
import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * POST /api/entitlements/refresh — re-read the caller's plans now.
 *
 * The upgrade prompt calls this after checkout so a purchase unlocks without
 * waiting on the payment webhook. Returns the features the user now has.
 */
export async function POST() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	try {
		await syncUserEntitlementsById(supabase, userId);
	} catch (err) {
		console.error("[entitlements/refresh] sync failed", userId, err);
	}
	clearEntitlementsCache(userId);
	try {
		const e = await getEntitlements(userId, supabase);
		return Response.json({ features: e.features });
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not read your plan" },
			{ status: 500 },
		);
	}
}
