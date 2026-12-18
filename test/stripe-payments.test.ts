import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { stripePaymentMethod } from "../integrations/stripe";
import {
	checkoutSessionParams,
	minorUnits,
	STRIPE_API_VERSION,
	stripeForm,
	stripeId,
	verifyStripeSignature,
} from "../integrations/stripe/api";
import {
	applyStripeEvent,
	DISPUTE_WON_BONUS_DAYS,
	invoicePeriodEnd,
	reportStripeSession,
	restoredAccessEnd,
	STRIPE,
	stripeAccessEnd,
	stripeEventKind,
	stripePeriodEnd,
	stripeSubscriptionStatus,
} from "../integrations/stripe/events";
import type { CatalogEntry } from "../lib/payments/catalog";
import { methodsForEntry } from "../lib/payments/methods";
import { STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } from "../lib/plan/grants";

/** A one-time product (the retired Monetize With Ads): its old orders can still be refunded or disputed. */
const ONE_TIME_PRODUCT_ID = "prod_EUDcsEq4LvfC4";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const USER = "11111111-2222-4333-8444-555555555555";
const STRIPE_ENV = { PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_test_x", STRIPE_SECRET_KEY: "sk_test_x" };

/**
 * Nothing is on sale since 2026-12-11 (lib/payments/catalog.ts CATALOG is empty): entries shaped
 * like the retired monthly plans show how Stripe would sell one.
 */
const STARTER_ENTRY: CatalogEntry = { productId: STARTER_PRODUCT_ID, key: "STARTER", name: "Action Editor", amount: "20.00", currency: "USD", kind: "subscription" };
const TEAM_ENTRY: CatalogEntry = { productId: TEAM_PRODUCT_ID, key: "TEAM", name: "Team", amount: "97.00", currency: "USD", kind: "subscription" };

test("Stripe sells every catalog entry once its two keys are set", () => {
	assert.equal(stripePaymentMethod.id, STRIPE);
	assert.equal(stripePaymentMethod.configured({}), false);
	assert.equal(stripePaymentMethod.configured({ STRIPE_SECRET_KEY: "sk" }), false);
	assert.equal(stripePaymentMethod.configured(STRIPE_ENV), true);
	assert.equal(stripePaymentMethod.sells(STARTER_ENTRY), "subscription");
	assert.equal(stripePaymentMethod.sells(TEAM_ENTRY), "subscription");
	assert.equal(stripePaymentMethod.sells({ ...STARTER_ENTRY, productId: ONE_TIME_PRODUCT_ID, kind: "one_time" }), "one_time");
	assert.deepEqual(
		methodsForEntry(TEAM_ENTRY, STRIPE_ENV).map(({ method, mode }) => [method.id, mode]),
		[["stripe", "subscription"]],
	);
	assert.deepEqual(methodsForEntry(TEAM_ENTRY, { ...STRIPE_ENV, PAYMENT_METHODS: "paypal" }), []);
	assert.equal(typeof stripePaymentMethod.cancelSubscription, "function");
});

test("form encoding nests keys in brackets and leaves out what is unset", () => {
	assert.equal(
		stripeForm({ a: "x y", n: 2, on: true, skip: undefined, none: null, m: { k: "v&" }, l: [{ q: 1 }, { q: 2 }] }),
		"a=x%20y&n=2&on=true&m%5Bk%5D=v%26&l%5B0%5D%5Bq%5D=1&l%5B1%5D%5Bq%5D=2",
	);
	assert.equal(minorUnits("20.00"), 2000);
	assert.equal(minorUnits("9.95"), 995);
	assert.equal(minorUnits("97.00"), 9700);
	assert.equal(stripeId("sub_1"), "sub_1");
	assert.equal(stripeId({ id: "sub_2" }), "sub_2");
	assert.equal(stripeId(null), null);
	assert.equal(stripeId(""), null);
});

test("a checkout session carries the catalog's price and whose it is", () => {
	const plan = checkoutSessionParams({
		userId: USER,
		productId: STARTER_PRODUCT_ID,
		name: "Action Editor",
		amount: "20.00",
		currency: "USD",
		recurring: true,
		email: "a@example.com",
	});
	const form = new URLSearchParams(stripeForm(plan));
	assert.equal(form.get("mode"), "subscription");
	assert.equal(form.get("ui_mode"), "embedded");
	assert.equal(form.get("redirect_on_completion"), "never");
	assert.equal(form.get("client_reference_id"), USER);
	assert.equal(form.get("customer_email"), "a@example.com");
	assert.equal(form.get("line_items[0][price_data][unit_amount]"), "2000");
	assert.equal(form.get("line_items[0][price_data][currency]"), "usd");
	assert.equal(form.get("line_items[0][price_data][recurring][interval]"), "month");
	assert.equal(form.get("subscription_data[metadata][user_id]"), USER);
	assert.equal(form.get("subscription_data[metadata][product_id]"), STARTER_PRODUCT_ID);
	assert.equal(form.has("payment_intent_data[metadata][user_id]"), false);

	const once = new URLSearchParams(
		stripeForm(
			checkoutSessionParams({
				userId: USER,
				productId: ONE_TIME_PRODUCT_ID,
				name: "One-time purchase",
				amount: "97.00",
				currency: "USD",
				recurring: false,
			}),
		),
	);
	assert.equal(once.get("mode"), "payment");
	assert.equal(once.get("line_items[0][price_data][unit_amount]"), "9700");
	assert.equal(once.has("line_items[0][price_data][recurring][interval]"), false);
	assert.equal(once.has("customer_email"), false);
	assert.equal(once.get("payment_intent_data[metadata][product_id]"), ONE_TIME_PRODUCT_ID);
	assert.equal(once.has("subscription_data[metadata][user_id]"), false);
});

test("a webhook signature vouches for one body, for five minutes", () => {
	const secret = "whsec_test";
	const rawBody = '{"id":"evt_1","type":"invoice.paid"}';
	const now = Date.parse("2026-12-01T12:00:00Z");
	const t = Math.floor(now / 1000);
	const sign = (body: string, at: number, key = secret) => createHmac("sha256", key).update(`${at}.${body}`).digest("hex");
	const good = `t=${t},v1=${sign(rawBody, t)}`;
	assert.equal(verifyStripeSignature({ rawBody, header: good, secret, now }), true);
	// A rolled secret: Stripe sends one v1 per active secret; any match will do.
	assert.equal(verifyStripeSignature({ rawBody, header: `t=${t},v1=${"0".repeat(64)},v1=${sign(rawBody, t)}`, secret, now }), true);
	assert.equal(verifyStripeSignature({ rawBody: `${rawBody} `, header: good, secret, now }), false);
	assert.equal(verifyStripeSignature({ rawBody, header: `t=${t},v1=${sign(rawBody, t, "other")}`, secret, now }), false);
	assert.equal(verifyStripeSignature({ rawBody, header: good, secret, now: now + 6 * 60_000 }), false);
	// The timestamp is signed too: moving it breaks the signature.
	assert.equal(verifyStripeSignature({ rawBody, header: `t=${t + 60},v1=${sign(rawBody, t)}`, secret, now }), false);
	assert.equal(verifyStripeSignature({ rawBody, header: `t=${t},v0=${sign(rawBody, t)}`, secret, now }), false);
	assert.equal(verifyStripeSignature({ rawBody, header: `t=${t},v1=zz`, secret, now }), false);
	assert.equal(verifyStripeSignature({ rawBody, header: null, secret, now }), false);
	assert.equal(verifyStripeSignature({ rawBody, header: good, secret: "", now }), false);
});

test("Stripe's words map onto core's", () => {
	const status = (s: string, ending = false) => stripeSubscriptionStatus({ status: s, cancel_at_period_end: ending });
	assert.equal(status("active"), "active");
	assert.equal(status("trialing"), "active");
	// Set to end with the paid period: cancelled, with access until then.
	assert.equal(status("active", true), "cancelled");
	assert.equal(status("past_due"), "past_due");
	assert.equal(status("unpaid"), "past_due");
	assert.equal(status("canceled"), "cancelled");
	assert.equal(status("incomplete"), "pending");
	assert.equal(status("incomplete_expired"), "expired");
	assert.equal(status("paused"), "expired");
	assert.equal(status("something new"), "pending");

	assert.equal(stripePeriodEnd({ id: "s", current_period_end: 1796126400 }), "2026-12-01T12:00:00.000Z");
	// A later API version keeps the period on the item.
	assert.equal(stripePeriodEnd({ id: "s", items: { data: [{ current_period_end: 1796126400 }] } }), "2026-12-01T12:00:00.000Z");
	assert.equal(stripePeriodEnd({ id: "s" }), null);

	assert.equal(stripeEventKind("checkout.session.completed"), "session");
	assert.equal(stripeEventKind("customer.subscription.deleted"), "subscription");
	assert.equal(stripeEventKind("invoice.paid"), "invoice");
	assert.equal(stripeEventKind("invoice.payment_failed"), "invoice");
	assert.equal(stripeEventKind("charge.refunded"), "refund");
	assert.equal(stripeEventKind("charge.dispute.created"), "dispute");
	assert.equal(stripeEventKind("charge.dispute.closed"), "dispute_closed");
	assert.equal(stripeEventKind("invoice.created"), "other");
	assert.equal(stripeEventKind(undefined), "other");
});

// ── Events, against stand-ins for Supabase and Stripe's API ───────────────────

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

/** Stripe's API in memory: GET /v1/<collection>/<id> answers the stored object. */
async function withStripe(objects: Record<string, Row>, run: (calls: string[]) => Promise<void>): Promise<void> {
	const saved = { fetch: globalThis.fetch, key: process.env.STRIPE_SECRET_KEY };
	process.env.STRIPE_SECRET_KEY = "sk_test_x";
	const calls: string[] = [];
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		const { pathname, searchParams } = new URL(String(url));
		calls.push(`${init?.method ?? "GET"} ${pathname}`);
		assert.equal((init?.headers as Record<string, string>)["Stripe-Version"], STRIPE_API_VERSION);
		assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer sk_test_x");
		if (pathname === "/v1/checkout/sessions" && searchParams.get("payment_intent")) {
			const found = Object.values(objects).filter((o) => o.payment_intent === searchParams.get("payment_intent"));
			return new Response(JSON.stringify({ data: found }), { status: 200 });
		}
		const object = objects[pathname.split("/").pop() ?? ""];
		// Cancelling at once: Stripe ends the subscription and keeps the period it was paid through.
		if (object && init?.method === "DELETE") {
			if (object.status === "canceled") return new Response('{"error":{"message":"No such subscription"}}', { status: 404 });
			Object.assign(object, { status: "canceled", ended_at: Math.floor(Date.now() / 1000), canceled_at: Math.floor(Date.now() / 1000) });
		}
		return object
			? new Response(JSON.stringify(object), { status: 200 })
			: new Response('{"error":{"message":"No such object"}}', { status: 404 });
	}) as typeof fetch;
	try {
		await run(calls);
	} finally {
		globalThis.fetch = saved.fetch;
		if (saved.key === undefined) delete process.env.STRIPE_SECRET_KEY;
		else process.env.STRIPE_SECRET_KEY = saved.key;
	}
}

