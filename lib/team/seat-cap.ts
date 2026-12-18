/** Pending invites count toward the team's seat cap (owner included): 5 on Team, 5 or 10 on a lifetime team. */
export function teamInviteBlockedReason(
	usedSeats: number,
	pendingInvites: number,
	maxSeats: number,
): string | null {
	if (usedSeats >= maxSeats) return `All ${maxSeats} seats are filled.`;
	if (usedSeats + pendingInvites >= maxSeats) {
		return "Pending invites already fill the remaining seats.";
	}
	return null;
}

export type TeamSeatByEmailPlan =
	| { do: "add" }
	/** Nothing to do: the address already has a seat here. */
	| { do: "nothing"; why: "is_owner" | "already_on_team" }
	| { do: "refuse"; status: number; error: string };

/**
 * Pure: how many seats a team may hand out in any 24 hours, by address or by
 * link. Each seat given by address makes an account when there is none and
 * sends one email, to an address its owner did not type, so removing and
 * adding again is not a way to do either without end. Three times the plan's
 * seats leaves room to fill a team and fix every typo in it on the same day.
 */
export function teamSeatDailyCap(maxSeats: number): number {
	return Math.max(10, maxSeats * 3);
}

export const TEAM_SEAT_DAILY_CAP_REACHED =
	"This team has added a lot of seats today. Try again tomorrow, or make an invite link.";

/**
 * Pure: what typing an address into a team's seats does.
 *
 * The owner adds a teammate by email and the seat is theirs at once, whether or
 * not the address has an account yet. One is made when it has none, on the
 * footing of the guest checkout (lib/payments/guest-checkout.ts): the first
 * sign-in with that address claims it, so a wrong address typed on purpose is
 * a gift, not a way in.
 *
 * Nothing is taken from anyone. An account that already has a seat here keeps
 * it, an account on another team is left there (an account is on one team at a
 * time), and the cap counts pending invite links the way a new link does.
 */
export function planTeamSeatByEmail(opts: {
	/** The account the address belongs to, when it has one. */
	userId: string | null;
	ownerUserId: string;
	teamId: string;
	/** The team that account is on now, if any. */
	memberOfTeamId: string | null;
	usedSeats: number;
	pendingInvites: number;
	maxSeats: number;
	/** Seats this team has handed out in the last 24 hours ({@link teamSeatDailyCap}). */
	seatsGivenToday: number;
}): TeamSeatByEmailPlan {
	if (opts.userId) {
		if (opts.userId === opts.ownerUserId) return { do: "nothing", why: "is_owner" };
		if (opts.memberOfTeamId === opts.teamId) return { do: "nothing", why: "already_on_team" };
		if (opts.memberOfTeamId) {
			return {
				do: "refuse",
				status: 409,
				error: "That address is on another team and has to leave it before it can take a seat here.",
			};
		}
	}
	const blocked = teamInviteBlockedReason(opts.usedSeats, opts.pendingInvites, opts.maxSeats);
	if (blocked) return { do: "refuse", status: 403, error: blocked };
	if (opts.seatsGivenToday >= teamSeatDailyCap(opts.maxSeats)) {
		return { do: "refuse", status: 429, error: TEAM_SEAT_DAILY_CAP_REACHED };
	}
	return { do: "add" };
}

/**
 * Pure: a team member as the team's own list may show them.
 *
 * A seat the owner added by typing an address (`invited_by` is set; a seat
 * taken through an invite link has none) shows that address and nothing else.
 * Adding an address needs no say from its owner, so the account's name stays
 * out of it: otherwise typing any address would tell you whose it is.
 */
export function teamMemberForList<M extends { invited_by: string | null; user: { name: string | null } }>(
	member: M,
): M {
	return member.invited_by ? { ...member, user: { ...member.user, name: null } } : member;
}
