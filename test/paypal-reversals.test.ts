import assert from "node:assert/strict";
import test from "node:test";
import {
	applyPayPalEvent,
	disputedTransactionId,
	paypalDisputeWon,
	paypalEventKind,
	rememberStartedSubscription,
	saleMonthIsOver,
} from "../integrations/paypal/events";
import { PAYPAL_WEBHOOK_EVENTS } from "../integrations/paypal/setup";
import { DISPUTE_WON_BONUS_DAYS, periodEndAfterPayment, restoredAccessEnd } from "../lib/payments/status";
import { STARTER_PRODUCT_ID } from "../lib/plan/grants";

/** A one-time product (the retired Monetize With Ads): its old orders can still be refunded or disputed. */
const ONE_TIME_PRODUCT_ID = "prod_EUDcsEq4LvfC4";

/**
 * Money taken back through PayPal (integrations/paypal/events.ts): refunds,
 * disputes and what winning one gives back. The same rules as Stripe's
 * (test/stripe-payments.test.ts); core owns them (lib/payments).
 */

const USER = "0b1c7a4e-5f2b-4a52-9a5c-2e1f6d7c8b90";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

test("the pure rules: a month that is over, who won, which payment", () => {
	const now = new Date("2026-12-01T12:00:00Z");
	assert.equal(saleMonthIsOver("2026-11-20T00:00:00Z", now), false);
	assert.equal(saleMonthIsOver("2026-11-01T12:00:00Z", now), true);
	assert.equal(saleMonthIsOver("2026-09-01T00:00:00Z", now), true);
	// Unknown: the refund counts.
	assert.equal(saleMonthIsOver(null, now), false);
	assert.equal(saleMonthIsOver("not a date", now), false);

	const outcome = (code: string) => paypalDisputeWon({ dispute_outcome: { outcome_code: code } });
	assert.equal(outcome("RESOLVED_SELLER_FAVOUR"), true);
	assert.equal(outcome("CANCELED_BY_BUYER"), true);
	assert.equal(outcome("RESOLVED_BUYER_FAVOUR"), false);
	// PayPal paid the buyer: they have their money back.
	assert.equal(outcome("RESOLVED_WITH_PAYOUT"), false);
	assert.equal(outcome("NONE"), false);
	assert.equal(paypalDisputeWon({}), false);
	assert.equal(paypalDisputeWon(null), false);

	assert.equal(disputedTransactionId({ disputed_transactions: [{ buyer_transaction_id: "B" }, { seller_transaction_id: "S1" }] }), "S1");
	assert.equal(disputedTransactionId({}), null);

	assert.equal(paypalEventKind("CUSTOMER.DISPUTE.CREATED"), "dispute");
	assert.equal(paypalEventKind("CUSTOMER.DISPUTE.RESOLVED"), "dispute");
	assert.ok(PAYPAL_WEBHOOK_EVENTS.includes("CUSTOMER.DISPUTE.CREATED"));
	assert.ok(PAYPAL_WEBHOOK_EVENTS.includes("CUSTOMER.DISPUTE.RESOLVED"));

	assert.equal(DISPUTE_WON_BONUS_DAYS, 14);
	assert.equal(
		restoredAccessEnd({ paidThrough: "2026-12-11T00:00:00Z", takenAt: "2026-12-01T00:00:00Z", now: new Date("2026-12-20T00:00:00Z") }),
		"2027-01-13T00:00:00.000Z",
	);
});

// ── Events, against stand-ins for Supabase and PayPal's API ───────────────────

type Row = Record<string, unknown>;