const PERIOD_END = 1798804800; // 2027-01-01T12:00:00Z
const subscription = (over: Row = {}): Row => ({
	id: "sub_1",
	status: "active",
	cancel_at_period_end: false,
	current_period_end: PERIOD_END,
	start_date: 1796126400,
	metadata: { user_id: USER, product_id: STARTER_PRODUCT_ID },
	...over,
});
const event = (type: string, object: Row) => ({ id: `evt_${type}`, type, data: { object } });

test("a subscription checkout is stored, renewed, set to end, and refunded", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_subscriptions: [] };
	const db = fakeDb(tables);
	const objects: Record<string, Row> = {
		cs_1: { id: "cs_1", mode: "subscription", status: "complete", payment_status: "paid", subscription: "sub_1", client_reference_id: USER },
		sub_1: subscription(),
		in_1: { id: "in_1", subscription: "sub_1", billing_reason: "subscription_create", amount_paid: 2000 },
		ch_1: { id: "ch_1", refunded: true, invoice: "in_1", payment_intent: "pi_1" },
	};
	await withStripe(objects, async (calls) => {
		// The payload is not trusted for its shape: the object is read again by id.
		await applyStripeEvent(db, event("checkout.session.completed", { id: "cs_1", status: "open" }));
		assert.deepEqual(calls, ["GET /v1/checkout/sessions/cs_1", "GET /v1/subscriptions/sub_1"]);
		const row = () => tables.payment_subscriptions[0];
		assert.equal(tables.payment_subscriptions.length, 1);
		assert.equal(row().id, "sub_1");
		assert.equal(row().provider, "stripe");
		assert.equal(row().user_id, USER);
		assert.equal(row().product_id, STARTER_PRODUCT_ID);
		assert.equal(row().status, "active");
		assert.equal(row().auto_renews, true);
		assert.equal(row().current_period_end, "2027-01-01T12:00:00.000Z");

		await applyStripeEvent(db, event("invoice.paid", { id: "in_1" }));
		assert.equal(row().status, "active");

		// A renewal moves the period on.
		objects.sub_1 = subscription({ current_period_end: PERIOD_END + 31 * 86400 });
		objects.in_2 = { id: "in_2", subscription: "sub_1", billing_reason: "subscription_cycle", amount_paid: 2000 };
		await applyStripeEvent(db, event("invoice.paid", { id: "in_2" }));
		assert.equal(row().current_period_end, "2027-02-01T12:00:00.000Z");

		// A card that fails: past due.
		objects.sub_1 = subscription({ status: "past_due" });
		await applyStripeEvent(db, event("invoice.payment_failed", { id: "in_2" }));
		assert.equal(row().status, "past_due");

		// Cancelled from the app or the portal: ends with the paid period.
		objects.sub_1 = subscription({ cancel_at_period_end: true, canceled_at: 1796200000 });
		await applyStripeEvent(db, event("customer.subscription.updated", { id: "sub_1" }));
		assert.equal(row().status, "cancelled");
		assert.equal(row().current_period_end, "2027-01-01T12:00:00.000Z");
		assert.ok(row().cancelled_at);

		// A refund of a month that is already over takes nothing back.
		objects.in_old = {
			id: "in_old",
			subscription: "sub_1",
			billing_reason: "subscription_cycle",
			lines: { data: [{ period: { start: 1790000000, end: 1792600000 } }] },
		};
		objects.ch_old = { id: "ch_old", refunded: true, invoice: "in_old" };
		calls.length = 0;
		await applyStripeEvent(db, event("charge.refunded", { id: "ch_old" }));
		assert.equal(row().current_period_end, "2027-01-01T12:00:00.000Z");
		assert.ok(!calls.some((c) => c.startsWith("DELETE")));

		// A full refund of the running month ends access now and cancels the subscription in Stripe.
		const before = Date.now();
		await applyStripeEvent(db, event("charge.refunded", { id: "ch_1" }));
		assert.ok(calls.includes("DELETE /v1/subscriptions/sub_1"));
		assert.equal(objects.sub_1.status, "canceled");
		assert.equal(row().status, "cancelled");
		assert.ok(Date.parse(String(row().current_period_end)) >= before - 1000);
		assert.ok(Date.parse(String(row().current_period_end)) <= Date.now() + 1000);
		assert.equal(tables.payment_subscriptions.length, 1);

		// Stripe then says the subscription was deleted: that does not bring the paid period back.
		await applyStripeEvent(db, event("customer.subscription.deleted", { id: "sub_1" }));
		assert.equal(row().status, "cancelled");
		assert.ok(Date.parse(String(row().current_period_end)) <= Date.now() + 1000);
	});
});

