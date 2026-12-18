import assert from "node:assert/strict";
import { test } from "node:test";
import {
	captureIdFromRefund,
	isOpeningPayment,
	orderIdFromCapture,
	paypalEventKind,
	saleIdFromRefund,
	subscriptionIdFromEvent,
} from "../integrations/paypal/events";
import { PAYPAL_WEBHOOK_EVENTS } from "../integrations/paypal/setup";
import { periodEndAfterPayment } from "../lib/payments/status";

const SUBSCRIPTION_ACTIVATED = {
	id: "WH-ACTIVATED-1",
	event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
	resource_type: "subscription",
	create_time: "2026-10-31T12:00:05Z",
	resource: {
		id: "I-BW452GLLEP1G",
		status: "ACTIVE",
		plan_id: "P-STARTER",
		custom_id: "0b1c7a4e-5f2b-4a52-9a5c-2e1f6d7c8b90",
		start_time: "2026-10-31T12:00:00Z",
		billing_info: {
			next_billing_time: "2026-11-30T12:00:00Z",
			last_payment: { time: "2026-10-31T12:00:03Z", amount: { currency_code: "USD", value: "9.95" } },
		},
		subscriber: { email_address: "buyer@example.com" },
	},
};

const SALE_COMPLETED = {
	id: "WH-SALE-1",
	event_type: "PAYMENT.SALE.COMPLETED",
	resource_type: "sale",
	create_time: "2026-10-31T12:00:04Z",
	resource: {
		id: "8XB12345AB678901C",
		state: "completed",
		billing_agreement_id: "I-BW452GLLEP1G",
		amount: { total: "9.95", currency: "USD" },
		create_time: "2026-10-31T12:00:03Z",
	},
};

const CAPTURE_COMPLETED = {
	id: "WH-CAPTURE-1",
	event_type: "PAYMENT.CAPTURE.COMPLETED",
	resource_type: "capture",
	create_time: "2026-10-31T13:00:00Z",
	resource: {
		id: "3C679366HH908993F",
		status: "COMPLETED",
		custom_id: "0b1c7a4e-5f2b-4a52-9a5c-2e1f6d7c8b90",
		amount: { currency_code: "USD", value: "97.00" },
		supplementary_data: { related_ids: { order_id: "5O190127TN364715T" } },
	},
};

test("paypalEventKind sorts events by resource family", () => {
	assert.equal(paypalEventKind("BILLING.SUBSCRIPTION.ACTIVATED"), "subscription");
	assert.equal(paypalEventKind("BILLING.SUBSCRIPTION.PAYMENT.FAILED"), "subscription");
	assert.equal(paypalEventKind("PAYMENT.SALE.COMPLETED"), "sale");
	assert.equal(paypalEventKind("PAYMENT.SALE.REFUNDED"), "sale");
	assert.equal(paypalEventKind("PAYMENT.CAPTURE.COMPLETED"), "capture");
	assert.equal(paypalEventKind("PAYMENT.CAPTURE.DECLINED"), "capture");
	assert.equal(paypalEventKind("CHECKOUT.ORDER.APPROVED"), "other");
	assert.equal(paypalEventKind(""), "other");
	assert.equal(paypalEventKind(undefined), "other");
	for (const name of PAYPAL_WEBHOOK_EVENTS) {
		assert.notEqual(paypalEventKind(name), "other", `${name} is handled`);
	}
});

test("subscriptionIdFromEvent reads the subscription from its event or a sale's billing agreement", () => {
	assert.equal(subscriptionIdFromEvent(SUBSCRIPTION_ACTIVATED), "I-BW452GLLEP1G");
	assert.equal(subscriptionIdFromEvent(SALE_COMPLETED), "I-BW452GLLEP1G");
	assert.equal(subscriptionIdFromEvent(CAPTURE_COMPLETED), null);
	assert.equal(
		subscriptionIdFromEvent({ event_type: "PAYMENT.SALE.COMPLETED", resource: { id: "sale-only" } }),
		null,
	);
	assert.equal(subscriptionIdFromEvent({ event_type: "BILLING.SUBSCRIPTION.UPDATED" }), null);
});

test("orderIdFromCapture reads supplementary_data.related_ids.order_id", () => {
	assert.equal(orderIdFromCapture(CAPTURE_COMPLETED.resource), "5O190127TN364715T");
	assert.equal(orderIdFromCapture({ id: "x", supplementary_data: {} }), null);
	assert.equal(orderIdFromCapture({ id: "x" }), null);
	assert.equal(orderIdFromCapture(null), null);
});

test("a capture's order also comes from its up link; a refund names its capture, not an order", () => {
	const capture = {
		id: "CAP1",
		links: [
			{ href: "https://api-m.paypal.com/v2/payments/captures/CAP1", rel: "self" },
			{ href: "https://api-m.paypal.com/v2/checkout/orders/ORD1", rel: "up" },
		],
	};
	assert.equal(orderIdFromCapture(capture), "ORD1");
	const refund = {
		id: "REF1",
		links: [
			{ href: "https://api-m.paypal.com/v2/payments/refunds/REF1", rel: "self" },
			{ href: "https://api-m.paypal.com/v2/payments/captures/CAP1", rel: "up" },
		],
	};
	assert.equal(orderIdFromCapture(refund), null);
	assert.equal(captureIdFromRefund(refund), "CAP1");
	assert.equal(captureIdFromRefund(capture), null);
	assert.equal(captureIdFromRefund({ links: "nope" }), null);
});

test("a v1 refund names the sale it refunds", () => {
	assert.equal(saleIdFromRefund({ id: "R1", sale_id: "S1" }), "S1");
	assert.equal(saleIdFromRefund({ id: "S1", billing_agreement_id: "I-1" }), null);
	assert.equal(saleIdFromRefund(undefined), null);
});

test("isOpeningPayment: the first charge is within two days of the start, a renewal is not", () => {
	const start = SUBSCRIPTION_ACTIVATED.resource.start_time;
	assert.equal(isOpeningPayment(SALE_COMPLETED.resource.create_time, start), true);
	assert.equal(isOpeningPayment("2026-11-01T11:00:00Z", start), true);
	assert.equal(isOpeningPayment("2026-11-30T12:00:00Z", start), false);
	assert.equal(isOpeningPayment(new Date("2026-10-31T00:00:00Z"), new Date(start)), true);
	// Unknown times never count as the opening payment.
	assert.equal(isOpeningPayment(null, start), false);
	assert.equal(isOpeningPayment(SALE_COMPLETED.resource.create_time, undefined), false);
	assert.equal(isOpeningPayment("not a date", start), false);
});

test("a sale without a next billing time extends access a month and three days", () => {
	const end = periodEndAfterPayment("2026-10-15T12:00:03Z");
	assert.ok(end);
	assert.equal(end.toISOString(), "2026-11-18T12:00:03.000Z");
	// The fixture's Oct 31 sale lands past Nov 30 either way.
	const fromFixture = periodEndAfterPayment(SALE_COMPLETED.resource.create_time);
	assert.ok(fromFixture && fromFixture.getTime() > Date.parse("2026-11-30T12:00:00Z"));
});
