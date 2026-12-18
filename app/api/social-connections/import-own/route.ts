import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { importOwnHighLevelAccounts } from "@/lib/ghl/own-accounts";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/social-connections/import-own
 *
 * Imports the social accounts in the Social Planner of every HighLevel
 * location the caller has linked (their own HighLevel, not our shared one), so
 * they can be picked for posting and auto-posting. Any plan: these accounts
 * never count toward the plan's social limit.
 *
 * Answers { locations: [{ locationId, locationName, imported, missing, error? }] }.
 * No linked location answers an empty list, which the UI turns into
 * "Connect your HighLevel".
 */
export async function POST() {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const locations = await importOwnHighLevelAccounts(getServiceSupabase(), userId);
		return Response.json({ locations });
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not import your HighLevel accounts" },
			{ status: 500 },
		);
	}
}
