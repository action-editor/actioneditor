import { getServiceSupabase } from "@/lib/supabase/service";
import { teamMemberForList } from "@/lib/team/seat-cap";
import { teamSeatEmailOn } from "@/lib/team/seat-notice";
import {
	getTeamMembership,
	listBouncedTeamSeats,
	listTeamInvites,
	listTeamMembers,
} from "@/lib/team/seats";
import { getCookieUserId } from "@/lib/auth/user-cookie";

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const supabase = getServiceSupabase();
	const membership = await getTeamMembership(supabase, userId);
	if (!membership) return Response.json({ team: null });

	const [members, invites, bounced] = await Promise.all([
		listTeamMembers(supabase, membership.team.id),
		membership.role === "owner"
			? listTeamInvites(supabase, membership.team.id)
			: Promise.resolve([]),
		// Addresses the owner typed whose seat email came back, for the owner only.
		membership.role === "owner"
			? listBouncedTeamSeats(supabase, membership.team.id)
			: Promise.resolve([]),
	]);

	return Response.json({
		me: userId,
		team: membership.team,
		role: membership.role,
		// A seat added by address is listed by that address, not by the account's name.
		members: members.map(teamMemberForList),
		invites,
		bounced,
		usedSeats: members.length,
		maxSeats: membership.team.max_seats,
		// A seat by address (POST /api/team/members).
		seatByEmail: true,
		// Whether a seat given by address is emailed about it, for what the form says.
		seatEmails: teamSeatEmailOn(),
	});
}
