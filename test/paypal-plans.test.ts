import assert from "node:assert/strict";
import { test } from "node:test";
import {
	PAYPAL_PLAN_KEYS,
	paypalButtonKind,
	paypalCheckoutKind,
	paypalEnv,
	paypalManageUrl,
	paypalPlanIdForProduct,
	productIdForPayPalPlan,
} from "../integrations/paypal/plans";
import { CATALOG as PAYPAL_CATALOG } from "../lib/payments/catalog";
import {
	CREATOR_AI_PRODUCT_ID,
	CREATOR_SOCIAL_PRODUCT_ID,
	STARTER_PRODUCT_ID,
	TEAM_PRODUCT_ID,
} from "../lib/plan/grants";
import { getPlanTier } from "../lib/plan/tiers";

test("plan ids round-trip through the PUBLIC_PAYPAL_PLAN_* env", () => {
	process.env.PUBLIC_PAYPAL_PLAN_STARTER = "P-STARTER";
	process.env.PUBLIC_PAYPAL_PLAN_TEAM = "P-TEAM";
	assert.equal(paypalPlanIdForProduct(STARTER_PRODUCT_ID), "P-STARTER");
	// The retired AI Image and Video Generation has no plan any more.
	assert.equal(paypalPlanIdForProduct(CREATOR_AI_PRODUCT_ID), null);
	assert.equal(paypalPlanIdForProduct(TEAM_PRODUCT_ID), "P-TEAM");
	assert.equal(productIdForPayPalPlan("P-STARTER"), STARTER_PRODUCT_ID);
	assert.equal(productIdForPayPalPlan("P-TEAM"), TEAM_PRODUCT_ID);
	assert.equal(productIdForPayPalPlan("P-UNKNOWN"), null);
	assert.equal(productIdForPayPalPlan(null), null);
	// One-time products and products not sold through PayPal have no plan.
	assert.equal(paypalPlanIdForProduct(CREATOR_SOCIAL_PRODUCT_ID), null);
});

test("an unset plan env reads as null, never an empty string", () => {
	process.env.PUBLIC_PAYPAL_PLAN_TEAM = "";
	assert.equal(paypalPlanIdForProduct(TEAM_PRODUCT_ID), null);
	assert.equal(productIdForPayPalPlan(""), null);
	process.env.PUBLIC_PAYPAL_PLAN_TEAM = "P-TEAM";
});

test("checkout kind: nothing for products not on sale, the retired monthly plans included", () => {
	// Action Editor and Team are no longer sold (2026-12-11): no checkout, though their PayPal plan
	// ids still map back (below), so an old subscription's renewals and webhooks still resolve.
	assert.equal(paypalCheckoutKind(STARTER_PRODUCT_ID), null);
	assert.equal(PAYPAL_CATALOG[STARTER_PRODUCT_ID], undefined);
	assert.equal(paypalCheckoutKind(TEAM_PRODUCT_ID), null);
	assert.equal(paypalCheckoutKind(CREATOR_AI_PRODUCT_ID), null);
	assert.equal(PAYPAL_CATALOG[CREATOR_AI_PRODUCT_ID], undefined);
	assert.equal(paypalCheckoutKind("prod_EUDcsEq4LvfC4"), null);
	assert.equal(paypalCheckoutKind(CREATOR_SOCIAL_PRODUCT_ID), null);
	assert.equal(paypalCheckoutKind("prod_fSBL3XgI2Ha3w"), null);
	assert.equal(paypalCheckoutKind(null), null);
	// The checkout button: a site owner's product sold once is an order, a monthly one a subscription; the retired plans stay unsold.
	assert.equal(paypalButtonKind("access_dddddddd-dddd-4ddd-8ddd-dddddddddddd", "one_time"), "order");
	assert.equal(paypalButtonKind("access_dddddddd-dddd-4ddd-8ddd-dddddddddddd", "subscription"), "subscription");
	assert.equal(paypalButtonKind(TEAM_PRODUCT_ID, "subscription"), null);
	assert.equal(paypalButtonKind("access_dddddddd-dddd-4ddd-8ddd-dddddddddddd", "prepaid"), null);
	assert.deepEqual(Object.keys(PAYPAL_PLAN_KEYS).sort(), [STARTER_PRODUCT_ID, TEAM_PRODUCT_ID].sort());
});

test("the catalog prices every product as its plan card does", () => {
	for (const [productId, entry] of Object.entries(PAYPAL_CATALOG)) {
		const tier = getPlanTier(productId);
		assert.ok(tier, `${productId} has a tier`);
		assert.equal(entry.name, tier.name);
		const price = tier.priceLabel.replace(/[^0-9.]/g, "");
		assert.equal(Number(entry.amount), Number(price), `${entry.name} amount matches ${tier.priceLabel}`);
		assert.equal(entry.kind, tier.billingKind === "monthly" ? "subscription" : "one_time");
		assert.equal(entry.kind === "subscription" ? "subscription" : "order", paypalCheckoutKind(productId));
	}
});

test("env and manage URL follow PUBLIC_PAYPAL_ENV", () => {
	delete process.env.PUBLIC_PAYPAL_ENV;
	assert.equal(paypalEnv(), "sandbox");
	assert.equal(paypalManageUrl(), "https://www.sandbox.paypal.com/myaccount/autopay/");
	process.env.PUBLIC_PAYPAL_ENV = "live";
	assert.equal(paypalEnv(), "live");
	assert.equal(paypalManageUrl(), "https://www.paypal.com/myaccount/autopay/");
	delete process.env.PUBLIC_PAYPAL_ENV;
});

test("openCheckoutForProduct dispatches the product id for the checkout host", async () => {
	const { openCheckoutForProduct, OPEN_CHECKOUT_EVENT } = await import("../lib/plan/open-checkout");
	const events: Array<{ productId?: string }> = [];
	const fakeWindow = {
		dispatchEvent(event: { detail?: { productId?: string } }) {
			events.push(event.detail ?? {});
			return true;
		},
	};
	const g = globalThis as { window?: unknown; CustomEvent?: unknown };
	const hadWindow = "window" in g;
	const prevWindow = g.window;
	const prevCustomEvent = g.CustomEvent;
	g.window = fakeWindow;
	g.CustomEvent = class<T> {
		type: string;
		detail: T | undefined;
		constructor(type: string, init?: { detail?: T }) {
			this.type = type;
			this.detail = init?.detail;
		}
	};
	try {
		openCheckoutForProduct(TEAM_PRODUCT_ID);
		openCheckoutForProduct("");
		assert.deepEqual(events, [{ productId: TEAM_PRODUCT_ID }]);
		assert.equal(OPEN_CHECKOUT_EVENT, "ec:open-checkout");
	} finally {
		if (hadWindow) g.window = prevWindow;
		else delete g.window;
		g.CustomEvent = prevCustomEvent;
	}
});