test("a subscription Stripe has ended grants nothing past the moment it ended", () => {
	const end = 1798804800;
	assert.equal(stripeAccessEnd({ id: "s", status: "active", current_period_end: end }), "2027-01-01T12:00:00.000Z");
	// Cancelled at once, mid-period.
	assert.equal(
		stripeAccessEnd({ id: "s", status: "canceled", current_period_end: end, ended_at: 1796126400 }),
		"2026-12-01T12:00:00.000Z",
	);
	// Ended with its period (cancel at period end): the period end stands.
	assert.equal(stripeAccessEnd({ id: "s", status: "canceled", current_period_end: end, ended_at: end + 5 }), "2027-01-01T12:00:00.000Z");
	assert.equal(stripeAccessEnd({ id: "s", status: "canceled", current_period_end: end }), "2027-01-01T12:00:00.000Z");
});

test("a won dispute gives back the days lost, plus two weeks", () => {
	const now = new Date("2026-12-20T00:00:00Z");
	assert.equal(DISPUTE_WON_BONUS_DAYS, 14);
	// Ten paid days were lost when the dispute opened: ten days and the bonus from now.
	assert.equal(
		restoredAccessEnd({ paidThrough: "2026-12-11T00:00:00Z", takenAt: "2026-12-01T00:00:00Z", now }),
		"2027-01-13T00:00:00.000Z",
	);
	// The period had already run out, or is not known: the bonus alone.
	assert.equal(restoredAccessEnd({ paidThrough: "2026-11-01T00:00:00Z", takenAt: "2026-12-01T00:00:00Z", now }), "2027-01-03T00:00:00.000Z");
	assert.equal(restoredAccessEnd({ paidThrough: null, takenAt: null, now }), "2027-01-03T00:00:00.000Z");
	assert.equal(invoicePeriodEnd({ lines: { data: [{ period: { end: 1796126400 } }, { period: { end: 1798804800 } }] } }), "2027-01-01T12:00:00.000Z");
	assert.equal(invoicePeriodEnd({}), null);
});

