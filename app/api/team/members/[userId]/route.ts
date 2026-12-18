import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import { getServiceSupabase } from "@/lib/supabase/service";
import { reconcileTeamPipelineShares } from "@/lib/pipeline/team-share";
import { getTeamMembership, removeTeamMember } from "@/lib/team/seats";
import { getCookieUserId } from "@/lib/auth/user-cookie";

export async function DELETE(
	_request: Request,
	{ params }: { params: Promise<{ userId: string }> },
) {
	const actorId = await getCookieUserId();
	if (!actorId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { userId: targetUserId } = await params;
	if (!targetUserId) return Response.json({ error: "userId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const membership = await getTeamMembership(supabase, actorId);
	if (!membership) return Response.json({ error: "Not on a team." }, { status: 404 });

	const result = await removeTeamMember(supabase, {
		team: membership.team,
		actorUserId: actorId,
		targetUserId,
	});
	if (!result.ok) return Response.json({ error: result.error }, { status: result.status });

	await syncUserEntitlementsById(supabase, targetUserId);
	try {
		await reconcileTeamPipelineShares(supabase, targetUserId);
	} catch (err) {
		console.error("[team] team pipeline shares update failed", err);
	}
	return Response.json({ ok: true });
}