/** Tables in memory: enough of the query builder for lib/payments and the plan sync. */
function fakeDb(tables: Record<string, Row[]>) {
	const from = (table: string) => {
		const rows = () => {
			tables[table] ??= [];
			return tables[table];
		};
		const filters: [string, unknown][] = [];
		let pendingUpdate: Row | null = null;
		const matching = () => rows().filter((r) => filters.every(([c, v]) => r[c] === v));
		const chain: Record<string, unknown> = {
			select: () => chain,
			order: () => chain,
			limit: () => chain,
			is: () => chain,
			in: () => chain,
			neq: () => chain,
			not: () => chain,
			ilike: () => chain,
			single: async () => ({ data: null, error: null }),
			insert: async () => ({ error: null }),
			delete: () => chain,
			eq: (c: string, v: unknown) => {
				filters.push([c, v]);
				return chain;
			},
			update: (row: Row) => {
				pendingUpdate = row;
				return chain;
			},
			upsert: async (row: Row) => {
				if (!table.startsWith("payment_")) return { error: null };
				const i = rows().findIndex((r) => r.id === row.id);
				if (i >= 0) rows()[i] = { ...rows()[i], ...row };
				else rows().push({ ...row });
				return { error: null };
			},
			maybeSingle: async () => ({ data: table.startsWith("payment_") || table === "users" ? (matching()[0] ?? null) : null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: a thenable stands in for the query builder.
			then: (resolve: (v: unknown) => unknown) => {
				const hit = table.startsWith("payment_") ? matching() : [];
				if (pendingUpdate) for (const r of hit) Object.assign(r, pendingUpdate);
				return Promise.resolve({ data: hit, error: null }).then(resolve);
			},
		};
		return chain;
	};
	return { from, rpc: async () => ({ data: null, error: null }) } as never;
}

/** PayPal's API in memory: a GET answers the stored object by its id; cancelling a subscription marks it CANCELLED. */
async function withPayPal(objects: Record<string, Row>, run: (calls: string[]) => Promise<void>): Promise<void> {
	const names = ["PUBLIC_PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PUBLIC_PAYPAL_PLAN_STARTER"] as const;
	const saved = { fetch: globalThis.fetch, env: names.map((n) => process.env[n]) };
	process.env.PUBLIC_PAYPAL_CLIENT_ID = "client";
	process.env.PAYPAL_CLIENT_SECRET = "secret";
	process.env.PUBLIC_PAYPAL_PLAN_STARTER = "P-STARTER";
	const calls: string[] = [];
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		const { pathname } = new URL(String(url));
		if (pathname === "/v1/oauth2/token") return new Response('{"access_token":"t","expires_in":3600}', { status: 200 });
		const method = init?.method ?? "GET";
		calls.push(`${method} ${pathname}`);
		const parts = pathname.split("/");
		if (method === "POST" && parts.at(-1) === "cancel") {
			const sub = objects[parts.at(-2) ?? ""];
			if (!sub || sub.status === "CANCELLED") return new Response('{"name":"UNPROCESSABLE_ENTITY"}', { status: 422 });
			sub.status = "CANCELLED";
			return new Response(null, { status: 204 });
		}
		const object = objects[parts.at(-1) ?? ""];
		return object ? new Response(JSON.stringify(object), { status: 200 }) : new Response('{"name":"RESOURCE_NOT_FOUND"}', { status: 404 });
	}) as typeof fetch;
	try {
		await run(calls);
	} finally {
		globalThis.fetch = saved.fetch;
		names.forEach((n, i) => {
			const value = saved.env[i];
			if (value === undefined) delete process.env[n];
			else process.env[n] = value;
		});
	}
}

const SUB = "I-BW452GLLEP1G";
const PAID = { value: "20.00", currency_code: "USD" };
const paypalSubscription = (over: Row = {}): Row => ({
	id: SUB,
	status: "ACTIVE",
	plan_id: "P-STARTER",
	custom_id: USER,
	start_time: ago(40),
	billing_info: { next_billing_time: new Date(Date.now() + 20 * DAY).toISOString(), last_payment: { time: ago(10), amount: PAID } },
	...over,
});
/** Only a subscription the server started is reported (test/paypal-paid-checks.test.ts): its pending row, at the price asked. */
const started = (db: never) =>
	rememberStartedSubscription(db, { id: SUB, userId: USER, productId: STARTER_PRODUCT_ID, planId: "P-STARTER", amount: "20.00", currency: "USD" });
const event = (type: string, resource: Row) => ({ id: `WH-${type}`, event_type: type, resource });
const cancelCall = `POST /v1/billing/subscriptions/${SUB}/cancel`;