test("a dispute ends access and billing; winning it brings back a prepaid period with billing off", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_subscriptions: [] };
	const db = fakeDb(tables);
	const nowSeconds = Math.floor(Date.now() / 1000);
	const paidThrough = nowSeconds + 20 * 86400;
	const objects: Record<string, Row> = {
		sub_1: subscription({ current_period_end: paidThrough }),
		in_1: { id: "in_1", subscription: "sub_1", billing_reason: "subscription_cycle", amount_paid: 2000 },
		ch_1: { id: "ch_1", refunded: false, invoice: "in_1", payment_intent: "pi_1" },
		dp_1: { id: "dp_1", status: "needs_response", charge: "ch_1", created: nowSeconds },
	};
	await withStripe(objects, async (calls) => {
		await applyStripeEvent(db, event("customer.subscription.created", { id: "sub_1" }));
		const row = () => tables.payment_subscriptions[0];
		assert.equal(row().status, "active");

		// Opened: access ends now and Stripe bills no more.
		await applyStripeEvent(db, event("charge.dispute.created", { id: "dp_1", charge: "ch_1" }));
		assert.ok(calls.includes("DELETE /v1/subscriptions/sub_1"));
		assert.equal(row().status, "cancelled");
		assert.ok(Date.parse(String(row().current_period_end)) <= Date.now() + 1000);
		await applyStripeEvent(db, event("customer.subscription.deleted", { id: "sub_1" }));
		assert.equal(row().status, "cancelled");

		// Lost: nothing comes back.
		objects.dp_1.status = "lost";
		await applyStripeEvent(db, event("charge.dispute.closed", { id: "dp_1" }));
		assert.equal(row().status, "cancelled");
		assert.equal(row().auto_renews, true);

		// Won: the twenty days lost, plus fourteen, as a period that simply ends.
		objects.dp_1.status = "won";
		await applyStripeEvent(db, event("charge.dispute.closed", { id: "dp_1" }));
		assert.equal(row().status, "active");
		assert.equal(row().auto_renews, false);
		assert.equal(row().cancelled_at, null);
		const days = (Date.parse(String(row().current_period_end)) - Date.now()) / 86_400_000;
		assert.ok(days > 33.9 && days < 34.1, `restored ${days} days`);
		const restoredEnd = row().current_period_end;

		// Delivered again, or Stripe speaking of the cancelled subscription: the period stands.
		await applyStripeEvent(db, event("charge.dispute.closed", { id: "dp_1" }));
		await applyStripeEvent(db, event("customer.subscription.deleted", { id: "sub_1" }));
		await applyStripeEvent(db, event("invoice.payment_failed", { id: "in_1" }));
		assert.equal(row().current_period_end, restoredEnd);
		assert.equal(row().status, "active");
		assert.equal(row().auto_renews, false);
		assert.equal(tables.payment_subscriptions.length, 1);
	});
});

