import { guestCheckoutEmail, guestCheckoutRateLimited, guestCheckoutUserEmail } from "@/lib/payments/guest-checkout";
import { getServiceSupabase } from "@/lib/supabase/service";
import { addTeamSeatByEmail, TEAM_SEAT_INVALID_EMAIL } from "@/lib/team/seat-email";
import { sendTeamSeatEmail } from "@/lib/team/seat-notice";
import { getTeamForOwner } from "@/lib/team/seats";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * POST /api/team/members { email }: the team's owner gives a seat to an
 * address. The account for it is found or made and put on the team at once
 * (lib/team/seat-email.ts); the person signs in with that address and has the
 * team's plan. A new seat's owner is emailed that they have it
 * (lib/team/seat-notice.ts), and `emailed` in the answer says whether that
 * went out, so the screen can say "let them know" when it did not. The invite
 * link (POST /api/team/invites) is the other way on, for when the person
 * should accept first.
 *
 * The seat is claimed by signing in with the address.
 */
export async function POST(request: Request) {
	const actorId = await getCookieUserId();
	if (!actorId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { email?: unknown } = {};
	try {
		body = await request.json();
	} catch {
		body = {};
	}

	const supabase = getServiceSupabase();
	const team = await getTeamForOwner(supabase, actorId);
	if (!team) {
		return Response.json({ error: "Only the owner of a team plan can add seats." }, { status: 403 });
	}
	const email = guestCheckoutEmail(body.email);
	if (!email) return Response.json({ error: TEAM_SEAT_INVALID_EMAIL }, { status: 400 });
	// Each address typed can make an account, so an owner adding and removing
	// seats cannot do it without end. Counted per owner, not per caller.
	if (guestCheckoutRateLimited(`team-seat:${actorId}`)) {
		return Response.json({ error: "Too many tries. Wait a few minutes and try again." }, { status: 429 });
	}

	try {
		const result = await addTeamSeatByEmail(supabase, { team, actorUserId: actorId, email });
		if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
		// Only a seat given just now: an address that had its seat already was told then.
		const emailed = result.added
			? await sendTeamSeatEmail({
					teamId: team.id,
					userId: result.userId,
					to: result.email,
					ownerEmail: await guestCheckoutUserEmail(supabase, actorId).catch(() => null),
				})
			: false;
		// Whether the address had an account already is not the owner's to learn.
		return Response.json({ ok: true, email: result.email, added: result.added, emailed });
	} catch (err) {
		console.error("[team] adding a seat by email failed:", err);
		return Response.json({ error: "The seat could not be saved. Try again." }, { status: 500 });
	}
}
