import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	CREATOR_AI_PRODUCT_ID,
	CREATOR_SOCIAL_PRODUCT_ID,
	FREE_GRANTS,
	GHL_REFERRAL_GRANTS,
	GRANTING_PRODUCT_IDS,
	LEGACY_STARTER_GRANTS,
	grantsForProduct,
	grantsHaveFeature,
	mergeGrants,
	STARTER_GRANTS,
	STARTER_PRODUCT_ID,
	seatGrants,
	TEAM_GRANTS,
	TEAM_PRODUCT_ID,
	upgradeProductsForFeature,
	LIFETIME_ACTION_EDITOR_GRANTS,
	LIFETIME_TEAM_10_GRANTS,
	LIFETIME_TEAM_5_GRANTS,
} from "../lib/plan/grants";
import { getPlanTier, PLAN_TIERS } from "../lib/plan/tiers";
import { ownTeamPlanGrants } from "../lib/team/plan";

const GB = 1024 * 1024 * 1024;

test("no products is Free", () => {
	assert.deepEqual(mergeGrants([]), FREE_GRANTS);
	assert.equal(grantsHaveFeature(mergeGrants([]), "cloud_compute"), false);
});

test("every legacy SKU grants Action Editor's features and keeps the limits it was sold with", () => {
	for (const id of [
		"prod_fSBL3XgI2Ha3w",
		"prod_jDQEC2Fj72QSb",
		"prod_eBeqO5GPxS7hc",
	]) {
		assert.deepEqual(grantsForProduct(id), LEGACY_STARTER_GRANTS, id);
	}
	assert.deepEqual(LEGACY_STARTER_GRANTS.features, STARTER_GRANTS.features);
	assert.equal(LEGACY_STARTER_GRANTS.maxStorageBytes, 100 * GB);
	assert.equal(LEGACY_STARTER_GRANTS.maxHostedSocialAccounts, null);
	const teamLifetime = grantsForProduct("prod_jEDYZSFVJBTEF");
	assert.deepEqual(teamLifetime?.features, ["cloud_compute", "comfy"]);
	assert.equal(teamLifetime?.maxSeats, 5);
});

test("HighLevel Access grants the Social Media plan", () => {
	assert.deepEqual(grantsForProduct("prod_Ch8DPRlvH6ZXu"), grantsForProduct(CREATOR_SOCIAL_PRODUCT_ID));
	assert.deepEqual(GHL_REFERRAL_GRANTS, grantsForProduct(CREATOR_SOCIAL_PRODUCT_ID));
});

test("Team grants every feature, ten seats, a 100 GB pool, and 20 social accounts on each platform", () => {
	const team = grantsForProduct(TEAM_PRODUCT_ID);
	assert.ok(team);
	assert.deepEqual(team.features, ["cloud_compute", "comfy", "team_share"]);
	assert.equal(team.maxStorageBytes, 100 * GB);
	assert.equal(team.storagePooled, true);
	assert.equal(team.maxHostedSocialAccounts, 20);
	assert.equal(team.maxSeats, 10);
});

test("holding both retired $39.95 plans merges Comfy, 250 GB and unlimited social", () => {
	const merged = mergeGrants([
		grantsForProduct(CREATOR_AI_PRODUCT_ID),
		grantsForProduct(CREATOR_SOCIAL_PRODUCT_ID),
	]);
	assert.deepEqual(merged.features, ["cloud_compute", "comfy"]);
	assert.equal(merged.maxStorageBytes, 250 * GB);
	assert.equal(merged.maxHostedSocialAccounts, null);
	assert.equal(merged.storagePooled, false);
});

test("Action Editor has AI generation, 3 social accounts on each platform and 20 GB; Social Media holders keep 250 GB and no limit", () => {
	assert.deepEqual(grantsForProduct(STARTER_PRODUCT_ID)?.features, ["cloud_compute", "comfy"]);
	assert.equal(grantsForProduct(STARTER_PRODUCT_ID)?.maxHostedSocialAccounts, 3);
	assert.equal(grantsForProduct(STARTER_PRODUCT_ID)?.maxStorageBytes, 20 * 1024 ** 3);
	// The $39.95 AI plan is Action Editor now.
	assert.deepEqual(grantsForProduct(CREATOR_AI_PRODUCT_ID), STARTER_GRANTS);
	const merged = mergeGrants([STARTER_GRANTS, grantsForProduct(CREATOR_SOCIAL_PRODUCT_ID)]);
	assert.equal(merged.maxHostedSocialAccounts, null);
	assert.equal(merged.maxStorageBytes, 250 * 1024 ** 3);
	assert.equal(mergeGrants([FREE_GRANTS]).maxHostedSocialAccounts, 0);
});