test("a subscription with nobody to give it to writes nothing", async () => {
	const tables: Record<string, Row[]> = { users: [], payment_subscriptions: [] };
	await withStripe({ sub_1: subscription(), sub_2: subscription({ id: "sub_2", metadata: {} }) }, async () => {
		const db = fakeDb(tables);
		await applyStripeEvent(db, event("customer.subscription.created", { id: "sub_1" }));
		await applyStripeEvent(db, event("customer.subscription.created", { id: "sub_2" }));
		assert.equal(tables.payment_subscriptions.length, 0);
		// An event type we do not use, or one with no object, is skipped without a call.
		await applyStripeEvent(db, event("invoice.created", { id: "in_9" }));
		await applyStripeEvent(db, event("invoice.paid", {}));
	});
});

test("a one-time purchase is an order: paid, then reversed by a full refund or a dispute", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER }], payment_orders: [] };
	const db = fakeDb(tables);
	const session: Row = {
		id: "cs_2",
		mode: "payment",
		status: "complete",
		payment_status: "paid",
		payment_intent: "pi_2",
		amount_total: 9700,
		currency: "usd",
		created: 1796126400,
		client_reference_id: USER,
		metadata: { user_id: USER, product_id: ONE_TIME_PRODUCT_ID },
	};
	const objects: Record<string, Row> = { cs_2: session, ch_2: { id: "ch_2", refunded: false, payment_intent: "pi_2" } };
	await withStripe(objects, async () => {
		// Not finished, or not settled: nothing is stored.
		assert.equal(await reportStripeSession(db, { ...session, status: "open" } as never), "not_complete");
		assert.equal(await reportStripeSession(db, { ...session, payment_status: "unpaid" } as never), "not_complete");
		assert.equal(tables.payment_orders.length, 0);
		// A monthly plan is never stored as a one-time order.
		assert.equal(
			await reportStripeSession(db, { ...session, metadata: { user_id: USER, product_id: STARTER_PRODUCT_ID } } as never),
			"unknown",
		);

		await applyStripeEvent(db, event("checkout.session.completed", { id: "cs_2" }));
		const order = () => tables.payment_orders[0];
		assert.equal(tables.payment_orders.length, 1);
		assert.equal(order().id, "cs_2");
		assert.equal(order().provider, "stripe");
		assert.equal(order().user_id, USER);
		assert.equal(order().product_id, ONE_TIME_PRODUCT_ID);
		assert.equal(order().status, "paid");
		assert.equal(order().amount, 97);
		assert.equal(order().currency, "USD");
		assert.equal(order().payment_ref, "pi_2");
		assert.equal(order().paid_at, "2026-12-01T12:00:00.000Z");

		// Part of the money back: the buyer keeps it.
		await applyStripeEvent(db, event("charge.refunded", { id: "ch_2" }));
		assert.equal(order().reversed_at ?? null, null);

		objects.ch_2 = { id: "ch_2", refunded: true, payment_intent: "pi_2" };
		await applyStripeEvent(db, event("charge.refunded", { id: "ch_2" }));
		assert.ok(order().reversed_at);
		assert.equal(order().reversal, "refund");
		assert.equal(order().status, "paid");
	});

	// A dispute reverses it too, and finds an order whose own webhook was missed.
	const fresh: Record<string, Row[]> = { users: [{ id: USER }], payment_orders: [] };
	const disputed: Record<string, Row> = {
		cs_2: session,
		ch_2: { id: "ch_2", refunded: false, payment_intent: "pi_2" },
		dp_1: { id: "dp_1", status: "under_review", charge: "ch_2" },
	};
	await withStripe(disputed, async () => {
		const freshDb = fakeDb(fresh);
		await applyStripeEvent(freshDb, event("charge.dispute.created", { id: "dp_1", charge: "ch_2" }));
		assert.equal(fresh.payment_orders.length, 1);
		assert.equal(fresh.payment_orders[0].reversal, "dispute");
		assert.ok(fresh.payment_orders[0].reversed_at);
		// Lost: it stays taken. Won: it is theirs again.
		disputed.dp_1.status = "lost";
		await applyStripeEvent(freshDb, event("charge.dispute.closed", { id: "dp_1" }));
		assert.ok(fresh.payment_orders[0].reversed_at);
		disputed.dp_1.status = "won";
		await applyStripeEvent(freshDb, event("charge.dispute.closed", { id: "dp_1" }));
		assert.equal(fresh.payment_orders[0].reversed_at, null);
		assert.equal(fresh.payment_orders[0].reversal, null);
		assert.equal(fresh.payment_orders[0].status, "paid");
	});
	// A refund that was won back is not a thing: only a dispute's reversal is undone.
	const refunded: Record<string, Row[]> = {
		users: [{ id: USER }],
		payment_orders: [{ id: "cs_2", provider: "stripe", user_id: USER, product_id: ONE_TIME_PRODUCT_ID, status: "paid", payment_ref: "pi_2", reversed_at: "2026-12-01T00:00:00Z", reversal: "refund" }],
	};
	await withStripe({ ...disputed, dp_1: { id: "dp_1", status: "won", charge: "ch_2" } }, async () => {
		await applyStripeEvent(fakeDb(refunded), event("charge.dispute.closed", { id: "dp_1" }));
		assert.equal(refunded.payment_orders[0].reversal, "refund");
	});
});

