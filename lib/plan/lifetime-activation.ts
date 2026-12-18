import type { SupabaseClient } from "@supabase/supabase-js";
import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import {
	bindLifetimeLicense,
	getLifetimeLicense,
	type LifetimeLicenseRef,
	lifetimePlanFor,
	planLifetimeActivation,
} from "@/lib/plan/lifetime";
import { addTeamSeatByEmail } from "@/lib/team/seat-email";
import { sendTeamSeatEmail } from "@/lib/team/seat-notice";
import { getTeamForOwner } from "@/lib/team/seats";

/**
 * Putting a lifetime licence on an account, for any source. The account exists
 * and its address is proved: the buyer is signed in. A source's own page
 * (an activation form) calls {@link activateLifetimeLicense}; a source
 * that knows the account when it sells (a PayPal order) records the licence on
 * it directly, then sets {@link applyLifetimePlanStorage} and resyncs.
 */

export type LifetimeActivation =
	| {
			ok: true;
			/** The licence's plan id, or null when its source sold one we do not map. */
			plan: string | null;
			userId: string;
			/** True when this call put the licence on the account; false when it was there already. */
			activatedNow: boolean;
			/** When the licence first went on that account, for one that was there already. */
			linkedAt: string | null;
	  }
	| { ok: false; reason: string };

/** Where a lifetime account's media goes: its plan's storage preference. Never throws. */
export async function applyLifetimePlanStorage(
	supabase: SupabaseClient,
	userId: string,
	plan: string | null,
): Promise<void> {
	const { error } = await supabase
		.from("users")
		.update({ preferred_storage: lifetimePlanFor(plan).preferredStorage, updated_at: new Date().toISOString() })
		.eq("id", userId);
	if (error) console.warn("[lifetime] could not set preferred_storage:", error.message);
}

/**
 * Bring an account up to date with a licence it now holds: its plan's storage
 * preference, then its entitlements.
 */
export async function finishLifetimeLicense(
	supabase: SupabaseClient,
	userId: string,
	plan: string | null,
): Promise<void> {
	await applyLifetimePlanStorage(supabase, userId, plan);
	await syncUserEntitlementsById(supabase, userId);
}

/**
 * Put a licence on the signed-in account. What happens to one that is
 * deactivated or already on an account is {@link planLifetimeActivation}.
 */
export async function activateLifetimeLicense(
	supabase: SupabaseClient,
	ref: LifetimeLicenseRef,
	userId: string,
): Promise<LifetimeActivation> {
	const license = await getLifetimeLicense(supabase, ref.source, ref.externalKey);
	const step = planLifetimeActivation({ status: license?.status, boundUserId: license?.user_id, userId });
	if (step === "license_deactivated" || step === "already_linked_to_another_account") {
		return { ok: false, reason: step };
	}
	if (step === "already_active") {
		return {
			ok: true,
			plan: license?.plan ?? null,
			userId,
			activatedNow: false,
			linkedAt: license?.linked_at ?? null,
		};
	}
	const bind = await bindLifetimeLicense(supabase, ref, userId);
	if (!bind.ok) {
		console.warn("[lifetime] bind refused:", bind.reason, { ...ref, userId });
		return { ok: false, reason: bind.reason };
	}
	await finishLifetimeLicense(supabase, userId, bind.license.plan);
	console.log("[lifetime] licence on account", { ...ref, userId, plan: bind.license.plan });
	return { ok: true, plan: bind.license.plan, userId, activatedNow: true, linkedAt: null };
}

/** What became of one address typed for a seat. */
export interface LifetimeSeatOutcome {
	/** The address as stored, or what was typed when it is not one. */
	email: string;
	result: "added" | "already" | "refused" | "invalid";
	/** Why a refused address got no seat, in words for the owner. */
	note?: string;
	/** A seat's owner has been emailed that they have it (lib/team/seat-notice.ts). */
	emailed?: boolean;
}

const SEAT_NOT_ADDED_NOW = "Could not be added just now. Add this one in the editor.";

/**
 * Seats for the teammates typed when a team licence is activated.
 *
 * The owner's team exists by now (activating the licence synced their plan,
 * which makes it). Each address goes through `addTeamSeatByEmail`, the same rule
 * the editor's Team seats uses, one at a time so the seat cap holds.
 *
 * Everyone seated is then emailed that they have a seat, together, and each
 * outcome says whether its address was (`emailed`). That includes an address
 * that had its seat already: on a form sent twice by a double click, the second
 * request finds every seat taken, and the send is one a day per seat however
 * often it is asked for (lib/team/seat-notice.ts), so nobody hears twice.
 */
export async function addLifetimeTeamSeats(
	supabase: SupabaseClient,
	opts: { ownerUserId: string; ownerEmail: string | null; emails: readonly string[] },
): Promise<{
	outcomes: LifetimeSeatOutcome[];
	/** Seats added here, whose plans the caller brings up to date (`finishTeamSeat`) once it has answered. */
	addedUserIds: string[];
}> {
	const outcomes: LifetimeSeatOutcome[] = [];
	const addedUserIds: string[] = [];
	const seated: { outcome: LifetimeSeatOutcome; userId: string }[] = [];
	const team = opts.emails.length > 0 ? await getTeamForOwner(supabase, opts.ownerUserId) : null;
	for (const email of opts.emails) {
		if (!team) {
			// A team plan whose team could not be made just now: nothing to seat anyone on.
			outcomes.push({ email, result: "refused", note: SEAT_NOT_ADDED_NOW });
			continue;
		}
		try {
			const seat = await addTeamSeatByEmail(supabase, {
				team,
				actorUserId: opts.ownerUserId,
				email,
				// Up to nine seats in one request: their plans are synced after it has answered.
				deferSync: true,
			});
			if (!seat.ok) {
				outcomes.push({ email, result: "refused", note: seat.error });
				continue;
			}
			const outcome: LifetimeSeatOutcome = { email: seat.email, result: seat.added ? "added" : "already" };
			outcomes.push(outcome);
			seated.push({ outcome, userId: seat.userId });
			if (seat.added) addedUserIds.push(seat.userId);
		} catch (err) {
			console.error("[lifetime] could not add a seat:", err);
			outcomes.push({ email, result: "refused", note: SEAT_NOT_ADDED_NOW });
		}
	}
	if (team) {
		await Promise.all(
			seated.map(async ({ outcome, userId }) => {
				outcome.emailed = await sendTeamSeatEmail({
					teamId: team.id,
					userId,
					to: outcome.email,
					ownerEmail: opts.ownerEmail,
				});
			}),
		);
	}
	return { outcomes, addedUserIds };
}
