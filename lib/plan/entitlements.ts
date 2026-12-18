import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";
import { freeEditorAccessEnabled } from "@/lib/sites/cra-site";
import {
	activeLifetimeLicenseForUser,
	getLifetimePlan,
	lifetimeGrants,
	type LifetimeLicenseRef,
	type LifetimeLicenseRow,
	type LifetimePlan,
} from "@/lib/plan/lifetime";
import {
	type Feature,
	FEATURES,
	GHL_REFERRAL_GRANTS,
	grantsForProduct,
	grantsHaveFeature,
	mergeGrants,
	type PlanGrants,
	STARTER_GRANTS,
	seatGrants,
} from "@/lib/plan/grants";
import { decideGrace, type GraceColumns, type StoredGraceState } from "@/lib/plan/entitlement-grace";
import { userHasGhlReferralAccess } from "@/lib/ghl/referral-lifecycle";
import {
	LIFETIME_GRANT_TIER,
	PAID_TIER_MAX_STORAGE_BYTES,
	getPlanTier,
	isTeamPlan,
	pickHighestTier,
	statusGrantsPlanAccess,
	type PlanTier,
} from "@/lib/plan/tiers";
import { ownTeamPlanGrants } from "@/lib/team/plan";
import {
	ensureTeamForOwner,
	getSponsoringTeamOwner,
	getTeamForOwner,
	getTeamMembership,
	listTeamMemberUserIds,
} from "@/lib/team/seats";
import { readPlanMembershipsChecked } from "@/lib/plan/memberships";
import { isPaymentMembershipId } from "@/lib/payments/status";

export { listActivePlanMemberships } from "@/lib/plan/memberships";

/**
 * Read everything that grants the user a plan, derive their effective tier
 * from our `PLAN_TIERS` table, and write the resulting entitlements back to
 * `public.users` (`has_upgraded`) and `user_entitlements`.
 *
 * Grant sources, all consulted on every sync because this overwrites
 * `has_upgraded` wholesale:
 *
 *   1. Plan memberships (lib/plan/memberships.ts): payments by any method
 *      (lib/payments: subscriptions, prepaid periods, orders), and legacy products kept from the retired billing system.
 *   2. An active lifetime licence from any source (`lib/plan/lifetime.ts`):
 *      a one-time order for a lifetime plan, … What it grants is its plan's.
 *   3. Comped plans (`entitlement_comps`), an in-window HighLevel referral, and
 *      a sponsoring team owner's plan.
 */

export { statusGrantsPlanAccess } from "@/lib/plan/tiers";

export interface UserEntitlements {
	tier: PlanTier | null;
	hasUpgraded: boolean;
	/**
	 * Max post-media storage bytes the user is allowed across all projects
	 * they own. Falls back to `FREE_TIER_MAX_STORAGE_BYTES` for users with no
	 * active paid tier so existing free users keep working unchanged.
	 */
	maxStorageBytes: number;
	activeMemberships: ResolvedMembership[];
	/** The plan of the account's best active lifetime licence, when it holds one. */
	lifetimePlan: LifetimePlan | null;
	/** Which licence that is. */
	lifetimeLicense: LifetimeLicenseRef | null;
	/** Which source(s) granted access. Empty when the user is on the free tier. */
	sources: EntitlementSource[];
	/** Every product the user holds, merged into features (`lib/plan/grants.ts`). */
	grants: PlanGrants;
	/** Team owner whose pooled storage this user draws on, when sponsored. */
	storagePoolOwnerId: string | null;
	/** In a downgrade grace month: Starter is merged into `hasUpgraded` and the cap. */
	inGrace?: boolean;
}

export type EntitlementSource = "legacy" | "payment" | "lifetime" | "team" | "comp" | "ghl_referral";

export interface ResolvedMembership {
	id: string;
	productId: string;
	planId: string | null;
	status: string;
	renewalPeriodStart: string | null;
	renewalPeriodEnd: string | null;
	tier: PlanTier;
}

/** Id prefix for comped plans (`entitlement_comps`). */
const COMP_MEMBERSHIP = "comp:";

