/**
 * Definitive list of the paid products this app recognises and what each
 * grants. Product ids (`prod_…`) are our own keys: the payment methods sell the
 * current ones (lib/payments/catalog.ts), and the retired ones
 * still resolve for accounts that hold them as legacy products
 * (lib/plan/memberships.ts).
 *
 * Server code uses these to materialize entitlements into `public.users`
 * (`has_upgraded`, `max_storage_bytes`) so quota checks stay fast.
 *
 * `prod_eBeqO5GPxS7hc` is a hidden lifetime grant (not a checkout SKU): its
 * holders are paid Individual Lifetime, no expiry. It is resolved by
 * `getPlanTier` and must not be appended to `PLAN_TIERS` (that array drives
 * the public upgrade grid).
 */

import {
	CREATOR_AI_PRODUCT_ID,
	CREATOR_SOCIAL_PRODUCT_ID,
	grantsForProduct,
	STARTER_PRODUCT_ID,
} from "@/lib/plan/grants";

export type PlanBillingKind = "monthly" | "lifetime";

export interface PlanTier {
	/** Our product id (`prod_…`). */
	productId: string;
	/** Short, sortable rank — higher is "bigger" (used to dedupe overlapping memberships). */
	rank: number;
	/** Display name for the upgrade picker. */
	name: string;
	/** Marketing one-liner for the upgrade picker. */
	tagline: string;
	/** Bulleted features for the upgrade picker. */
	features: string[];
	/** Seats included in this purchase (owner counts as a seat). */
	maxSeats: number;
	/**
	 * Max bytes of post-media storage the user is allowed to consume across
	 * every project they own. Counts both `post-media` and `post-media-private`.
	 * Files in projects shared with the user count against the *project owner's*
	 * cap, not the actor's, so this is the right column to read for the owner.
	 */
	maxStorageBytes: number;
	/** Price label for the upgrade picker. */
	priceLabel: string;
	billingKind: PlanBillingKind;
}

/** 1 GB in bytes — used for plan storage caps. */
const GB = 1024 * 1024 * 1024;

/**
 * Storage cap granted to users with no active paid subscription. Free / trial
 * users get **500 MB** of their own storage. They can still use storage on a
 * project they were invited to, which counts against that project's owner.
 */
export const FREE_TIER_MAX_STORAGE_BYTES = 500 * 1024 * 1024;

/** Silent storage grant for every paid SKU. Do not feature GB on the cards. */
export const PAID_TIER_MAX_STORAGE_BYTES = 10 * GB;

/**
 * Hidden lifetime grant. Not sold on `/upgrade`. Anyone with access is paid
 * for life (same entitlements as Individual Lifetime).
 */
export const LIFETIME_GRANT_PRODUCT_ID = "prod_eBeqO5GPxS7hc";

/**
 * HighLevel Access, no longer sold: its $39/mo holders keep Individual.
 * Kept off `PLAN_TIERS` so the public upgrade grid stays four columns.
 */
export const GHL_ACCESS_PRODUCT_ID = "prod_Ch8DPRlvH6ZXu";

const PAID_FEATURES_INDIVIDUAL = [
	"One workspace",
	"Connect social profiles and publish",
	"Local AI in the browser",
	"Pipelines, captions, and export in this tab",
];

const PAID_FEATURES_TEAM_LIFETIME = [
	"1–5 people on one purchase",
	"Each person has their own workspace and social connections",
	"Share a project or file when you choose",
	"Same editor, pipelines, and publishing as Individual",
];

/** Team ($97/mo) as its grants describe it (lib/plan/grants.ts TEAM_GRANTS). */
const PAID_FEATURES_TEAM = [
	"Up to 10 people",
	"Everything in Action Editor, for every person",
	"Up to 20 social accounts on each platform, shared by the team",
	"100 GB of storage shared by the team",
	"Share pipelines with the whole team",
];

/**
 * The products from before feature plans, plus Team (sold until 2026-12-11,
 * same product). Memberships of every row resolve; none is on sale. Individual,
 * the lifetimes and HighLevel Access get Action Editor's features with the
 * limits they were sold with (lib/plan/grants.ts LEGACY_STARTER_GRANTS). What
 * is sold is {@link UPGRADE_TIERS}.
 */
