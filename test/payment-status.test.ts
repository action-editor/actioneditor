import assert from "node:assert/strict";
import test from "node:test";
import { paypalSubscriptionStatus } from "../integrations/paypal/events";
import {
	isPaymentMembershipId,
	normalizeOrderStatus,
	normalizeSubscriptionStatus,
	orderAccessStatus,
	periodEndAfterPayment,
	subscriptionAccessStatus,
} from "../lib/payments/status";

const now = new Date("2026-10-31T12:00:00Z");
const future = "2026-11-20T00:00:00Z";
const past = "2026-10-01T00:00:00Z";

const sub = (status: string | undefined, end: string | null, autoRenews = true) =>
	subscriptionAccessStatus({ status, current_period_end: end, auto_renews: autoRenews }, now);

test("subscription status matrix (core words, and PayPal's from before the move)", () => {
	assert.equal(sub("active", null), "active");
	assert.equal(sub("ACTIVE", past), "active");
	assert.equal(sub("past_due", future), "past_due");
	assert.equal(sub("SUSPENDED", past), "expired");
	assert.equal(sub("past_due", null), "expired");
	// Cancelled but paid through the period: keeps access until it ends.
	assert.equal(sub("cancelled", future), "active");
	assert.equal(sub("CANCELLED", past), "canceled");
	assert.equal(sub("expired", future), "expired");
	assert.equal(sub("pending", null), "pending");
	assert.equal(sub("APPROVAL_PENDING", null), "pending");
	assert.equal(sub(undefined, null), "unknown");
	assert.equal(sub("WEIRD", null), "unknown");
	assert.equal(sub("cancelled", "not a date"), "canceled");
});

test("a prepaid month grants only until it ends", () => {
	assert.equal(sub("active", future, false), "active");
	assert.equal(sub("active", past, false), "expired");
	assert.equal(sub("active", null, false), "expired");
	// A renewing subscription stays active until its method says otherwise.
	assert.equal(sub("active", past, true), "active");
});

test("PayPal's words map onto core's", () => {
	assert.equal(paypalSubscriptionStatus("ACTIVE"), "active");
	assert.equal(paypalSubscriptionStatus("SUSPENDED"), "past_due");
	assert.equal(paypalSubscriptionStatus("CANCELLED"), "cancelled");
	assert.equal(paypalSubscriptionStatus("EXPIRED"), "expired");
	assert.equal(paypalSubscriptionStatus("APPROVAL_PENDING"), "pending");
	assert.equal(paypalSubscriptionStatus("APPROVED"), "pending");
	for (const word of ["ACTIVE", "SUSPENDED", "CANCELLED", "EXPIRED", "APPROVED"]) {
		assert.equal(normalizeSubscriptionStatus(word), paypalSubscriptionStatus(word));
	}
});

test("order status", () => {
	assert.equal(orderAccessStatus({ status: "paid", reversed_at: null }), "completed");
	assert.equal(orderAccessStatus({ status: "COMPLETED" }), "completed");
	assert.equal(orderAccessStatus({ status: "paid", reversed_at: past }), "refunded");
	assert.equal(orderAccessStatus({ status: "pending" }), "pending");
	assert.equal(orderAccessStatus({ status: "voided" }), "pending");
	assert.equal(orderAccessStatus(null), "unknown");
	assert.equal(normalizeOrderStatus("VOIDED"), "voided");
	assert.equal(normalizeOrderStatus("CREATED"), "pending");
});

test("periodEndAfterPayment adds a month and the grace days", () => {
	const end = periodEndAfterPayment("2026-01-31T10:00:00Z");
	assert.ok(end);
	// Jan 31 + 1 month rolls to Mar 3 in UTC, then + 3 days.
	assert.equal(end?.toISOString(), "2026-03-06T10:00:00.000Z");
	assert.equal(periodEndAfterPayment("2026-10-01T00:00:00Z")?.toISOString(), "2026-11-04T00:00:00.000Z");
	assert.equal(periodEndAfterPayment("2026-10-01T00:00:00Z", 0)?.toISOString(), "2026-11-01T00:00:00.000Z");
	assert.equal(periodEndAfterPayment("garbage"), null);
});

test("isPaymentMembershipId", () => {
	assert.equal(isPaymentMembershipId("payment_sub:I-ABC"), true);
	assert.equal(isPaymentMembershipId("payment_order:1AB"), true);
	assert.equal(isPaymentMembershipId("mem_abc"), false);
	assert.equal(isPaymentMembershipId("legacy:prod_x"), false);
	assert.equal(isPaymentMembershipId(null), false);
});