test("Stripe writes no payment table itself and its routes check who is asking", () => {
	for (const p of ["events.ts", "api.ts", "method.ts", "routes/checkout-create.ts", "routes/checkout-confirm.ts", "routes/webhook.ts"]) {
		assert.doesNotMatch(read(`integrations/stripe/${p}`), /from\("payment_(subscriptions|orders|events)"\)/, p);
	}
	const create = read("integrations/stripe/routes/checkout-create.ts");
	// The price is the catalog's: nothing about money is read from the request.
	assert.match(create, /amount: entry\.amount/);
	assert.doesNotMatch(create, /body\.(amount|price|currency)/);
	const confirm = read("integrations/stripe/routes/checkout-confirm.ts");
	assert.match(confirm, /belongs to another account/);
	const webhook = read("integrations/stripe/routes/webhook.ts");
	assert.ok(webhook.indexOf("verifyStripeSignature(") < webhook.indexOf("logPaymentEvent("));
	assert.ok(webhook.indexOf("verifyStripeSignature(") < webhook.indexOf("JSON.parse("));
	// The button reaches only browser-safe core.
	const client = read("integrations/stripe/client.tsx");
	const imports = [...client.matchAll(/from "(@\/[^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(imports, ["@/lib/payments/checkout", "@/lib/settings/public"]);
});
