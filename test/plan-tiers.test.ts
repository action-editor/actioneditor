import assert from "node:assert/strict";
import { test } from "node:test";
import {
	GHL_ACCESS_PAID_TIER,
	GHL_ACCESS_PRODUCT_ID,
	getPlanTier,
	isLifetimeGrantProduct,
	isTeamPlan,
	LIFETIME_GRANT_TIER,
	FREE_TIER_MAX_STORAGE_BYTES,
	PAID_TIER_MAX_STORAGE_BYTES,
	pickHighestTier,
	PLAN_PRODUCT_IDS,
	PLAN_TIERS,
	LIFETIME_GRANT_PRODUCT_ID,
	statusGrantsPlanAccess,
} from "../lib/plan/tiers";

const EXPECTED_IDS = [
	"prod_fSBL3XgI2Ha3w",
	"prod_jDQEC2Fj72QSb",
	"prod_lrJQLyejTjhLl",
	"prod_jEDYZSFVJBTEF",
];

test("PLAN_TIERS lists the four paid plan products only", () => {
	assert.deepEqual([...PLAN_PRODUCT_IDS].sort(), [...EXPECTED_IDS].sort());
	assert.equal(PLAN_TIERS.length, 4);
	assert.ok(!PLAN_PRODUCT_IDS.includes(LIFETIME_GRANT_PRODUCT_ID));
	assert.ok(!PLAN_PRODUCT_IDS.includes(GHL_ACCESS_PRODUCT_ID));
});

test("prod_Ch8DPRlvH6ZXu is a hidden, paid monthly HighLevel Access SKU", () => {
	assert.equal(GHL_ACCESS_PRODUCT_ID, "prod_Ch8DPRlvH6ZXu");
	const tier = getPlanTier(GHL_ACCESS_PRODUCT_ID);
	assert.equal(tier, GHL_ACCESS_PAID_TIER);
	assert.equal(tier?.billingKind, "monthly");
	assert.ok(!PLAN_TIERS.some((t) => t.productId === GHL_ACCESS_PRODUCT_ID));
});

test("prod_eBeqO5GPxS7hc is a hidden paid lifetime grant", () => {
	assert.equal(isLifetimeGrantProduct(LIFETIME_GRANT_PRODUCT_ID), true);
	assert.equal(isLifetimeGrantProduct("prod_jDQEC2Fj72QSb"), false);
	const grant = getPlanTier(LIFETIME_GRANT_PRODUCT_ID);
	assert.ok(grant);
	assert.equal(grant, LIFETIME_GRANT_TIER);
	assert.equal(grant?.billingKind, "lifetime");
	assert.equal(grant?.maxSeats, 1);
	assert.equal(grant?.maxStorageBytes, PAID_TIER_MAX_STORAGE_BYTES);
	assert.equal(isTeamPlan(grant), false);
	assert.equal(statusGrantsPlanAccess(LIFETIME_GRANT_PRODUCT_ID, "completed"), true);
	assert.equal(statusGrantsPlanAccess(LIFETIME_GRANT_PRODUCT_ID, "expired"), true);
	assert.equal(statusGrantsPlanAccess(LIFETIME_GRANT_PRODUCT_ID, "canceled"), false);
	assert.equal(statusGrantsPlanAccess("prod_fSBL3XgI2Ha3w", "expired"), false);
	assert.equal(statusGrantsPlanAccess("prod_fSBL3XgI2Ha3w", "active"), true);
});

test("storage caps are 500 MB free and 10 GB paid", () => {
	assert.equal(FREE_TIER_MAX_STORAGE_BYTES, 500 * 1024 * 1024);
	assert.equal(PAID_TIER_MAX_STORAGE_BYTES, 10 * 1024 * 1024 * 1024);
});

test("PLAN_TIERS rows grant storage, increasing rank", () => {
	let lastRank = 0;
	for (const t of PLAN_TIERS) {
		assert.equal(t.maxStorageBytes, PAID_TIER_MAX_STORAGE_BYTES, t.name);
		assert.ok(t.rank > lastRank, `${t.name} rank should be strictly greater than previous`);
		lastRank = t.rank;
		// Only Team, still sold, grants unlimited social accounts; the legacy
		// rows must not promise anything unlimited.
		if (t.productId === "prod_lrJQLyejTjhLl") continue;
		assert.ok(!t.features.some((f) => /unlimited/i.test(f)), t.name);
		assert.ok(!/unlimited/i.test(t.tagline), t.name);
	}
});

test("getPlanTier handles unknown ids and the new Individual SKU", () => {
	assert.equal(getPlanTier(null), null);
	assert.equal(getPlanTier(""), null);
	assert.equal(getPlanTier("prod_unknown"), null);
	assert.equal(getPlanTier("prod_SKbivMikKZ0DZ"), null);
	const individual = getPlanTier("prod_fSBL3XgI2Ha3w");
	assert.ok(individual);
	assert.equal(individual?.maxSeats, 1);
	assert.equal(individual?.billingKind, "monthly");
});

test("pickHighestTier prefers Team lifetime over Individual monthly", () => {
	const monthly = getPlanTier("prod_fSBL3XgI2Ha3w");
	const lifetime = getPlanTier("prod_jDQEC2Fj72QSb");
	const team = getPlanTier("prod_lrJQLyejTjhLl");
	const teamLt = getPlanTier("prod_jEDYZSFVJBTEF");
	assert.equal(pickHighestTier([]), null);
	assert.equal(pickHighestTier([null, undefined]), null);
	assert.equal(pickHighestTier([monthly, null]), monthly);
	assert.equal(pickHighestTier([monthly, lifetime]), lifetime);
	assert.equal(pickHighestTier([monthly, team, lifetime, teamLt]), teamLt);
	assert.equal(pickHighestTier([getPlanTier(LIFETIME_GRANT_PRODUCT_ID), teamLt]), teamLt);
	assert.equal(isTeamPlan(monthly), false);
	assert.equal(isTeamPlan(lifetime), false);
	assert.equal(isTeamPlan(team), true);
	assert.equal(isTeamPlan(teamLt), true);
});
