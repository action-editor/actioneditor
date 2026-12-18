/**
 * Payment rows (any method) and legacy products become plan memberships, and
 * deriveEntitlements reports the `payment` and `legacy` sources for them.
 */
import assert from "node:assert/strict";
import test from "node:test";

const load = async () => ({
	...(await import("../lib/plan/memberships")),
	...(await import("../lib/plan/entitlements")),
	...(await import("../lib/plan/grants")),
	...(await import("../lib/payments/status")),
});

const now = new Date("2026-10-31T12:00:00Z");
/** A one-time purchase that grants a plan: the legacy $1,000 Team Lifetime. */
const ONE_TIME_PRODUCT_ID = "prod_jEDYZSFVJBTEF";

test("membershipsFromPaymentRows keeps granting rows only", async () => {
	const { membershipsFromPaymentRows, STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } = await load();
	const subs = [
		{
			id: "I-ACTIVE",
			user_id: "u1",
			product_id: STARTER_PRODUCT_ID,
			provider: "paypal",
			auto_renews: true,
			provider_plan_id: "P-1",
			status: "ACTIVE",
			current_period_end: "2026-11-30T00:00:00Z",
			started_at: "2026-10-30T00:00:00Z",
			cancelled_at: null,
		},
		{
			id: "I-CANCELLED-PAID",
			user_id: "u1",
			product_id: TEAM_PRODUCT_ID,
			provider: "paypal",
			auto_renews: true,
			provider_plan_id: "P-3",
			status: "CANCELLED",
			current_period_end: "2026-11-15T00:00:00Z",
			started_at: "2026-10-15T00:00:00Z",
			cancelled_at: "2026-10-20T00:00:00Z",
		},
		{
			id: "I-EXPIRED",
			user_id: "u1",
			product_id: STARTER_PRODUCT_ID,
			provider: "paypal",
			auto_renews: true,
			provider_plan_id: "P-1",
			status: "EXPIRED",
			current_period_end: "2026-09-01T00:00:00Z",
			started_at: null,
			cancelled_at: null,
		},
		{
			id: "I-UNKNOWN-PRODUCT",
			user_id: "u1",
			product_id: "prod_nope",
			provider: "paypal",
			auto_renews: true,
			provider_plan_id: "P-9",
			status: "ACTIVE",
			current_period_end: null,
			started_at: null,
			cancelled_at: null,
		},
	];
	const orders = [
		{
			id: "O-PAID",
			user_id: "u1",
			product_id: ONE_TIME_PRODUCT_ID,
			status: "COMPLETED",
			amount: "97.00",
			currency: "USD",
			provider: "paypal",
			payment_ref: "C-1",
			paid_at: "2026-10-01T00:00:00Z",
			reversed_at: null,
			reversal: null,
		},
		{
			id: "O-REFUNDED",
			user_id: "u1",
			product_id: ONE_TIME_PRODUCT_ID,
			status: "COMPLETED",
			amount: "97.00",
			currency: "USD",
			provider: "paypal",
			payment_ref: "C-2",
			paid_at: "2026-09-01T00:00:00Z",
			reversed_at: "2026-09-05T00:00:00Z",
			reversal: "refund",
		},
	];
	const out = membershipsFromPaymentRows(subs, orders, now);
	assert.deepEqual(
		out.map((m) => [m.id, m.status]),
		[
			["payment_sub:I-ACTIVE", "active"],
			["payment_sub:I-CANCELLED-PAID", "active"],
			["payment_order:O-PAID", "completed"],
		],
	);
	assert.equal(out[0].productId, STARTER_PRODUCT_ID);
	assert.equal(out[0].planId, "P-1");
	assert.equal(out[0].renewalPeriodEnd, "2026-11-30T00:00:00Z");
	assert.equal(out[2].planId, null);
});

test("legacyMembershipsFromProductIds dedupes and marks lifetime products completed", async () => {
	const { legacyMembershipsFromProductIds, STARTER_PRODUCT_ID } = await load();
	const { LIFETIME_GRANT_PRODUCT_ID } = await import("../lib/plan/tiers");
	const out = legacyMembershipsFromProductIds([
		STARTER_PRODUCT_ID,
		STARTER_PRODUCT_ID,
		LIFETIME_GRANT_PRODUCT_ID,
		"prod_nope",
		"",
	]);
	assert.deepEqual(
		out.map((m) => [m.id, m.status]),
		[
			[`legacy:${STARTER_PRODUCT_ID}`, "active"],
			[`legacy:${LIFETIME_GRANT_PRODUCT_ID}`, "completed"],
		],
	);
});

test("deriveEntitlements reports payment and legacy sources", async () => {
	const { deriveEntitlements, membershipsFromPaymentRows, legacyMembershipsFromProductIds, STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } =
		await load();
	const paypal = membershipsFromPaymentRows(
		[
			{
				id: "I-1",
				user_id: "u1",
				product_id: STARTER_PRODUCT_ID,
				provider: "paypal",
			auto_renews: true,
			provider_plan_id: "P-1",
				status: "ACTIVE",
				current_period_end: "2026-11-30T00:00:00Z",
				started_at: null,
				cancelled_at: null,
			},
		],
		[],
		now,
	);
	const onlyPaypal = deriveEntitlements(paypal);
	assert.deepEqual(onlyPaypal.sources, ["payment"]);
	assert.equal(onlyPaypal.hasUpgraded, true);
	assert.equal(onlyPaypal.tier?.productId, STARTER_PRODUCT_ID);

	const legacy = legacyMembershipsFromProductIds([TEAM_PRODUCT_ID]);
	const both = deriveEntitlements([...paypal, ...legacy]);
	assert.deepEqual(both.sources, ["payment", "legacy"]);
	assert.equal(both.tier?.productId, TEAM_PRODUCT_ID);

	assert.deepEqual(deriveEntitlements([]).sources, []);
});
