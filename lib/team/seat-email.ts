import type { SupabaseClient } from "@supabase/supabase-js";
import {
	ensureUserForGuestCheckout,
	guestCheckoutEmail,
	guestCheckoutUserIdForEmail,
} from "@/lib/payments/guest-checkout";
import { reconcileTeamPipelineShares } from "@/lib/pipeline/team-share";
import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import { planTeamSeatByEmail } from "@/lib/team/seat-cap";
import {
	countPendingTeamInvites,
	countTeamSeats,
	countTeamSeatsGivenSince,
	getTeamMembership,
	recordTeamSeatByAddress,
	type TeamRow,
} from "@/lib/team/seats";

/**
 * A seat on a team for an email address, given by the team's owner.
 *
 * The other way onto a team is an invite link the person opens and accepts
 * (lib/team/seats.ts). Here the owner types the address and the seat is taken
 * at once: the account for it is found, or made with no sign-in attached yet,
 * and put on the team. The person then signs in with that address, which
 * proves it, and the team's plan is there. The caller tells them so with one
 * email (lib/team/seat-notice.ts).
 *
 * What may happen to which address is `planTeamSeatByEmail`; an account is
 * only made once that says the seat can be given.
 *
 * An account made here is not sent to HighLevel, unlike one made by its own
 * owner at sign-up, checkout or activation: this address was typed by someone
 * else, and that one email is all that reaches its owner before they sign in
 * themselves. Their first sign-in makes the contact
 * (`mirrorSeatAccountOnSignIn` in lib/auth/app.ts).
 */

export type TeamSeatByEmailResult =
	| {
			ok: true;
			userId: string;
			email: string;
			/** False when the address already had its seat. */
			added: boolean;
	  }
	| { ok: false; status: number; error: string };

export const TEAM_SEAT_INVALID_EMAIL = "Enter a valid email address.";
export const TEAM_SEAT_TAKEN_MEANWHILE = "Another seat was being added at the same moment. Try again.";

export async function addTeamSeatByEmail(
	supabase: SupabaseClient,
	opts: {
		team: TeamRow;
		actorUserId: string;
		email: unknown;
		/**
		 * Leave the new seat's plan for the caller to bring up to date with
		 * {@link finishTeamSeat}, after it has answered. For a form that adds
		 * several seats in one request.
		 */
		deferSync?: boolean;
	},
): Promise<TeamSeatByEmailResult> {
	const email = guestCheckoutEmail(opts.email);
	if (!email) return { ok: false, status: 400, error: TEAM_SEAT_INVALID_EMAIL };

	const existingUserId = await guestCheckoutUserIdForEmail(supabase, email);
	const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
	const [membership, usedSeats, pendingInvites, seatsGivenToday] = await Promise.all([
		existingUserId ? getTeamMembership(supabase, existingUserId) : null,
		countTeamSeats(supabase, opts.team.id),
		countPendingTeamInvites(supabase, opts.team.id),
		countTeamSeatsGivenSince(supabase, opts.team.id, dayAgo),
	]);
	const plan = planTeamSeatByEmail({
		userId: existingUserId,
		ownerUserId: opts.team.owner_user_id,
		teamId: opts.team.id,
		memberOfTeamId: membership?.team.id ?? null,
		usedSeats,
		pendingInvites,
		maxSeats: opts.team.max_seats,
		seatsGivenToday,
	});
	if (plan.do === "refuse") return { ok: false, status: plan.status, error: plan.error };
	if (plan.do === "nothing" && existingUserId) {
		return { ok: true, userId: existingUserId, email, added: false };
	}

	const { userId } = await ensureUserForGuestCheckout(supabase, email);
	const { error } = await supabase.from("team_members").insert({
		team_id: opts.team.id,
		user_id: userId,
		role: "member",
		// Marks a seat the owner gave by address, as against one taken through a link.
		invited_by: opts.actorUserId,
		accepted_at: new Date().toISOString(),
	});
	if (error) {
		// An account is on one team at a time (unique on user_id): it joined one in the meantime.
		if (error.code === "23505") {
			const now = await getTeamMembership(supabase, userId);
			if (now?.team.id === opts.team.id) return { ok: true, userId, email, added: false };
			return {
				ok: false,
				status: 409,
				error: "That address is on another team and has to leave it before it can take a seat here.",
			};
		}
		return { ok: false, status: 500, error: "The seat could not be saved. Try again." };
	}

	// Two adds at the same moment can both find the last seat free. Counted
	// again with this one in, a seat past the plan's count is given straight back.
	const [seatsNow, pendingNow] = await Promise.all([
		countTeamSeats(supabase, opts.team.id),
		countPendingTeamInvites(supabase, opts.team.id),
	]);
	if (seatsNow + pendingNow > opts.team.max_seats) {
		await supabase.from("team_members").delete().eq("team_id", opts.team.id).eq("user_id", userId);
		return { ok: false, status: 409, error: TEAM_SEAT_TAKEN_MEANWHILE };
	}

	await recordTeamSeatByAddress(supabase, {
		teamId: opts.team.id,
		createdBy: opts.actorUserId,
		userId,
		email,
	});
	if (!opts.deferSync) await finishTeamSeat(supabase, userId);
	return { ok: true, userId, email, added: true };
}

/**
 * A new seat's plan and its team's shared pipelines, now rather than at the
 * person's next sign-in. Never throws: the seat is already theirs, and the
 * owner's next plan sync brings every seat up to date again.
 */
export async function finishTeamSeat(supabase: SupabaseClient, userId: string): Promise<void> {
	try {
		await syncUserEntitlementsById(supabase, userId);
	} catch (err) {
		console.error("[team] plan sync for a new seat failed", err);
	}
	try {
		await reconcileTeamPipelineShares(supabase, userId);
	} catch (err) {
		console.error("[team] team pipeline shares update failed", err);
	}
}