export const PLAN_TIERS: readonly PlanTier[] = [
	{
		productId: "prod_fSBL3XgI2Ha3w",
		rank: 1,
		name: "Individual",
		tagline: "One workspace. Publish and export from this tab.",
		features: PAID_FEATURES_INDIVIDUAL,
		maxSeats: 1,
		maxStorageBytes: PAID_TIER_MAX_STORAGE_BYTES,
		priceLabel: "$39 / month",
		billingKind: "monthly",
	},
	{
		productId: "prod_jDQEC2Fj72QSb",
		rank: 2,
		name: "Individual Lifetime",
		tagline: "Same Individual workspace. Pay once.",
		features: [...PAID_FEATURES_INDIVIDUAL, "Pay once. Keep it."],
		maxSeats: 1,
		maxStorageBytes: PAID_TIER_MAX_STORAGE_BYTES,
		priceLabel: "$500 one-time",
		billingKind: "lifetime",
	},
	{
		productId: "prod_lrJQLyejTjhLl",
		rank: 3,
		name: "Team",
		tagline: "Everything, for up to 10 people.",
		features: PAID_FEATURES_TEAM,
		maxSeats: 10,
		maxStorageBytes: PAID_TIER_MAX_STORAGE_BYTES,
		priceLabel: "$97 / month",
		billingKind: "monthly",
	},
	{
		productId: "prod_jEDYZSFVJBTEF",
		rank: 4,
		name: "Team Lifetime",
		tagline: "Same Team purchase. Pay once.",
		features: [...PAID_FEATURES_TEAM_LIFETIME, "Pay once. Keep it."],
		maxSeats: 5,
		maxStorageBytes: PAID_TIER_MAX_STORAGE_BYTES,
		priceLabel: "$1,000 one-time",
		billingKind: "lifetime",
	},
] as const;

/** Public checkout SKUs only. Hidden grants are not listed here. */
export const PLAN_PRODUCT_IDS: readonly string[] = PLAN_TIERS.map((t) => t.productId);

/**
 * Same workspace as Individual Lifetime. Kept off `PLAN_TIERS` so the upgrade
 * picker does not grow a third column or a buy link for this pass.
 */
export const LIFETIME_GRANT_TIER: PlanTier = {
	productId: LIFETIME_GRANT_PRODUCT_ID,
	rank: 2,
	name: "Lifetime",
	tagline: "Full access. Does not expire.",
	features: [...PAID_FEATURES_INDIVIDUAL, "Pay once. Keep it."],
	maxSeats: 1,
	maxStorageBytes: PAID_TIER_MAX_STORAGE_BYTES,
	priceLabel: "Lifetime",
	billingKind: "lifetime",
};

/**
 * Same workspace as Individual monthly. Hidden HighLevel Access $39/mo plan —
 * not listed on `/upgrade`.
 */
export const GHL_ACCESS_PAID_TIER: PlanTier = {
	productId: GHL_ACCESS_PRODUCT_ID,
	rank: 1,
	name: "HighLevel Access",
	tagline: "Keep Content Rewards AI if you leave HighLevel.",
	features: PAID_FEATURES_INDIVIDUAL,
	maxSeats: 1,
	maxStorageBytes: PAID_TIER_MAX_STORAGE_BYTES,
	priceLabel: "$39 / month",
	billingKind: "monthly",
};

function featureTier(
	productId: string,
	rank: number,
	name: string,
	tagline: string,
	features: string[],
	priceLabel: string,
	billingKind: PlanBillingKind,
): PlanTier {
	return {
		productId,
		rank,
		name,
		tagline,
		features,
		maxSeats: 1,
		maxStorageBytes: grantsForProduct(productId)?.maxStorageBytes ?? PAID_TIER_MAX_STORAGE_BYTES,
		priceLabel,
		billingKind,
	};
}

/**
 * Feature-based SKUs. What each unlocks lives in `lib/plan/grants.ts`. The
 * Team product is the existing `prod_lrJQLyejTjhLl` row above.
 */
