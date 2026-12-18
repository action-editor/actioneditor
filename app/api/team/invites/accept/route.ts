import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import { getServiceSupabase } from "@/lib/supabase/service";
import { reconcileTeamPipelineShares } from "@/lib/pipeline/team-share";
import { acceptTeamInvite } from "@/lib/team/seats";
import { getCookieUserId } from "@/lib/auth/user-cookie";

export async function POST(request: Request) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { token?: string } = {};
	try {
		body = await request.json();
	} catch {
		body = {};
	}
	const token = body.token?.trim();
	if (!token) return Response.json({ error: "token is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const result = await acceptTeamInvite(supabase, { token, userId });
	if (!result.ok) return Response.json({ error: result.error }, { status: result.status });

	await syncUserEntitlementsById(supabase, userId);
	try {
		await reconcileTeamPipelineShares(supabase, userId);
	} catch (err) {
		console.error("[team] team pipeline shares update failed", err);
	}
	return Response.json({ ok: true, teamId: result.teamId });
}
