import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	CREATOR_AI_PRODUCT_ID,
	CREATOR_SOCIAL_PRODUCT_ID,
	STARTER_PRODUCT_ID,
	TEAM_PRODUCT_ID,
} from "../lib/plan/grants";
import {
	getPlanTier,
	LEGACY_STARTER_PRODUCT_IDS,
	PLAN_PRODUCT_IDS,
	plansOnSale,
	UPGRADE_TIERS,
	GHL_ACCESS_PRODUCT_ID,
	LIFETIME_GRANT_PRODUCT_ID,
} from "../lib/plan/tiers";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("upgrade grid shows Free alone: nothing is on sale since 2026-12-11, and no add-on", () => {
	const src = read("components/upgrade-plan-grid.tsx");
	assert.match(src, /UPGRADE_TIERS/);
	assert.doesNotMatch(src, /UPGRADE_ADD_ON_TIERS|addToAnyPlan/);
	assert.match(src, /FREE_PLAN_CARD/);
	// Action Editor ($20/month) and Team ($97/month) are no longer sold.
	assert.deepEqual(UPGRADE_TIERS, []);
	assert.equal(plansOnSale(), false);
	// Their tiers still resolve for anyone who holds one, at the price they were sold at.
	assert.equal(getPlanTier(STARTER_PRODUCT_ID)?.priceLabel, "$20 / month");
	assert.equal(getPlanTier(TEAM_PRODUCT_ID)?.priceLabel, "$97 / month");
	// The grid has a layout for Free alone and for Free beside the account's own retired plan, in every tone.
	for (const key of ["gridOne", "gridTwo"]) assert.equal(src.match(new RegExp(`\\b${key}: "`, "g"))?.length, 3, key);
	assert.match(src, /const held = current && !UPGRADE_TIERS\.some\(\(tier\) => tier\.productId === current\) \? getPlanTier\(current\) : null;/);
	// Social Media and the $39.95 AI plan are no longer sold; their holders show as Action Editor.
	assert.ok(LEGACY_STARTER_PRODUCT_IDS.includes(CREATOR_SOCIAL_PRODUCT_ID));
	assert.ok(LEGACY_STARTER_PRODUCT_IDS.includes(CREATOR_AI_PRODUCT_ID));
	assert.ok(!src.includes(LIFETIME_GRANT_PRODUCT_ID));
	assert.ok(!src.includes(GHL_ACCESS_PRODUCT_ID));
	assert.ok(!PLAN_PRODUCT_IDS.includes(LIFETIME_GRANT_PRODUCT_ID));
	assert.ok(!PLAN_PRODUCT_IDS.includes(GHL_ACCESS_PRODUCT_ID));
});

test("the Free card: the editor on your device, your own HighLevel, 500 MB with us and your own compute, no credits", async () => {
	const { FREE_PLAN_CARD } = await import("../components/upgrade-plan-grid");
	assert.deepEqual(FREE_PLAN_CARD.features, [
		"Edit, render, transcribe, and voice in your browser",
		"Post and store through your own HighLevel",
		"500 MB of storage with us",
		"Run AI on compute you connect: your own Hugging Face Space or GPU machine",
	]);
	for (const line of FREE_PLAN_CARD.features) assert.doesNotMatch(line, /credit|unmetered/i, line);
	// Every line has its key in all eight languages, and no language still says "30".
	const plan = read("components/plan-text.ts");
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const msgs = JSON.parse(read(`lib/i18n/messages/${lang}/plans.json`));
		for (const key of ["freeEdit", "freeOwnStorage", "freeStorage", "freeOwnCompute"]) assert.ok(msgs.features[key], `${lang} ${key}`);
		assert.equal(msgs.features.freeTrial, undefined, lang);
		assert.equal(msgs.featureUpgrade.guestBenefits, undefined, lang); // the list is toolbar.accountHub.benefits (editor/GuestBenefits.tsx)
		assert.doesNotMatch(JSON.stringify(msgs.featureUpgrade.signupCopy), /30/, lang);
	}
	assert.match(plan, /"Run AI on compute you connect: your own Hugging Face Space or GPU machine": "freeOwnCompute"/);
});

test("legacy plans are not sold and show as Action Editor", () => {
	const sold = new Set(UPGRADE_TIERS.map((t) => t.productId));
	for (const id of LEGACY_STARTER_PRODUCT_IDS) assert.ok(!sold.has(id), id);
	assert.ok(!LEGACY_STARTER_PRODUCT_IDS.includes(TEAM_PRODUCT_ID));
	assert.match(read("components/upgrade-plan-grid.tsx"), /LEGACY_STARTER_PRODUCT_IDS/);
});

test("entitlement sync can grant the hidden lifetime product", () => {
	const src = read("lib/plan/entitlements.ts");
	// Legacy products (lifetime grant included) are read in lib/plan/memberships.ts.
	const memberships = read("lib/plan/memberships.ts");
	assert.match(memberships, /legacy_product_ids/);
	assert.match(memberships, /isLifetimeGrantProduct\(productId\) \? "completed"/);
	assert.match(src, /LIFETIME_GRANT_TIER/);
	assert.match(src, /syntheticLifetimeGrantMembership/);
});

test("upgrade page lives outside the experience layout", () => {
	const page = read("src/routes/upgrade.tsx");
	assert.match(page, /UpgradePlanGrid/);
	// A root route, not one under /workspace, whose layout asks for the signed-in account.
	assert.match(page, /createFileRoute\("\/upgrade"\)/);
	assert.doesNotMatch(page, /from ["']@\/lib\/experience\/context["']/);
});

test("every plan on sale opens the checkout host in place, offering each payment method; a held plan reaches billing", () => {
	const grid = read("components/upgrade-plan-grid.tsx");
	assert.match(grid, /<a href="\/upgrade#billing"/);
	assert.match(grid, /openCheckoutForProduct\(tier\.productId\)/);
	assert.doesNotMatch(grid, /window\.open|openExternalUrl|whop\.com/);
	assert.match(read("components/feature-upgrade-dialog.tsx"), /openCheckoutForProduct\(offer\.productId\)/);
	const host = read("components/checkout-host.tsx");
	assert.match(host, /CHECKOUT_BUTTONS\[/);
	assert.match(host, /PAYMENT_METHODS_PATH\}\?productId=/);
	assert.match(host, /\/api\/entitlements\/refresh/);
	assert.match(read("src/routes/__root.tsx"), /<CheckoutHost \/>/);
});