/**
 * Comped plans for this user's email, as memberships. A comp counts exactly
 * like holding the product, including Team seats. Unreadable reads as none.
 */
async function readCompMemberships(
	supabase: SupabaseClient,
	internalUserId: string,
): Promise<ResolvedMembership[]> {
	try {
		const { data: user } = await supabase
			.from("users")
			.select("email")
			.eq("id", internalUserId)
			.maybeSingle();
		const email = ((user as { email?: string | null } | null)?.email ?? "").trim().toLowerCase();
		if (!email) return [];
		const { data, error } = await supabase
			.from("entitlement_comps")
			.select("product_id")
			.eq("email", email);
		if (error || !Array.isArray(data)) return [];
		const out: ResolvedMembership[] = [];
		for (const row of data as Array<{ product_id?: string | null }>) {
			const productId = row.product_id ?? "";
			const tier = getPlanTier(productId);
			if (!tier) continue;
			out.push({
				id: `${COMP_MEMBERSHIP}${productId}`,
				productId,
				planId: null,
				status: "active",
				renewalPeriodStart: null,
				renewalPeriodEnd: null,
				tier,
			});
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Combine memberships and a lifetime licence into one entitlement set.
 *
 * A licence grants what its plan does (`lifetimeGrants`), and that merges with
 * the account's memberships: features combine and the larger storage cap wins,
 * so a buyer who also holds a paid plan keeps that plan's.
 */
export function deriveEntitlements(
	memberships: ResolvedMembership[],
	lifetimeLicense: Pick<LifetimeLicenseRow, "source" | "external_key" | "plan"> | null = null,
	permanentFeatures: readonly Feature[] = [],
): UserEntitlements {
	const tier = pickHighestTier(memberships.map((m) => m.tier));

	const sources: EntitlementSource[] = [];
	if (memberships.some((m) => isPaymentMembershipId(m.id))) sources.push("payment");
	if (memberships.some((m) => !isPaymentMembershipId(m.id))) sources.push("legacy");
	if (lifetimeLicense) sources.push("lifetime");

	const grants = mergeGrants(
		[
			...memberships.map((m) => grantsForProduct(m.productId)),
			lifetimeLicense ? lifetimeGrants(lifetimeLicense.plan) : null,
		],
		permanentFeatures,
	);

	return {
		tier,
		hasUpgraded: grantsHaveFeature(grants, "cloud_compute"),
		maxStorageBytes: storageCapForUsersRow(grants),
		activeMemberships: memberships,
		lifetimePlan: lifetimeLicense ? (getLifetimePlan(lifetimeLicense.plan) ?? null) : null,
		lifetimeLicense: lifetimeLicense
			? { source: lifetimeLicense.source, externalKey: lifetimeLicense.external_key }
			: null,
		sources,
		grants,
		storagePoolOwnerId: null,
	};
}

/**
 * The per-user cap written to `users.max_storage_bytes`. A pooled Team cap is
 * one pool for the whole team, which quota checks read from the pool
 * (lib/storage/pool.ts); the users row keeps the paid per-user cap.
 */
function storageCapForUsersRow(grants: PlanGrants): number {
	if (grants.storagePooled) return PAID_TIER_MAX_STORAGE_BYTES;
	return grants.maxStorageBytes;
}

function isFeature(value: unknown): value is Feature {
	return typeof value === "string" && (FEATURES as readonly string[]).includes(value);
}

interface StoredEntitlementRow {
	/** Features kept beyond any membership (a Team payer's Content Rewards). */
	permanentFeatures: Feature[];
	/** Null when the row is missing or unreadable, which never starts grace. */
	grace: StoredGraceState | null;
}

function toFeatureList(raw: unknown): Feature[] {
	return Array.isArray(raw) ? raw.filter(isFeature) : [];
}

/** The stored row this sync replaces. Unreadable reads as empty. */
async function readStoredEntitlementRow(
	supabase: SupabaseClient,
	internalUserId: string,
): Promise<StoredEntitlementRow> {
	try {
		const { data, error } = await supabase
			.from("user_entitlements")
			.select("features, permanent_features, storage_pool_owner_id, grace_tier, grace_until")
			.eq("user_id", internalUserId)
			.maybeSingle();
		if (error || !data) return { permanentFeatures: [], grace: null };
		const row = data as {
			features?: unknown;
			permanent_features?: unknown;
			storage_pool_owner_id?: string | null;
			grace_tier?: string | null;
			grace_until?: string | null;
		};
		return {
			permanentFeatures: toFeatureList(row.permanent_features),
			grace: {
				features: toFeatureList(row.features),
				pooled: Boolean(row.storage_pool_owner_id),
				graceTier: row.grace_tier ?? null,
				graceUntil: row.grace_until ?? null,
			},
		};
	} catch {
		return { permanentFeatures: [], grace: null };
	}
}

/**
 * Free accounts: any signed-in account may use the editor, as Free. Paid work
 * is gated by feature (lib/plan/entitlements-read.ts) and storage by cap
 * (lib/storage/usage.ts), so letting Free in costs only what Free is allowed.
 */
export { freeEditorAccessEnabled } from "@/lib/sites/cra-site";

/**
 * Whether this account may open the editor: a paid row, free access on, or an
 * in-window HighLevel referral. Also the `/login` skip gate, so a leftover
 * unpaid session cookie does not bounce `/login` → `/app` → `/upgrade`.
 */
export async function internalUserHasEditorAccess(internalUserId: string): Promise<boolean> {
	if (!internalUserId) return false;
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("users")
		.select("has_upgraded")
		.eq("id", internalUserId)
		.maybeSingle();
	if (!data) return false;
	if ((data as { has_upgraded?: boolean }).has_upgraded) return true;
	if (freeEditorAccessEnabled()) return true;
	return userHasGhlReferralAccess(supabase, internalUserId);
}

function syntheticLifetimeGrantMembership(): ResolvedMembership {
	return {
		id: "lifetime-grant",
		productId: LIFETIME_GRANT_TIER.productId,
		planId: null,
		status: "completed",
		renewalPeriodStart: null,
		renewalPeriodEnd: null,
		tier: LIFETIME_GRANT_TIER,
	};
}

/**
 * Write Individual Lifetime entitlements when the user is not already paid.
 * Does not downgrade a higher paid plan or lifetime licence.
 */
export async function ensureLifetimeGrantEntitlements(
	supabase: SupabaseClient,
	internalUserId: string,
): Promise<void> {
	if (!internalUserId) return;
	const { data } = await supabase
		.from("users")
		.select("has_upgraded")
		.eq("id", internalUserId)
		.maybeSingle();
	if ((data as { has_upgraded?: boolean } | null)?.has_upgraded) return;
	await writeUserEntitlements(
		supabase,
		internalUserId,
		deriveEntitlements([syntheticLifetimeGrantMembership()]),
	);
}

/** Whether the stored `users` row is paid. Unreadable reads as paid, so it is kept. */
async function storedAsPaid(supabase: SupabaseClient, internalUserId: string): Promise<boolean> {
	try {
		const { data, error } = await supabase
			.from("users")
			.select("has_upgraded")
			.eq("id", internalUserId)
			.maybeSingle();
		if (error) return true;
		return Boolean(data?.has_upgraded);
	} catch {
		return true;
	}
}

/**
 * Write derived entitlements onto `public.users`. Returns the row that was
 * written (or `null` when no change was needed).
 */
export async function writeUserEntitlements(
	supabase: SupabaseClient,
	internalUserId: string,
	entitlements: UserEntitlements,
): Promise<void> {
	if (!internalUserId) return;
	await supabase
		.from("users")
		.update({
			max_storage_bytes: entitlements.maxStorageBytes,
			has_upgraded: entitlements.hasUpgraded,
			updated_at: new Date().toISOString(),
		})
		.eq("id", internalUserId);
}

/**
 * Upsert the merged grants into `user_entitlements`. Best-effort: a failed
 * write must not fail the sync. `features` is the account's own grants; a
 * grace month is its own columns, which change only when `graceColumns` says.
 */
async function writeFeatureEntitlements(
	supabase: SupabaseClient,
	internalUserId: string,
	entitlements: UserEntitlements,
	permanentFeatures: readonly Feature[],
	graceColumns: GraceColumns = {},
): Promise<void> {
	const { grants } = entitlements;
	const row: Record<string, unknown> = {
		...graceColumns,
		user_id: internalUserId,
		features: [...grants.features],
		permanent_features: [...permanentFeatures],
		max_storage_bytes: grants.maxStorageBytes,
		max_hosted_social_accounts: grants.maxHostedSocialAccounts,
		storage_pool_owner_id: entitlements.storagePoolOwnerId,
		source_product_ids: entitlements.activeMemberships.map((m) => m.productId),
		synced_at: new Date().toISOString(),
	};
	// Legacy: free credits are monthly now and lib/plan/entitlements-read.ts no longer
	// reads this column; it is kept in step for older readers of the row.
	if (grantsHaveFeature(grants, "cloud_compute")) row.trial_eligible = false;
	try {
		const { error } = await supabase
			.from("user_entitlements")
			.upsert(row, { onConflict: "user_id" });
		if (error) console.warn("[plan-entitlements] user_entitlements write failed:", error.message);
	} catch (err) {
		console.warn("[plan-entitlements] user_entitlements write failed:", err);
	}
}

/**
 * One-shot: read memberships plus any active lifetime licence, derive
 * entitlements, write to DB. Safe to call from a webhook handler, server action,
 * or cron.
 */
export async function syncUserEntitlements(
	supabase: SupabaseClient,
	{
		internalUserId,
		skipTeamCascade = false,
		dryRun = false,
	}: {
		internalUserId: string;
		skipTeamCascade?: boolean;
		/** Derive and return only: no team, `users` or `user_entitlements` writes. */
		dryRun?: boolean;
	},
): Promise<UserEntitlements> {
	const [ownRead, lifetimeLicense] = await Promise.all([
		readPlanMembershipsChecked(supabase, { internalUserId }),
		activeLifetimeLicenseForUser(supabase, internalUserId),
	]);
	const memberships = ownRead.memberships;
	let plansUnreadable = ownRead.unreadable;
	const [compMemberships, stored, ghlReferral] = await Promise.all([
		readCompMemberships(supabase, internalUserId),
		readStoredEntitlementRow(supabase, internalUserId),
		userHasGhlReferralAccess(supabase, internalUserId).catch(() => false),
	]);
	const { permanentFeatures } = stored;
	const resolvedMemberships = [...memberships, ...compMemberships];
	let entitlements = deriveEntitlements(resolvedMemberships, lifetimeLicense, permanentFeatures);
	if (compMemberships.length > 0) {
		entitlements = { ...entitlements, sources: [...entitlements.sources, "comp"] };
	}
	if (ghlReferral) {
		// An in-window HighLevel referral gets the Social Media plan.
		const grants = mergeGrants([entitlements.grants, GHL_REFERRAL_GRANTS], permanentFeatures);
		entitlements = {
			...entitlements,
			hasUpgraded: true,
			maxStorageBytes: storageCapForUsersRow(grants),
			sources: [...entitlements.sources, "ghl_referral"],
			grants,
		};
	}

	if (!entitlements.hasUpgraded) {
		const sponsor = await getSponsoringTeamOwner(supabase, internalUserId);
		if (sponsor) {
			const ownerRead = await readPlanMembershipsChecked(supabase, {
				internalUserId: sponsor.team.owner_user_id,
			});
			if (ownerRead.unreadable) plansUnreadable = true;
			const ownerMemberships = [
				...ownerRead.memberships,
				...(await readCompMemberships(supabase, sponsor.team.owner_user_id)),
			];
			const ownerTier = pickHighestTier(ownerMemberships.map((m) => m.tier));
			const ownerLicense = await activeLifetimeLicenseForUser(supabase, sponsor.team.owner_user_id);
			const teamPlan = ownTeamPlanGrants(ownerTier, ownerLicense);
			if (teamPlan) {
				// Everything the owner holds: one AI plan there covers every seat.
				const ownerGrants = mergeGrants([
					...ownerMemberships.map((m) => grantsForProduct(m.productId)),
					ownerLicense ? lifetimeGrants(ownerLicense.plan) : null,
				]);
				const grants = mergeGrants(
					[entitlements.grants, seatGrants(teamPlan, ownerGrants)],
					permanentFeatures,
				);
				entitlements = {
					...entitlements,
					// A lifetime team has no membership tier to show; the seat keeps its own.
					tier: isTeamPlan(ownerTier) && ownerTier ? ownerTier : entitlements.tier,
					hasUpgraded: true,
					maxStorageBytes: storageCapForUsersRow(grants),
					sources: [...entitlements.sources, "team"],
					grants,
					storagePoolOwnerId: grants.storagePooled ? sponsor.team.owner_user_id : null,
				};
			}
		}
	}
	if (!entitlements.storagePoolOwnerId && entitlements.grants.storagePooled) {
		entitlements = { ...entitlements, storagePoolOwnerId: internalUserId };
	}

	// A month of Starter after the Team plan or a paid plan ends
	// (lib/plan/entitlement-grace.ts). `grants` stays the account's own; the users
	// row and has_upgraded carry the grace.
	const grace = decideGrace(stored.grace, {
		grants: entitlements.grants,
		pooled: entitlements.storagePoolOwnerId !== null,
		onTeam: stored.grace?.pooled ? (await getTeamMembership(supabase, internalUserId)) !== null : false,
	});
	if (grace.inGrace) {
		const withGrace = mergeGrants([entitlements.grants, STARTER_GRANTS], permanentFeatures);
		entitlements = {
			...entitlements,
			hasUpgraded: true,
			maxStorageBytes: storageCapForUsersRow(withGrace),
			inGrace: true,
		};
	}

	const ownTier = entitlements.tier;
	if (dryRun) return entitlements;

	// A team for the account's own team plan: a Team membership it holds itself
	// (not the one a seat shows, which is its owner's) or a lifetime Team licence.
	const holdsTeamMembership =
		isTeamPlan(ownTier) &&
		(entitlements.sources.includes("legacy") ||
			entitlements.sources.includes("payment") ||
			entitlements.sources.includes("comp"));
	const ownTeamPlan = ownTeamPlanGrants(holdsTeamMembership ? ownTier : null, lifetimeLicense);
	if (ownTeamPlan) {
		await ensureTeamForOwner(supabase, {
			ownerUserId: internalUserId,
			maxSeats: ownTeamPlan.maxSeats,
		});
	}

	if (plansUnreadable && (!entitlements.hasUpgraded || (await storedAsPaid(supabase, internalUserId)))) {
		// A plan read failed, so this result can only be lower than the truth:
		// writing it would set has_upgraded=false on a paying account (on every
		// sign-in, since sign-in syncs) or save a lower comp in place of its
		// plan. Only a stored free row is safe to overwrite, since that can only rise.
		console.error(
			"[plan-entitlements] plans unreadable for",
			internalUserId,
			"— leaving stored entitlements unchanged",
		);
		return entitlements;
	}
	await writeUserEntitlements(supabase, internalUserId, entitlements);
	await writeFeatureEntitlements(supabase, internalUserId, entitlements, permanentFeatures, grace.columns);

	if (!skipTeamCascade) {
		const team = await getTeamForOwner(supabase, internalUserId);
		if (team) {
			const memberIds = await listTeamMemberUserIds(supabase, team.id);
			for (const memberId of memberIds) {
				if (memberId === internalUserId) continue;
				await syncUserEntitlements(supabase, { internalUserId: memberId, skipTeamCascade: true });
			}
		}
	}

	return entitlements;
}

/** {@link syncUserEntitlements} with defaults, for callers that know only the id. */
export async function syncUserEntitlementsById(
	supabase: SupabaseClient,
	internalUserId: string,
): Promise<UserEntitlements | null> {
	if (!internalUserId) return null;
	return syncUserEntitlements(supabase, { internalUserId });
}
