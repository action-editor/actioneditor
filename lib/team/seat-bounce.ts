import type { SupabaseClient } from "@supabase/supabase-js";
import { reconcileTeamPipelineShares } from "@/lib/pipeline/team-share";
import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import type { EmailDeliveryProblem, EmailDeliveryReport } from "@/lib/email/send";

/**
 * A seat email did not reach its reader: it bounced, Resend would not send to
 * the address, the reader marked it as spam, or the send failed.
 *
 * The trouble is noted on the team's record of that seat, so the owner is
 * shown which address it was (`listBouncedTeamSeats` in lib/team/seats.ts).
 * When the address itself is the trouble (bounced, suppressed, complained) the
 * seat is opened again, for the owner to give to another address. A failed
 * send can be our own doing (quota, key, domain), so the seat stays and the
 * owner is only told to let the person know.
 *
 * A seat is only taken back from an account nobody has ever signed in to. If
 * the person has signed in, they are plainly reachable some other way (Google,
 * an older mailbox), so they keep the seat and the owner is only told the
 * email did not arrive.
 *
 * Safe to run twice for one bounce: Resend delivers an event at least once.
 */
/** A seat email that did not reach its reader, as far as a delivery report says. */
export interface TeamSeatBounce {
	problem: EmailDeliveryProblem;
	teamId: string;
	userId: string;
	/** The address the report names, lowercased; empty when it names none. */
	email: string;
}

/** Pure: whether the address itself is the trouble, so the seat should open again. A failed send may be our fault. */
export function teamSeatProblemOpensSeat(problem: EmailDeliveryProblem): boolean {
	return problem !== "failed";
}

/** What an id in a tag may look like: the characters a tag allows, which a uuid is made of. */
const TAG_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Pure: the seat a delivery report says its email did not reach, or null. Only an email this app
 * tagged as a seat email with its team and account (lib/team/seat-notice.ts) names one; a sign-in
 * code that bounces is not a seat.
 */
export function teamSeatBounceFromReport(report: EmailDeliveryReport | null): TeamSeatBounce | null {
	if (!report) return null;
	const { kind, team, seat } = report.tags;
	if (kind !== "team-seat" || typeof team !== "string" || typeof seat !== "string") return null;
	if (!TAG_ID.test(team) || !TAG_ID.test(seat)) return null;
	return { problem: report.problem, teamId: team, userId: seat, email: report.email };
}

export type TeamSeatBounceOutcome = "seat_opened" | "seat_kept" | "no_such_seat";

export async function applyTeamSeatBounce(
	supabase: SupabaseClient,
	bounce: TeamSeatBounce,
): Promise<TeamSeatBounceOutcome> {
	// The team's record of giving this seat (no expiry: lib/team/seats.ts), newest first.
	const { data: records, error } = await supabase
		.from("team_invites")
		.select("id, revoked_at")
		.eq("team_id", bounce.teamId)
		.eq("used_by", bounce.userId)
		.is("expires_at", null)
		.order("created_at", { ascending: false })
		.limit(1);
	if (error) throw new Error(`team seat record read failed: ${error.message}`);
	const record = (records ?? [])[0] as { id: string; revoked_at: string | null } | undefined;
	if (!record) return "no_such_seat";
	if (!record.revoked_at) {
		const { error: markError } = await supabase
			.from("team_invites")
			.update({ revoked_at: new Date().toISOString() })
			.eq("id", record.id);
		if (markError) throw new Error(`team seat bounce note failed: ${markError.message}`);
	}

	if (!teamSeatProblemOpensSeat(bounce.problem)) return "seat_kept";

	const { data: account } = await supabase
		.from("users")
		.select("auth_user_id")
		.eq("id", bounce.userId)
		.maybeSingle();
	if (!account || account.auth_user_id) return "seat_kept";

	const { data: removed, error: removeError } = await supabase
		.from("team_members")
		.delete()
		.eq("team_id", bounce.teamId)
		.eq("user_id", bounce.userId)
		.eq("role", "member")
		.not("invited_by", "is", null)
		.select("user_id");
	if (removeError) throw new Error(`team seat removal failed: ${removeError.message}`);
	if ((removed ?? []).length > 0) {
		await syncUserEntitlementsById(supabase, bounce.userId);
		try {
			await reconcileTeamPipelineShares(supabase, bounce.userId);
		} catch (err) {
			console.error("[team] team pipeline shares update failed", err);
		}
	}
	return "seat_opened";
}
