/**
 * What each plan product grants, as features rather than one paid bit.
 *
 * `lib/plan/tiers.ts` still says which products we sell and drives the public
 * upgrade grid. This module says what a product unlocks once bought, and how
 * several products held at once combine. It is pure (no server imports) so the
 * editor bundle can read feature names and tier lookups too.
 *
 * A user's grants are the union of every product they hold: features combine,
 * the largest storage cap wins, and an unlimited social allowance (`null`)
 * beats any number.
 *
 * Two plans were sold until 2026-12-11, when sales stopped (lib/plan/tiers.ts
 * UPGRADE_TIERS): Action Editor ($20/mo), which includes AI image and video
 * generation, and Team ($97/mo). Their grants are unchanged for anyone who
 * holds one. The $9.95 Action Editor and the $39.95
 * AI Image and Video Generation plan were merged into the $20 one; the AI
 * product id still resolves and grants the same. Products sold before that
 * (the legacy SKUs, the hidden lifetime grant, Social Media, HighLevel
 * Access) get Action Editor's features and keep the larger storage and the
 * unlimited social accounts they were sold with ({@link LEGACY_STARTER_GRANTS}).
 */

/** One unit of paid capability. Gates check these, never product ids. */
export type Feature =
	/** Our shared fleet: cloud transcription, vision, background render, background runs. */
	| "cloud_compute"
	/** ComfyUI image and video generation on the GPU fleet. */
	| "comfy"
	/** Share pipelines with the whole team. */
	| "team_share";

export const FEATURES: readonly Feature[] = [
	"cloud_compute",
	"comfy",
	"team_share",
];

