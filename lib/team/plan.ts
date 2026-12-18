import { grantsForProduct, mergeGrants, type PlanGrants } from "@/lib/plan/grants";
import { lifetimeGrants } from "@/lib/plan/lifetime";
import { isTeamPlan, type PlanTier } from "@/lib/plan/tiers";

/**
 * Pure: the team plan an account's own purchases give it, or null when none of
 * them is one.
 *
 * `tier` is the account's own Team membership (PayPal or a comp) and
 * `lifetimeLicense` its own lifetime licence (lib/plan/lifetime.ts). A lifetime
 * Team licence is a team plan like any other; holding both gives the union, as
 * everywhere else. What comes back is what the team's seats share: its seat
 * count, its pool and its features (`seatGrants` in lib/plan/grants.ts adds the
 * owner's AI plan on top).
 */
export function ownTeamPlanGrants(
	tier: PlanTier | null,
	lifetimeLicense: { plan: string | null } | null,
): PlanGrants | null {
	const plans = [
		isTeamPlan(tier) && tier ? grantsForProduct(tier.productId) : null,
		lifetimeLicense ? lifetimeGrants(lifetimeLicense.plan) : null,
	].filter((g): g is PlanGrants => !!g && g.maxSeats > 1);
	return plans.length > 0 ? mergeGrants(plans) : null;
}
