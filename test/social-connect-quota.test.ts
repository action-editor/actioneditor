/**
 * Plan step 4: social accounts through our shared HighLevel count against the
 * plan's limit; reconnecting an existing one is always allowed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { countSocialProfiles, socialLimitResponse, socialQuotaAllows } from "../lib/posting/connect-quota";
import { upgradeProductsForSocial } from "../lib/plan/grants";
import { upgradeFromBody, upgradeOffersForSocial } from "../lib/plan/upgrade-offers";

const row = (platform: string, origin_id: string | null, ghl_account_id: string, display_name = "x") => ({
	platform,
	origin_id,
	ghl_account_id,
	display_name,
});

test("profiles count per platform, and reconnects of the same profile count once", () => {
	const rows = [
		row("instagram", "o1", "a1"),
		row("instagram", "o1", "a2"),
		row("instagram", "o5", "a5"),
		row("facebook", "o2", "a3"),
		row("youtube", null, "code:chan", "My channel"),
	];
	// The limit is per platform: each platform has its own count.
	assert.equal(countSocialProfiles(rows, { platform: "instagram", originId: "o7" }).used, 2);
	assert.equal(countSocialProfiles(rows, { platform: "facebook", originId: "o7" }).used, 1);
	assert.equal(countSocialProfiles(rows, { platform: "tiktok", originId: "o7" }).used, 0);
	// With no platform named, the fullest one.
	assert.equal(countSocialProfiles(rows).used, 2);
	assert.equal(countSocialProfiles([]).used, 0);
	assert.equal(countSocialProfiles(rows, { platform: "instagram", originId: "o1" }).existing, true);
	assert.equal(countSocialProfiles(rows, { platform: "youtube", accountId: "code:chan" }).existing, true);
	assert.equal(countSocialProfiles(rows, { platform: "facebook", originId: "o9", accountId: "a9" }).existing, false);
	// The same origin id on another platform is a different profile.
	assert.equal(countSocialProfiles(rows, { platform: "tiktok", originId: "o1" }).existing, false);
});

test("Free gets none, a set limit refuses past it, no limit always fits; a reconnect always fits", () => {
	assert.equal(socialQuotaAllows({ used: 0, limit: 0 }), false);
	assert.equal(socialQuotaAllows({ used: 9, limit: 10 }), true);
	assert.equal(socialQuotaAllows({ used: 10, limit: 10 }), false);
	assert.equal(socialQuotaAllows({ used: 500, limit: null }), true);
	// Over the limit after a downgrade: reconnecting is still fine.
	assert.equal(socialQuotaAllows({ used: 19, limit: 10, reconnect: true }), true);
});

test("a refused connect opens the social prompt with plans on sale that allow more (none since 2026-12-11)", async () => {
	const res = socialLimitResponse({ allowed: false, used: 3, limit: 3, platform: "youtube" });
	assert.equal(res.status, 402);
	const body = await res.json();
	assert.match(body.error, /3 of 3 YouTube accounts/);
	// Paid plans can connect their own HighLevel too, with no limit there.
	assert.match(body.error, /own HighLevel, where there is no limit/);
	assert.deepEqual(upgradeFromBody(body)?.social, { used: 3, limit: 3, platform: "YouTube" });
	// Action Editor connects 3 on each platform and Team 20: past 3, only Team allows more. Their grants
	// still say so, but neither is sold, so the prompt offers no plan.
	assert.deepEqual(upgradeProductsForSocial(3), ["prod_lrJQLyejTjhLl"]);
	assert.deepEqual(upgradeProductsForSocial(20), []);
	assert.deepEqual(upgradeProductsForSocial(0), ["prod_GQm6ACiglnNoq", "prod_lrJQLyejTjhLl"]);
	assert.deepEqual(upgradeOffersForSocial(0), []);
	assert.deepEqual(upgradeOffersForSocial(3), []);
	const free = await socialLimitResponse({ allowed: false, used: 0, limit: 0 }).json();
	assert.match(free.error, /own HighLevel/);
});
