/**
 * The month of Starter an account keeps after a downgrade (plan step 7).
 *
 * When the Team plan ends, the owner and every seat keep Starter for a month,
 * so their cloud work keeps running while the team decides. The same month
 * applies when any paid plan lapses to Free. Nothing is deleted at either end:
 * once the month is over the account is on whatever it holds itself, and
 * uploads past its cap are refused by the storage checks until it fits again.
 *
 * Grace never starts when the account still has cloud compute of its own
 * (Team → Starter, or a seat with its own plan): Starter would add nothing.
 * Nor for a seat that left or was removed from a team that still has the plan:
 * its files count against its own cap again, as on any other account.
 * It ends early as soon as the account has cloud compute again, and a return
 * to a pooled Team plan clears it and any upload block.
 *
 * Pure, so the sync and the tests share it.
 */

import { grantsHaveFeature, type Feature, type PlanGrants } from "@/lib/plan/grants";

export const GRACE_TIER = "starter";
export const GRACE_DAYS = 30;

export type GraceReason = "team_ended" | "plan_ended";

/** What the stored `user_entitlements` row said before this sync. */
export interface StoredGraceState {
	features: readonly Feature[];
	pooled: boolean;
	graceTier: string | null;
	graceUntil: string | null;
}

/** Column changes for `user_entitlements`; absent keys stay as stored. */
export interface GraceColumns {
	grace_tier?: string | null;
	grace_until?: string | null;
	grace_reason?: GraceReason | null;
	uploads_blocked?: boolean;
}

export interface GraceDecision {
	/** Starter is merged on top of the account's own grants while true. */
	inGrace: boolean;
	columns: GraceColumns;
}

const CLEARED: GraceColumns = { grace_tier: null, grace_until: null, grace_reason: null };

export function isGraceActive(
	state: Pick<StoredGraceState, "graceTier" | "graceUntil">,
	now: number,
): boolean {
	return (
		state.graceTier === GRACE_TIER &&
		state.graceUntil !== null &&
		Date.parse(state.graceUntil) > now
	);
}

/**
 * The grace state after a sync that derived `next` for an account whose row
 * was `prev` (null when it was never synced, which never starts grace).
 */
export function decideGrace(
	prev: StoredGraceState | null,
	next: {
		grants: PlanGrants;
		pooled: boolean;
		/** Still a member of a team (the owner always is). */
		onTeam: boolean;
	},
	now: number = Date.now(),
): GraceDecision {
	const hadGrace = Boolean(prev?.graceTier || prev?.graceUntil);
	if (next.pooled) {
		return { inGrace: false, columns: hadGrace ? { ...CLEARED, uploads_blocked: false } : {} };
	}
	const hasCompute = grantsHaveFeature(next.grants, "cloud_compute");
	if (!prev) return { inGrace: false, columns: {} };

	if (isGraceActive(prev, now)) {
		if (hasCompute) return { inGrace: false, columns: CLEARED };
		return { inGrace: true, columns: {} };
	}
	// A window that ran out: the account is on its own grants from here.
	if (hadGrace) return { inGrace: false, columns: CLEARED };

	if (hasCompute) return { inGrace: false, columns: {} };
	const lostPool = prev.pooled;
	if (lostPool && !next.onTeam) return { inGrace: false, columns: {} };
	const lostPaid = prev.features.includes("cloud_compute");
	if (!lostPool && !lostPaid) return { inGrace: false, columns: {} };
	return {
		inGrace: true,
		columns: {
			grace_tier: GRACE_TIER,
			grace_until: new Date(now + GRACE_DAYS * 86_400_000).toISOString(),
			grace_reason: lostPool ? "team_ended" : "plan_ended",
		},
	};
}