export interface PlanGrants {
	features: readonly Feature[];
	/** Hosted storage cap: Supabase plus our shared HighLevel location. */
	maxStorageBytes: number;
	/**
	 * Social accounts connected through our shared HighLevel, on each platform
	 * (three YouTube channels and three TikTok accounts on a limit of 3).
	 * `null` = no limit. A team shares one count (lib/social/connect-quota.ts).
	 */
	maxHostedSocialAccounts: number | null;
	/** True when the cap is one pool shared by the owner and every team member. */
	storagePooled: boolean;
	/** Seats on one purchase, owner included. */
	maxSeats: number;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Free accounts: hosted storage for thumbnails and template assets only. */
export const FREE_GRANTS: PlanGrants = {
	features: [],
	maxStorageBytes: 500 * MB,
	maxHostedSocialAccounts: 0,
	storagePooled: false,
	maxSeats: 1,
};

/**
 * Action Editor, $20/mo: cloud processing and AI image and video generation,
 * 20 GB, three social accounts on each platform.
 */
export const STARTER_GRANTS: PlanGrants = {
	features: ["cloud_compute", "comfy"],
	maxStorageBytes: 20 * GB,
	maxHostedSocialAccounts: 3,
	storagePooled: false,
	maxSeats: 1,
};

/** AI Image and Video Generation, once $39.95/mo. No longer sold: it is Action Editor now. */
export const CREATOR_AI_GRANTS: PlanGrants = STARTER_GRANTS;

/**
 * What the products sold before the $20 plan grant: Action Editor's features,
 * with the 100 GB and unlimited social accounts they were sold with.
 */
export const LEGACY_STARTER_GRANTS: PlanGrants = {
	...STARTER_GRANTS,
	maxStorageBytes: 100 * GB,
	maxHostedSocialAccounts: null,
};

/** Social Media, $39.95/mo. No longer sold; existing subscribers keep it. */
export const CREATOR_SOCIAL_GRANTS: PlanGrants = {
	...LEGACY_STARTER_GRANTS,
	maxStorageBytes: 250 * GB,
};

/**
 * Team (up to 10 people), $97/mo: one 100 GB pool and 20 social accounts on
 * each platform, both shared by the whole team.
 */
export const TEAM_GRANTS: PlanGrants = {
	features: ["cloud_compute", "comfy", "team_share"],
	maxStorageBytes: 100 * GB,
	maxHostedSocialAccounts: 20,
	storagePooled: true,
	maxSeats: 10,
};

/**
 * Legacy multi-seat purchases keep their seats; each seat gets the legacy
 * grants.
 */
const LEGACY_TEAM_GRANTS: PlanGrants = {
	...LEGACY_STARTER_GRANTS,
	features: ["cloud_compute", "comfy"],
	maxSeats: 5,
};

/**
 * Lifetime plans (lib/plan/lifetime.ts): our own plans paid for once, from any
 * source (a PayPal one-time order, …). Each includes everything in the
 * ones below it. Two things differ from the plans they mirror. None includes AI
 * generation (`comfy`): a buyer adds it with the AI plan, and one AI plan on a
 * team's owner covers every seat ({@link seatGrants}). And the storage caps are
 * smaller, since a lifetime account keeps its media in our shared HighLevel
 * location.
 *
 * They are spelled out rather than derived from the plans we sell monthly, so a
 * change to those never changes what a licence bought.
 */

/** Action Editor Lifetime: cloud processing for one person, on 10 GB, with unlimited social accounts. */
export const LIFETIME_ACTION_EDITOR_GRANTS: PlanGrants = {
	features: ["cloud_compute"],
	maxStorageBytes: 10 * GB,
	maxHostedSocialAccounts: null,
	storagePooled: false,
	maxSeats: 1,
};

/** Team Lifetime, 5 seats: Team without AI generation, on one 50 GB pool. */
export const LIFETIME_TEAM_5_GRANTS: PlanGrants = {
	features: ["cloud_compute", "team_share"],
	maxStorageBytes: 50 * GB,
	maxHostedSocialAccounts: null,
	storagePooled: true,
	maxSeats: 5,
};

/** Team Lifetime, 10 seats: the same with ten seats and a 100 GB pool. */
export const LIFETIME_TEAM_10_GRANTS: PlanGrants = {
	...LIFETIME_TEAM_5_GRANTS,
	maxStorageBytes: 100 * GB,
	maxSeats: 10,
};

export const STARTER_PRODUCT_ID = "prod_GQm6ACiglnNoq";
export const CREATOR_AI_PRODUCT_ID = "prod_DEwKrkG2HKvKe";
export const CREATOR_SOCIAL_PRODUCT_ID = "prod_jIuSuMNzzbl05";
export const TEAM_PRODUCT_ID = "prod_lrJQLyejTjhLl";

/**
 * Product id → grants. Legacy ids sit beside the current SKUs so a resync
 * moves every existing buyer onto features without a migration.
 */
const PRODUCT_GRANTS: Readonly<Record<string, PlanGrants>> = {
	[STARTER_PRODUCT_ID]: STARTER_GRANTS,
	[CREATOR_AI_PRODUCT_ID]: CREATOR_AI_GRANTS,
	[CREATOR_SOCIAL_PRODUCT_ID]: CREATOR_SOCIAL_GRANTS,
	[TEAM_PRODUCT_ID]: TEAM_GRANTS,
	// Legacy: $39 Individual, $500 Individual Lifetime, $1,000 Team Lifetime.
	prod_fSBL3XgI2Ha3w: LEGACY_STARTER_GRANTS,
	prod_jDQEC2Fj72QSb: LEGACY_STARTER_GRANTS,
	prod_jEDYZSFVJBTEF: LEGACY_TEAM_GRANTS,
	// Hidden lifetime grant.
	prod_eBeqO5GPxS7hc: LEGACY_STARTER_GRANTS,
	// HighLevel Access: the same as the Social Media plan.
	prod_Ch8DPRlvH6ZXu: CREATOR_SOCIAL_GRANTS,
};

/** What an in-window HighLevel referral grants: the Social Media plan. */
export const GHL_REFERRAL_GRANTS: PlanGrants = CREATOR_SOCIAL_GRANTS;

/** Product ids that grant anything here. */
export const GRANTING_PRODUCT_IDS: readonly string[] = Object.keys(PRODUCT_GRANTS);

export function grantsForProduct(productId: string | null | undefined): PlanGrants | null {
	if (!productId) return null;
	return PRODUCT_GRANTS[productId] ?? null;
}

/**
 * What a seat on a team gets: the team plan's grants, plus AI generation when
 * the team's owner holds it. `owner` is everything the owner holds, merged. One
 * AI plan on the owner covers every seat, which is how a team bought without
 * AI generation (a lifetime team) adds it for everyone at once.
 */
export function seatGrants(teamPlan: PlanGrants, owner: PlanGrants): PlanGrants {
	if (!owner.features.includes("comfy") || teamPlan.features.includes("comfy")) return teamPlan;
	const features = new Set<Feature>([...teamPlan.features, "comfy"]);
	return { ...teamPlan, features: FEATURES.filter((f) => features.has(f)) };
}

/** Larger of two social allowances, where `null` (no limit) beats any number. */
function maxSocial(a: number | null, b: number | null): number | null {
	if (a === null || b === null) return null;
	return Math.max(a, b);
}

/**
 * Union of every grant the user holds, on top of Free. Order does not matter.
 * `extraFeatures` carries features kept beyond a membership, such as a Team
 * payer's Content Rewards.
 */
export function mergeGrants(
	grants: ReadonlyArray<PlanGrants | null | undefined>,
	extraFeatures: readonly Feature[] = [],
): PlanGrants {
	const features = new Set<Feature>(extraFeatures);
	let merged: PlanGrants = { ...FREE_GRANTS };
	for (const g of grants) {
		if (!g) continue;
		for (const f of g.features) features.add(f);
		merged = {
			features: [],
			maxStorageBytes: Math.max(merged.maxStorageBytes, g.maxStorageBytes),
			maxHostedSocialAccounts: maxSocial(
				merged.maxHostedSocialAccounts,
				g.maxHostedSocialAccounts,
			),
			storagePooled: merged.storagePooled || g.storagePooled,
			maxSeats: Math.max(merged.maxSeats, g.maxSeats),
		};
	}
	return { ...merged, features: FEATURES.filter((f) => features.has(f)) };
}

export function grantsHaveFeature(grants: PlanGrants, feature: Feature): boolean {
	return grants.features.includes(feature);
}

/** Plans that allow more social accounts through our HighLevel than `currentLimit`, cheapest first. */
export function upgradeProductsForSocial(currentLimit: number): readonly string[] {
	return [STARTER_PRODUCT_ID, TEAM_PRODUCT_ID].filter((id) => {
		const limit = PRODUCT_GRANTS[id]?.maxHostedSocialAccounts;
		return limit === null || (limit ?? 0) > currentLimit;
	});
}

/** Plans with more hosted storage than `currentMaxBytes`, cheapest first. */
export function upgradeProductsForStorage(currentMaxBytes: number): readonly string[] {
	return [STARTER_PRODUCT_ID, TEAM_PRODUCT_ID].filter(
		(id) => (PRODUCT_GRANTS[id]?.maxStorageBytes ?? 0) > currentMaxBytes,
	);
}

/** The products on sale that unlock `feature`, cheapest first, for upgrade prompts. */
export function upgradeProductsForFeature(feature: Feature): readonly string[] {
	switch (feature) {
		case "cloud_compute":
		case "comfy":
			return [STARTER_PRODUCT_ID, TEAM_PRODUCT_ID];
		case "team_share":
			return [TEAM_PRODUCT_ID];
	}
}
