import { getServiceSupabase } from "@/lib/supabase/service";
import { getTeamForOwner, revokeTeamInvite } from "@/lib/team/seats";
import { getCookieUserId } from "@/lib/auth/user-cookie";

export async function DELETE(
	_request: Request,
	{ params }: { params: Promise<{ inviteId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { inviteId } = await params;
	if (!inviteId) return Response.json({ error: "inviteId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const team = await getTeamForOwner(supabase, userId);
	if (!team) return Response.json({ error: "Only the team owner can revoke invites." }, { status: 403 });

	await revokeTeamInvite(supabase, { teamId: team.id, inviteId });
	return Response.json({ ok: true });
}