export const FEATURE_PLAN_TIERS: readonly PlanTier[] = [
	featureTier(
		STARTER_PRODUCT_ID,
		1,
		"Action Editor",
		"Your editor in the cloud, with AI that makes images, video, and 3D.",
		[
			"Unmetered cloud processing: transcription, vision search, director videos, and rendering",
			"Unmetered AI image, video, and 3D generation",
			"Pipelines and agents keep running with the tab closed",
			"Up to 3 social accounts on each platform",
			"20 GB of storage",
		],
		"$20 / month",
		"monthly",
	),
	// No longer sold: the $20 Action Editor includes it. The row stays so a
	// membership of it still resolves, and shows as the Action Editor card.
	featureTier(
		CREATOR_AI_PRODUCT_ID,
		1,
		"AI Image and Video Generation",
		"No longer sold: Action Editor now includes AI image, video, and 3D generation.",
		["Everything in Action Editor"],
		"$39.95 / month",
		"monthly",
	),
	featureTier(
		CREATOR_SOCIAL_PRODUCT_ID,
		2,
		"Social Media",
		"No longer sold. Subscribers keep unlimited social accounts and 250 GB.",
		["Everything in Action Editor", "Unlimited social accounts", "250 GB storage"],
		"$39.95 / month",
		"monthly",
	),
];

/**
 * The plans on sale, cheapest first: what the upgrade grid shows. Nothing is
 * on sale since 2026-12-11: Action Editor ($20/month) and Team ($97/month)
 * were retired with backend generation. Their tiers above still resolve for anyone holding one
 * (`getPlanTier`, lib/plan/grants.ts), and every upgrade entry point hides
 * while this list is empty ({@link plansOnSale}).
 */
export const UPGRADE_TIERS: readonly PlanTier[] = [];

/** Whether anything is on sale: buy, upgrade and change-plan entry points show only then. */
export function plansOnSale(): boolean {
	return UPGRADE_TIERS.length > 0;
}

/**
 * Products no longer sold whose holders get Action Editor's features (the
 * older ones with larger limits, lib/plan/grants.ts). The grid shows them as
 * the Action Editor card.
 */
export const LEGACY_STARTER_PRODUCT_IDS: readonly string[] = [
	CREATOR_AI_PRODUCT_ID,
	CREATOR_SOCIAL_PRODUCT_ID,
	...PLAN_TIERS.filter((t) => t.productId !== "prod_lrJQLyejTjhLl").map((t) => t.productId),
	LIFETIME_GRANT_PRODUCT_ID,
	GHL_ACCESS_PRODUCT_ID,
];

export function isLifetimeGrantProduct(productId: string | null | undefined): boolean {
	return productId === LIFETIME_GRANT_PRODUCT_ID;
}

const ACTIVE_STATUSES = new Set(["active", "trialing", "past_due", "completed"]);

/** The hidden lifetime grant stays paid even when its membership reads expired. */
const LIFETIME_GRANT_STATUSES = new Set([...ACTIVE_STATUSES, "expired"]);

export function statusGrantsPlanAccess(productId: string, status: string): boolean {
	if (isLifetimeGrantProduct(productId)) return LIFETIME_GRANT_STATUSES.has(status);
	return ACTIVE_STATUSES.has(status);
}

export function getPlanTier(productId: string | null | undefined): PlanTier | null {
	if (!productId) return null;
	if (productId === LIFETIME_GRANT_PRODUCT_ID) return LIFETIME_GRANT_TIER;
	if (productId === GHL_ACCESS_PRODUCT_ID) return GHL_ACCESS_PAID_TIER;
	return (
		PLAN_TIERS.find((t) => t.productId === productId) ??
		FEATURE_PLAN_TIERS.find((t) => t.productId === productId) ??
		null
	);
}

/**
 * Pick the "best" tier from a list of tier identifiers (highest rank wins).
 * Rank order: Individual monthly < Individual lifetime < Team monthly < Team lifetime.
 */
export function pickHighestTier(tiers: ReadonlyArray<PlanTier | null | undefined>): PlanTier | null {
	let best: PlanTier | null = null;
	for (const t of tiers) {
		if (!t) continue;
		if (!best || t.rank > best.rank) best = t;
	}
	return best;
}

/** Team monthly or Team lifetime — owner may invite up to `maxSeats` people. */
export function isTeamPlan(tier: PlanTier | null | undefined): boolean {
	return !!tier && tier.maxSeats > 1;
}