test("a refund: partial or for a month that is over changes nothing; a full one ends access and stops billing", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_subscriptions: [] };
	const db = fakeDb(tables);
	const objects: Record<string, Row> = {
		[SUB]: paypalSubscription(),
		S_PART: { id: "S_PART", state: "partially_refunded", billing_agreement_id: SUB, create_time: ago(10) },
		S_OLD: { id: "S_OLD", state: "refunded", billing_agreement_id: SUB, create_time: ago(70) },
		S_NOW: { id: "S_NOW", state: "refunded", billing_agreement_id: SUB, create_time: ago(10) },
	};
	await withPayPal(objects, async (calls) => {
		await started(db);
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", objects[SUB]));
		const row = () => tables.payment_subscriptions[0];
		assert.equal(row().status, "active");
		const paidThrough = row().current_period_end;

		await applyPayPalEvent(db, event("PAYMENT.SALE.REFUNDED", { id: "R1", sale_id: "S_PART" }));
		await applyPayPalEvent(db, event("PAYMENT.SALE.REFUNDED", { id: "R2", sale_id: "S_OLD" }));
		assert.equal(row().status, "active");
		assert.equal(row().current_period_end, paidThrough);
		assert.ok(!calls.includes(cancelCall));

		await applyPayPalEvent(db, event("PAYMENT.SALE.REFUNDED", { id: "R3", sale_id: "S_NOW" }));
		assert.ok(calls.includes(cancelCall));
		assert.equal(objects[SUB].status, "CANCELLED");
		assert.equal(row().status, "cancelled");
		assert.ok(Date.parse(String(row().current_period_end)) <= Date.now() + 1000);

		// PayPal then says the subscription is cancelled: the last payment's month does not come back.
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.CANCELLED", { ...objects[SUB], billing_info: { last_payment: { time: ago(10) } } }));
		assert.equal(row().status, "cancelled");
		assert.ok(Date.parse(String(row().current_period_end)) <= Date.now() + 1000);
		assert.equal(tables.payment_subscriptions.length, 1);
	});
});

test("a plain cancellation still keeps the month that was paid for", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_subscriptions: [] };
	const db = fakeDb(tables);
	await withPayPal({}, async () => {
		await started(db);
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", paypalSubscription()));
		await applyPayPalEvent(
			db,
			event("BILLING.SUBSCRIPTION.CANCELLED", paypalSubscription({ status: "CANCELLED", billing_info: { last_payment: { time: ago(10) } } })),
		);
		const row = tables.payment_subscriptions[0];
		assert.equal(row.status, "cancelled");
		assert.ok(Date.parse(String(row.current_period_end)) > Date.now() + 15 * DAY);
	});
});

test("a dispute ends access and billing; won, it comes back as a prepaid period with billing off", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_subscriptions: [] };
	const db = fakeDb(tables);
	const saleTime = ago(10);
	const opened = new Date().toISOString();
	const objects: Record<string, Row> = {
		[SUB]: paypalSubscription({ billing_info: { next_billing_time: new Date(Date.now() + 20 * DAY).toISOString(), last_payment: { time: saleTime, amount: PAID } } }),
		S1: { id: "S1", state: "completed", billing_agreement_id: SUB, create_time: saleTime, amount: { total: "20.00", currency: "USD" } },
		"PP-D-1": { dispute_id: "PP-D-1", create_time: opened, status: "OPEN", disputed_transactions: [{ seller_transaction_id: "S1" }] },
	};
	await withPayPal(objects, async (calls) => {
		await started(db);
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", objects[SUB]));
		const row = () => tables.payment_subscriptions[0];

		// An update in between changes nothing.
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.UPDATED", { dispute_id: "PP-D-1" }));
		assert.equal(row().status, "active");

		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.CREATED", { dispute_id: "PP-D-1" }));
		assert.ok(calls.includes(cancelCall));
		assert.equal(row().status, "cancelled");
		assert.ok(Date.parse(String(row().current_period_end)) <= Date.now() + 1000);
		// PayPal reversing the payment as well is the same end, and cancelling twice is fine.
		await applyPayPalEvent(db, event("PAYMENT.SALE.REVERSED", { id: "REV1", sale_id: "S1" }));
		assert.equal(row().status, "cancelled");

		// Decided for the buyer: nothing comes back.
		objects["PP-D-1"].dispute_outcome = { outcome_code: "RESOLVED_BUYER_FAVOUR" };
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.RESOLVED", { dispute_id: "PP-D-1" }));
		assert.equal(row().status, "cancelled");
		assert.equal(row().auto_renews, true);

		// Decided for us: the days lost since it opened, plus fourteen.
		objects["PP-D-1"].dispute_outcome = { outcome_code: "RESOLVED_SELLER_FAVOUR" };
		const before = Date.now();
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.RESOLVED", { dispute_id: "PP-D-1" }));
		assert.equal(row().status, "active");
		assert.equal(row().auto_renews, false);
		assert.equal(row().cancelled_at, null);
		const lost = (periodEndAfterPayment(saleTime, 0) as Date).getTime() - Date.parse(opened);
		const expected = before + lost + DISPUTE_WON_BONUS_DAYS * DAY;
		assert.ok(Math.abs(Date.parse(String(row().current_period_end)) - expected) < 5000);
		assert.ok(lost > 17 * DAY, "about three weeks of the month were left");
		const restoredEnd = row().current_period_end;

		// Delivered again, or PayPal speaking of the cancelled subscription: the period stands.
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.RESOLVED", { dispute_id: "PP-D-1" }));
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.CANCELLED", { ...objects[SUB] }));
		assert.equal(row().current_period_end, restoredEnd);
		assert.equal(row().status, "active");
		assert.equal(row().auto_renews, false);
		assert.equal(tables.payment_subscriptions.length, 1);
	});
});