test("the retired Monetize With Ads product grants nothing", () => {
	assert.deepEqual(mergeGrants([grantsForProduct("prod_EUDcsEq4LvfC4")]), FREE_GRANTS);
});

test("permanent features survive with no membership", () => {
	assert.deepEqual(mergeGrants([], ["team_share"]).features, ["team_share"]);
});

test("every granting product resolves a membership tier", () => {
	for (const id of GRANTING_PRODUCT_IDS) {
		assert.ok(getPlanTier(id), id);
	}
});

test("new SKUs stay off the public grid until it is rebuilt", () => {
	for (const id of [STARTER_PRODUCT_ID, CREATOR_AI_PRODUCT_ID, CREATOR_SOCIAL_PRODUCT_ID]) {
		assert.ok(!PLAN_TIERS.some((t) => t.productId === id), id);
	}
});

test("upgrade prompts point at a product that has the feature", () => {
	for (const feature of ["cloud_compute", "comfy", "team_share"] as const) {
		const products = upgradeProductsForFeature(feature);
		assert.ok(products.length > 0, feature);
		for (const id of products) {
			const g = grantsForProduct(id);
			assert.ok(g && grantsHaveFeature(g, feature), `${feature} → ${id}`);
		}
	}
});

test("Action Editor Lifetime is cloud processing for life on 10 GB, without AI generation", () => {
	const g = LIFETIME_ACTION_EDITOR_GRANTS;
	// What the licence was sold as: the $20 plan's AI generation and limits are not part of it.
	assert.deepEqual(g.features, ["cloud_compute"]);
	assert.equal(g.maxStorageBytes, 10 * GB);
	assert.equal(g.storagePooled, false);
	assert.equal(g.maxHostedSocialAccounts, null);
	assert.equal(g.maxSeats, 1);
});

test("the lifetime plans leave the plans we sell monthly as they were", () => {
	// Action Editor bought from us has AI generation and 20 GB, and Team its 100 GB and ten seats.
	assert.equal(grantsForProduct(STARTER_PRODUCT_ID)?.maxStorageBytes, 20 * GB);
	assert.deepEqual(grantsForProduct(STARTER_PRODUCT_ID)?.features, ["cloud_compute", "comfy"]);
	assert.equal(grantsHaveFeature(TEAM_GRANTS, "comfy"), true);
	assert.equal(TEAM_GRANTS.maxStorageBytes, 100 * GB);
	assert.equal(TEAM_GRANTS.maxSeats, 10);
});

test("Team Lifetime, 5 and 10 seats, are Team without AI generation, on smaller pools", () => {
	const withoutAi = TEAM_GRANTS.features.filter((f) => f !== "comfy");
	for (const [g, seats, pool] of [
		[LIFETIME_TEAM_5_GRANTS, 5, 50 * GB],
		[LIFETIME_TEAM_10_GRANTS, 10, 100 * GB],
	] as const) {
		assert.deepEqual(g.features, withoutAi);
		assert.equal(grantsHaveFeature(g, "comfy"), false);
		assert.equal(g.maxSeats, seats);
		assert.equal(g.maxStorageBytes, pool);
		// One pool for the whole team, as on Team.
		assert.equal(g.storagePooled, true);
		assert.equal(g.maxHostedSocialAccounts, null);
	}
});

test("Action Editor on top of a lifetime plan adds generation and takes nothing away", () => {
	const owner = mergeGrants([LIFETIME_TEAM_10_GRANTS, grantsForProduct(STARTER_PRODUCT_ID)]);
	assert.deepEqual(owner.features, ["cloud_compute", "comfy", "team_share"]);
	assert.equal(owner.maxSeats, 10);
	assert.equal(owner.storagePooled, true);
	// The larger pool and the licence's unlimited social accounts stay.
	assert.equal(owner.maxStorageBytes, 100 * GB);
	assert.equal(owner.maxHostedSocialAccounts, null);
});

