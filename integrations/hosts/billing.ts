/**
 * Who pays for cloud work launched from a connected host, and
 * whether the host user's role has used up its monthly allowance.
 *
 * - tier "site" (only while the owner has site billing on): the owner's account pays, by its own plan: a paid plan's
 *   cloud work is unmetered (jobs wait in the fair queue), and a Free owner's
 *   work draws on that account's monthly Free credits like any other work it
 *   starts. The site's role_policy is an optional limit the admin may set: a
 *   role with a `monthlyCredits` entry (or a "default" entry) is held to it;
 *   a role with neither has no site cap.
 * - tier "own": the host user's linked account pays on its own plan; the
 *   site's caps do not apply.
 * - tier "free", or no account to bill: nobody pays (browser-only work).
 *
 * Pure; not yet called by the job routes. `creditsUsedThisMonth` is what this
 * host user has spent on the owner's account in the current month.
 */

import type { LaunchTier } from "./launch-token";
import type { HostConnection, HostUser } from "./store";

export interface HostBilling {
	billingUserId: string | null;
	payer: "site_owner" | "linked_user" | null;
	/** Monthly allowance for this user's role on the owner's account; null when no cap applies. */
	monthlyCap: number | null;
	creditsUsedThisMonth: number;
	/** True when this work must not run on the owner's account. */
	capExceeded: boolean;
}

/** The admin's monthly limit for a role on the owner's account; null when none is set (no site cap). */
export function roleMonthlyCap(site: Pick<HostConnection, "rolePolicy">, role: string): number | null {
	const policy = site.rolePolicy ?? {};
	const entry = Object.hasOwn(policy, role) ? policy[role] : Object.hasOwn(policy, "default") ? policy.default : undefined;
	const cap = entry?.monthlyCredits;
	return typeof cap === "number" && Number.isFinite(cap) && cap >= 0 ? cap : null;
}

export function resolveHostBillingUser(
	site: Pick<HostConnection, "ownerUserId" | "accountMode" | "rolePolicy" | "revokedAt" | "siteBilling">,
	hostUser: Pick<HostUser, "userId" | "role"> | null,
	opts: { tier: LaunchTier; creditsUsedThisMonth?: number; creditsNeeded?: number },
): HostBilling {
	const used = Math.max(0, opts.creditsUsedThisMonth ?? 0);
	const none: HostBilling = {
		billingUserId: null,
		payer: null,
		monthlyCap: null,
		creditsUsedThisMonth: used,
		capExceeded: false,
	};
	if (site.revokedAt !== null) return none;
	if (opts.tier === "own") {
		if (site.accountMode === "site" || !hostUser?.userId) return none;
		return { ...none, billingUserId: hostUser.userId, payer: "linked_user" };
	}
	if (opts.tier === "site") {
		if (site.accountMode === "own" || !site.siteBilling || !site.ownerUserId || !hostUser) return none;
		const cap = roleMonthlyCap(site, hostUser.role);
		const needed = Math.max(0, opts.creditsNeeded ?? 0);
		return {
			billingUserId: site.ownerUserId,
			payer: "site_owner",
			monthlyCap: cap,
			creditsUsedThisMonth: used,
			capExceeded: cap !== null && (used + needed > cap || used >= cap),
		};
	}
	return none;
}