test("a dispute PayPal will not let us read is taken from the event itself", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_subscriptions: [] };
	const db = fakeDb(tables);
	const objects: Record<string, Row> = {
		[SUB]: paypalSubscription(),
		S1: { id: "S1", state: "completed", billing_agreement_id: SUB, create_time: ago(10) },
	};
	await withPayPal(objects, async () => {
		await started(db);
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", objects[SUB]));
		await applyPayPalEvent(
			db,
			event("CUSTOMER.DISPUTE.CREATED", { dispute_id: "PP-D-9", disputed_transactions: [{ seller_transaction_id: "S1" }] }),
		);
		assert.equal(tables.payment_subscriptions[0].status, "cancelled");
		// A dispute over a payment that is not ours is left alone.
		await applyPayPalEvent(
			db,
			event("CUSTOMER.DISPUTE.CREATED", { dispute_id: "PP-D-8", disputed_transactions: [{ seller_transaction_id: "NOT-OURS" }] }),
		);
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.CREATED", { dispute_id: "PP-D-7" }));
	});
});

test("a one-time purchase: a partial refund changes nothing; a dispute takes it back and a win returns it", async () => {
	const order = (): Row => ({
		id: "ORD1",
		provider: "paypal",
		user_id: USER,
		product_id: ONE_TIME_PRODUCT_ID,
		status: "paid",
		payment_ref: "CAP1",
		paid_at: ago(5),
		reversed_at: null,
		reversal: null,
	});
	const refundOf = (captureId: string): Row => ({
		id: "REF1",
		links: [{ rel: "up", href: `https://api-m.paypal.com/v2/payments/captures/${captureId}` }],
	});
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_orders: [order()] };
	const db = fakeDb(tables);
	const objects: Record<string, Row> = {
		CAP1: { id: "CAP1", status: "PARTIALLY_REFUNDED" },
		"PP-D-2": { dispute_id: "PP-D-2", create_time: new Date().toISOString(), disputed_transactions: [{ seller_transaction_id: "CAP1" }] },
	};
	await withPayPal(objects, async () => {
		const row = () => tables.payment_orders[0];
		await applyPayPalEvent(db, event("PAYMENT.CAPTURE.REFUNDED", refundOf("CAP1")));
		assert.equal(row().reversed_at, null);

		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.CREATED", { dispute_id: "PP-D-2" }));
		assert.ok(row().reversed_at);
		assert.equal(row().reversal, "dispute");

		objects["PP-D-2"].dispute_outcome = { outcome_code: "RESOLVED_WITH_PAYOUT" };
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.RESOLVED", { dispute_id: "PP-D-2" }));
		assert.ok(row().reversed_at);

		// Withdrawn by the buyer: we kept the money, so it is theirs again.
		objects["PP-D-2"].dispute_outcome = { outcome_code: "CANCELED_BY_BUYER" };
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.RESOLVED", { dispute_id: "PP-D-2" }));
		assert.equal(row().reversed_at, null);
		assert.equal(row().reversal, null);
		assert.equal(row().status, "paid");

		// A full refund takes it back, and no dispute outcome undoes a refund.
		objects.CAP1.status = "REFUNDED";
		await applyPayPalEvent(db, event("PAYMENT.CAPTURE.REFUNDED", refundOf("CAP1")));
		assert.equal(row().reversal, "refund");
		await applyPayPalEvent(db, event("CUSTOMER.DISPUTE.RESOLVED", { dispute_id: "PP-D-2" }));
		assert.equal(row().reversal, "refund");
		assert.ok(row().reversed_at);
	});
	assert.equal(tables.payment_orders[0].product_id, ONE_TIME_PRODUCT_ID);
	assert.notEqual(STARTER_PRODUCT_ID, ONE_TIME_PRODUCT_ID);
});