test("one Action Editor plan on the team's owner covers every seat", () => {
	const ownerWithAi = mergeGrants([LIFETIME_TEAM_10_GRANTS, grantsForProduct(STARTER_PRODUCT_ID)]);
	const seat = seatGrants(LIFETIME_TEAM_10_GRANTS, ownerWithAi);
	assert.deepEqual(seat.features, ["cloud_compute", "comfy", "team_share"]);
	// Only the feature is added: the pool and the seat count are the team plan's.
	assert.equal(seat.maxStorageBytes, LIFETIME_TEAM_10_GRANTS.maxStorageBytes);
	assert.equal(seat.maxSeats, 10);

	// No AI plan on the owner, no generation on the seats.
	const ownerWithout = mergeGrants([LIFETIME_TEAM_5_GRANTS]);
	assert.equal(seatGrants(LIFETIME_TEAM_5_GRANTS, ownerWithout), LIFETIME_TEAM_5_GRANTS);
	// Team already includes it, so nothing changes there.
	assert.equal(seatGrants(TEAM_GRANTS, mergeGrants([TEAM_GRANTS])), TEAM_GRANTS);
});

test("a Team membership or a lifetime Team licence makes a team; no other purchase does", () => {
	assert.equal(ownTeamPlanGrants(null, null), null);
	assert.equal(ownTeamPlanGrants(getPlanTier(STARTER_PRODUCT_ID), null), null);
	assert.equal(ownTeamPlanGrants(getPlanTier(CREATOR_AI_PRODUCT_ID), null), null);
	// Action Editor Lifetime is a one-seat licence.
	assert.equal(ownTeamPlanGrants(null, { plan: "lifetime_action_editor" }), null);
	// A licence with no plan we map counts as Action Editor Lifetime, so it makes no team either.
	assert.equal(ownTeamPlanGrants(null, { plan: null }), null);
	assert.equal(ownTeamPlanGrants(null, { plan: "something_else" }), null);

	const team5 = ownTeamPlanGrants(null, { plan: "lifetime_team_5" });
	const team10 = ownTeamPlanGrants(null, { plan: "lifetime_team_10" });
	assert.ok(team5 && team10);
	assert.equal(team5.maxSeats, 5);
	assert.equal(team5.maxStorageBytes, 50 * GB);
	assert.equal(team10.maxSeats, 10);
	assert.equal(team10.maxStorageBytes, 100 * GB);
	assert.equal(team10.storagePooled, true);
	assert.equal(grantsHaveFeature(team10, "comfy"), false);
	assert.equal(grantsHaveFeature(team10, "team_share"), true);

	// The Team membership is unchanged by any of this.
	assert.deepEqual(ownTeamPlanGrants(getPlanTier(TEAM_PRODUCT_ID), null), mergeGrants([TEAM_GRANTS]));
	// Holding both is the union: ten seats, Team's AI generation and a 100 GB pool.
	const both = ownTeamPlanGrants(getPlanTier(TEAM_PRODUCT_ID), { plan: "lifetime_team_10" });
	assert.ok(both);
	assert.equal(both.maxSeats, 10);
	assert.equal(grantsHaveFeature(both, "comfy"), true);
	assert.equal(both.maxStorageBytes, 100 * GB);
});

test("the plan sync reads a lifetime licence by its plan, for the owner's team and for its seats", () => {
	const sync = readFileSync(new URL("../lib/plan/entitlements.ts", import.meta.url), "utf8");
	// What a licence grants is its plan's, from whichever source sold it.
	assert.match(sync, /lifetimeLicense \? lifetimeGrants\(lifetimeLicense\.plan\) : null/);

	// A seat: the owner's team plan may be a lifetime licence, and the owner's AI plan reaches it.
	const seat = sync.slice(sync.indexOf("getSponsoringTeamOwner(supabase, internalUserId)"), sync.indexOf("decideGrace("));
	assert.match(seat, /activeLifetimeLicenseForUser\(supabase, sponsor\.team\.owner_user_id\)/);
	assert.match(seat, /ownTeamPlanGrants\(ownerTier, ownerLicense\)/);
	assert.match(seat, /seatGrants\(teamPlan, ownerGrants\)/);

	// The owner: the team gets as many seats as the team plan has.
	const owner = sync.slice(sync.indexOf("const holdsTeamMembership"), sync.indexOf("await writeUserEntitlements(supabase, internalUserId, entitlements)"));
	assert.match(owner, /ownTeamPlanGrants\(holdsTeamMembership \? ownTier : null, lifetimeLicense\)/);
	assert.match(owner, /maxSeats: ownTeamPlan\.maxSeats/);
});
