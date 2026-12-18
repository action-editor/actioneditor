import { getServiceSupabase } from "@/lib/supabase/service";
import { createTeamInvite, getTeamForOwner, hintForIdentifier } from "@/lib/team/seats";
import { getCookieUserId } from "@/lib/auth/user-cookie";

export async function POST(request: Request) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { identifier?: string } = {};
	try {
		body = await request.json();
	} catch {
		body = {};
	}

	const supabase = getServiceSupabase();
	const team = await getTeamForOwner(supabase, userId);
	if (!team) {
		return Response.json(
			{ error: "Team invites are available on Team and Team Lifetime." },
			{ status: 403 },
		);
	}

	const identifierHint = await hintForIdentifier(supabase, body.identifier);
	const result = await createTeamInvite(supabase, {
		team,
		createdBy: userId,
		identifierHint,
	});
	if (!result.ok) return Response.json({ error: result.error }, { status: result.status });

	return Response.json({
		ok: true,
		invite: result.invite,
		path: `/team/invite/${result.invite.token}`,
	});
}
