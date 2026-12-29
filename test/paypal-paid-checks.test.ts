import assert from "node:assert/strict";
import test from "node:test";
import { moneyCents, orderMismatch, samePrice, EXPECTED_PRICE_KEY, expectedPriceFromRaw, subscriptionBills } from "../integrations/paypal/checks";
import { applyPayPalEvent, rememberStartedSubscription } from "../integrations/paypal/events";
import { capturePayPalOrder, startPayPalOrder } from "../integrations/paypal/orders";
import { STARTER_PRODUCT_ID } from "../lib/plan/grants";

/**
 * A PayPal payment grants only what our server started, for the money asked
 * for then (integrations/paypal/checks.ts, orders.ts, events.ts). The client
 * id is public, so every case here is something a browser can do with it:
 * make its own order or subscription, change one of ours, capture it itself.
 */

const USER = "0b1c7a4e-5f2b-4a52-9a5c-2e1f6d7c8b90";
const OTHER_USER = "7d2f0c11-3a4b-4c5d-8e6f-112233445566";
const PRODUCT_UUID = "3f2b8c1e-9a7d-4e6f-8b5a-0c1d2e3f4a5b";
const PRODUCT = `access_${PRODUCT_UUID}`;
const MERCHANT = "MERCHANT1";

test("money is compared in cents, from decimal strings", () => {
	assert.equal(moneyCents("97.00"), 9700);
	assert.equal(moneyCents("97.5"), 9750);
	assert.equal(moneyCents("97"), 9700);
	assert.equal(moneyCents(97), 9700);
	assert.equal(moneyCents(19.99), 1999);
	assert.equal(moneyCents("0.01"), 1);
	// 0.1 + 0.2 is 0.30000000000000004 as a float; as money it is 30 cents.
	assert.equal(moneyCents(0.1 + 0.2), 30);
	for (const bad of ["", "97.001", "-1", "1e3", "97,00", " ", null, undefined, Number.NaN, -5, 9.999]) {
		assert.equal(moneyCents(bad), null, String(bad));
	}
	assert.equal(samePrice({ amount: "97.00", currency: "USD" }, { amount: 97, currency: "usd" }), true);
	assert.equal(samePrice({ amount: "97.00", currency: "USD" }, { amount: "97.00", currency: "EUR" }), false);
	assert.equal(samePrice({ amount: "97.00", currency: "USD" }, { amount: "96.99", currency: "USD" }), false);
	assert.equal(samePrice({ amount: null, currency: "USD" }, { amount: null, currency: "USD" }), false);
	assert.equal(samePrice({ amount: "97.00", currency: null }, { amount: "97.00", currency: null }), false);
});

test("an order matches only as the same product, buyer, money and receiving account", () => {
	const expected = { userId: USER, productId: PRODUCT, amount: 97, currency: "USD", payeeMerchantId: MERCHANT };
	const unit = { reference_id: PRODUCT, custom_id: USER, amount: { value: "97.00", currency_code: "USD" }, payee: { merchant_id: MERCHANT } };
	const order = (over: Record<string, unknown> = {}) => ({ id: "O", status: "APPROVED", purchase_units: [{ ...unit, ...over }] });
	assert.equal(orderMismatch(expected, { order: order() }), null);
	assert.match(orderMismatch(expected, { order: order({ amount: { value: "0.01", currency_code: "USD" } }) }) ?? "", /^amount/);
	assert.match(orderMismatch(expected, { order: order({ amount: { value: "97.00", currency_code: "JPY" } }) }) ?? "", /^amount/);
	assert.match(orderMismatch(expected, { order: order({ amount: undefined }) }) ?? "", /^amount/);
	assert.match(orderMismatch(expected, { order: order({ reference_id: "access_other" }) }) ?? "", /^product/);
	assert.match(orderMismatch(expected, { order: order({ custom_id: OTHER_USER }) }) ?? "", /^buyer/);
	assert.match(orderMismatch(expected, { order: order({ payee: { merchant_id: "SOMEONE" } }) }) ?? "", /^payee/);
	assert.match(orderMismatch(expected, { order: { id: "O", status: "APPROVED", purchase_units: [unit, unit] } }) ?? "", /^units/);
	assert.equal(orderMismatch(expected, { capture: { amount: { value: "97.00", currency_code: "USD" } } }), null);
	assert.match(orderMismatch(expected, { capture: { amount: { value: "1.00", currency_code: "USD" } } }) ?? "", /^amount/);
	assert.match(orderMismatch(expected, { capture: {} }) ?? "", /^amount/);
	assert.match(orderMismatch(expected, { capture: { amount: { value: "97.00", currency_code: "USD" }, custom_id: OTHER_USER } }) ?? "", /^buyer/);
});

test("a subscription bills our price by a payment, every billing cycle, or its last payment", () => {
	const price = { amount: "20.00", currency: "USD" };
	const cycle = (value: string, tenure = "REGULAR") => ({ tenure_type: tenure, pricing_scheme: { fixed_price: { value, currency_code: "USD" } } });
	assert.equal(subscriptionBills(price, {}), null);
	assert.equal(subscriptionBills(price, { payment: { amount: "20.00", currency: "USD" } }), true);
	assert.equal(subscriptionBills(price, { payment: { amount: "9.95", currency: "USD" } }), false);
	assert.equal(subscriptionBills(price, { plan: { billing_cycles: [cycle("20.00")] } }), true);
	assert.equal(subscriptionBills(price, { plan: { billing_cycles: [cycle("0.01")] } }), false);
	// A cheap first cycle before the real price is not our price.
	assert.equal(subscriptionBills(price, { plan: { billing_cycles: [cycle("0.00", "TRIAL"), cycle("20.00")] } }), false);
	assert.equal(subscriptionBills(price, { plan: { billing_cycles: [cycle("20.00", "TRIAL")] } }), false);
	assert.equal(subscriptionBills(price, { lastPayment: { value: "20.00", currency_code: "USD" } }), true);
	assert.equal(subscriptionBills(price, { lastPayment: { value: "9.95", currency_code: "USD" } }), false);
	// The cycles say what it bills from now on; they win over an older payment.
	assert.equal(subscriptionBills(price, { plan: { billing_cycles: [cycle("0.01")] }, lastPayment: { value: "20.00", currency_code: "USD" } }), false);
});

test("a setup fee: taken with the first month or on its own, and never left out", () => {
	const price = { amount: "1000.00", currency: "USD", setupFee: "500.00" };
	const pay = (amount: string) => ({ payment: { amount, currency: "USD" } });
	const plan = (value: string, fee?: string) => ({
		plan: {
			billing_cycles: [{ tenure_type: "REGULAR", pricing_scheme: { fixed_price: { value, currency_code: "USD" } } }],
			...(fee ? { payment_preferences: { setup_fee: { value: fee, currency_code: "USD" } } } : {}),
		},
	});
	assert.equal(subscriptionBills(price, plan("1000.00", "500.0")), true);
	assert.equal(subscriptionBills(price, plan("1000.00", "0.00")), false);
	assert.equal(subscriptionBills(price, plan("1.00", "500.00")), false);
	assert.equal(subscriptionBills(price, { ...plan("1.00"), ...pay("1500.00") }), false);
	assert.deepEqual(["1500.00", "500.00", "1000.00", "1.00"].map((p) => subscriptionBills(price, pay(p))), [true, true, null, false]);
	assert.equal(subscriptionBills(price, plan("1000.00")), null);
	assert.equal(subscriptionBills(price, { ...plan("1000.00"), lastPayment: { value: "1500.00", currency_code: "USD" } }), true);
	assert.deepEqual(expectedPriceFromRaw({ [EXPECTED_PRICE_KEY]: price }), price);
});

// ── Stand-ins for Supabase and PayPal's API ───────────────────────────────────

type Row = Record<string, unknown>;

/** Tables in memory: enough of the query builder for lib/payments, lib/access and the plan sync. */
function fakeDb(tables: Record<string, Row[]>) {
	const readable = (table: string) => table.startsWith("payment_") || table === "users" || table === "access_products";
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
			like: () => chain,
			gt: () => chain,
			gte: () => chain,
			single: async () => ({ data: null, error: null }),
			insert: async (row: Row) => {
				if (table === "payment_events") {
					if (rows().some((r) => r.provider === row.provider && r.event_id === row.event_id)) return { error: { code: "23505", message: "duplicate" } };
					rows().push({ ...row });
				}
				return { error: null };
			},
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
			maybeSingle: async () => ({ data: readable(table) ? (matching()[0] ?? null) : null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: a thenable stands in for the query builder.
			then: (resolve: (v: unknown) => unknown) => {
				const hit = table.startsWith("payment_") || (pendingUpdate && table === "access_products") ? matching() : [];
				if (pendingUpdate) for (const r of hit) Object.assign(r, pendingUpdate);
				return Promise.resolve({ data: hit, error: null }).then(resolve);
			},
		};
		return chain;
	};
	return { from, rpc: async () => ({ data: null, error: null }) } as never;
}

interface FakePayPal {
	/** Orders and subscriptions by id, as PayPal would answer a GET. */
	objects: Record<string, Row>;
	calls: string[];
	/** Runs as PayPal captures an order, before it answers: a change made in between. */
	onCapture?: (order: Row) => void;
}

/** PayPal's API in memory: it makes, shows and captures orders, and shows subscriptions. */
async function withPayPal(run: (paypal: FakePayPal) => Promise<void>): Promise<void> {
	const names = ["PUBLIC_PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET", "PUBLIC_PAYPAL_PLAN_STARTER", "PUBLIC_PAYPAL_PLAN_TEAM"] as const;
	const saved = { fetch: globalThis.fetch, env: names.map((n) => process.env[n]) };
	process.env.PUBLIC_PAYPAL_CLIENT_ID = "client";
	process.env.PAYPAL_CLIENT_SECRET = "secret";
	process.env.PUBLIC_PAYPAL_PLAN_STARTER = "P-STARTER";
	process.env.PUBLIC_PAYPAL_PLAN_TEAM = "P-TEAM";
	const paypal: FakePayPal = { objects: {}, calls: [] };
	let made = 0;
	const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		const { pathname } = new URL(String(url));
		if (pathname === "/v1/oauth2/token") return new Response('{"access_token":"t","expires_in":3600}', { status: 200 });
		const method = init?.method ?? "GET";
		paypal.calls.push(`${method} ${pathname}`);
		const parts = pathname.split("/");
		if (method === "POST" && pathname === "/v2/checkout/orders") {
			const body = JSON.parse(String(init?.body)) as { purchase_units: Row[] };
			const id = `ORD-${++made}`;
			paypal.objects[id] = { id, status: "CREATED", purchase_units: body.purchase_units.map((u) => ({ ...u, payee: { merchant_id: MERCHANT } })) };
			return json(paypal.objects[id], 201);
		}
		if (method === "POST" && parts.at(-1) === "capture") {
			const order = paypal.objects[parts.at(-2) ?? ""];
			if (!order) return json({ name: "RESOURCE_NOT_FOUND" }, 404);
			if (order.status === "COMPLETED") return json({ name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_ALREADY_CAPTURED" }] }, 422);
			paypal.onCapture?.(order);
			capture(order);
			return json(order, 201);
		}
		const object = paypal.objects[parts.at(-1) ?? ""];
		return object ? json(object) : json({ name: "RESOURCE_NOT_FOUND" }, 404);
	}) as typeof fetch;
	try {
		await run(paypal);
	} finally {
		globalThis.fetch = saved.fetch;
		names.forEach((n, i) => {
			const value = saved.env[i];
			if (value === undefined) delete process.env[n];
			else process.env[n] = value;
		});
	}
}

/** What capturing does to an order, whoever asks: the unit's amount moves. */
function capture(order: Row): void {
	const unit = (order.purchase_units as Row[])[0];
	order.status = "COMPLETED";
	unit.payments = { captures: [{ id: `CAP-${order.id}`, status: "COMPLETED", amount: unit.amount, custom_id: unit.custom_id, create_time: "2026-12-15T10:00:00Z" }] };
}

const product = (over: Row = {}): Row => ({
	id: PRODUCT_UUID,
	name: "The course",
	summary: "",
	amount: 97,
	currency: "USD",
	billing: "one_time",
	unlocks: [],
	on_sale: true,
	position: 0,
	...over,
});
const ENTRY = { productId: PRODUCT, key: "ACCESS", name: "The course", amount: "97.00", currency: "USD", kind: "one_time" } as const;
const newTables = (): Record<string, Row[]> => ({
	users: [{ id: USER }, { id: OTHER_USER }],
	access_products: [product()],
	payment_orders: [],
	payment_subscriptions: [],
	payment_events: [],
});
const refusals = (tables: Record<string, Row[]>) => tables.payment_events.filter((e) => String(e.event_type).endsWith(".refused"));
const captureCall = (id: string) => `POST /v2/checkout/orders/${id}/capture`;
const event = (type: string, resource: Row) => ({ id: `WH-${type}-${Math.random()}`, event_type: type, resource });
/** PayPal's capture event for an order, as the capture stands. */
const captureEvent = (order: Row) => {
	const made = ((order.purchase_units as Row[])[0].payments as { captures: Row[] }).captures[0];
	return event("PAYMENT.CAPTURE.COMPLETED", { ...made, supplementary_data: { related_ids: { order_id: order.id } } });
};

// ── One-time orders ───────────────────────────────────────────────────────────

test("an order the server started is captured and paid; a second click finds it paid", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		const order = await startPayPalOrder(db, { userId: USER, entry: ENTRY });
		const row = () => tables.payment_orders[0];
		assert.equal(row().id, order.id);
		assert.equal(row().status, "pending");
		assert.equal(row().amount, 97);
		assert.equal(row().user_id, USER);
		assert.equal(row().product_id, PRODUCT);

		const result = await capturePayPalOrder(db, { userId: USER, orderId: order.id });
		assert.equal(result.ok, true);
		assert.equal(row().status, "paid");
		assert.equal(row().payment_ref, `CAP-${order.id}`);
		assert.equal(row().amount, 97);
		assert.equal(paypal.calls.filter((c) => c === captureCall(order.id)).length, 1);

		// A double click, then PayPal's own event: still paid, captured once.
		assert.equal((await capturePayPalOrder(db, { userId: USER, orderId: order.id })).ok, true);
		await applyPayPalEvent(db, captureEvent(paypal.objects[order.id]));
		assert.equal(row().status, "paid");
		assert.equal(paypal.calls.filter((c) => c === captureCall(order.id)).length, 1);
		assert.equal(tables.payment_orders.length, 1);
		assert.equal(refusals(tables).length, 0);
	});
});

test("an order made with the public client id is never captured or granted", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		// A cent, naming our product and the buyer, approved by the buyer.
		paypal.objects.FORGED = {
			id: "FORGED",
			status: "APPROVED",
			purchase_units: [{ reference_id: PRODUCT, custom_id: USER, amount: { value: "0.01", currency_code: "USD" }, payee: { merchant_id: MERCHANT } }],
		};
		const result = await capturePayPalOrder(db, { userId: USER, orderId: "FORGED" });
		assert.equal(result.ok, false);
		assert.equal(!result.ok && result.status, 400);
		assert.ok(!paypal.calls.includes(captureCall("FORGED")), "no money is moved for it");
		assert.equal(tables.payment_orders.length, 0);
		assert.equal(refusals(tables).length, 1);
		assert.equal(refusals(tables)[0].resource_id, "FORGED");

		// Even at the full price, and captured from the browser: its event grants nothing.
		(paypal.objects.FORGED.purchase_units as Row[])[0].amount = { value: "97.00", currency_code: "USD" };
		capture(paypal.objects.FORGED);
		await applyPayPalEvent(db, captureEvent(paypal.objects.FORGED));
		assert.equal(tables.payment_orders.length, 0);
		assert.equal((await capturePayPalOrder(db, { userId: USER, orderId: "FORGED" })).ok, false);
		assert.equal(tables.payment_orders.length, 0);
	});
});

test("our order changed before capture is not captured: amount, currency, receiving account", async () => {
	const changes: Array<(unit: Row) => void> = [
		(unit) => {
			unit.amount = { value: "0.01", currency_code: "USD" };
		},
		(unit) => {
			unit.amount = { value: "97.00", currency_code: "JPY" };
		},
		(unit) => {
			unit.payee = { merchant_id: "SOMEONE-ELSE" };
		},
		(unit) => {
			unit.reference_id = "access_00000000-0000-4000-8000-000000000000";
		},
	];
	for (const change of changes) {
		const tables = newTables();
		const db = fakeDb(tables);
		await withPayPal(async (paypal) => {
			const order = await startPayPalOrder(db, { userId: USER, entry: ENTRY });
			change((paypal.objects[order.id].purchase_units as Row[])[0]);
			const result = await capturePayPalOrder(db, { userId: USER, orderId: order.id });
			assert.equal(result.ok, false);
			assert.ok(!paypal.calls.includes(captureCall(order.id)));
			assert.equal(tables.payment_orders[0].status, "pending");
			assert.equal(refusals(tables).length, 1);
		});
	}
});

test("our order changed while it is captured takes the money but grants nothing, and is recorded", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		const order = await startPayPalOrder(db, { userId: USER, entry: ENTRY });
		paypal.onCapture = (o) => {
			(o.purchase_units as Row[])[0].amount = { value: "0.01", currency_code: "USD" };
		};
		const result = await capturePayPalOrder(db, { userId: USER, orderId: order.id });
		assert.equal(result.ok, false);
		assert.ok(paypal.calls.includes(captureCall(order.id)));
		assert.equal(tables.payment_orders[0].status, "pending");
		assert.equal(refusals(tables).length, 1);
		assert.match(String((refusals(tables)[0].payload as { reason: string }).reason), /^amount: .*captured, nothing granted$/);

		// PayPal's event for that capture, and another click: the same answer.
		await applyPayPalEvent(db, captureEvent(paypal.objects[order.id]));
		assert.equal((await capturePayPalOrder(db, { userId: USER, orderId: order.id })).ok, false);
		assert.equal(tables.payment_orders[0].status, "pending");
		assert.equal(tables.payment_orders[0].payment_ref ?? null, null);
	});
});

test("an order belongs to the account it was started for", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		const order = await startPayPalOrder(db, { userId: OTHER_USER, entry: ENTRY });
		const result = await capturePayPalOrder(db, { userId: USER, orderId: order.id });
		assert.equal(!result.ok && result.status, 403);
		assert.ok(!paypal.calls.includes(captureCall(order.id)));
		assert.equal(tables.payment_orders[0].status, "pending");
		assert.equal(tables.payment_orders[0].user_id, OTHER_USER);
	});
});

test("a price changed, or the product taken off sale, after the order started still completes at the price asked", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async () => {
		const order = await startPayPalOrder(db, { userId: USER, entry: ENTRY });
		Object.assign(tables.access_products[0], { amount: 150, on_sale: false });
		assert.equal((await capturePayPalOrder(db, { userId: USER, orderId: order.id })).ok, true);
		assert.equal(tables.payment_orders[0].status, "paid");
		assert.equal(tables.payment_orders[0].amount, 97);
		assert.equal(refusals(tables).length, 0);
	});
});

test("the webhook alone: our order captured from the browser is paid at its price and refused at another", async () => {
	for (const paid of ["97.00", "0.01"]) {
		const tables = newTables();
		const db = fakeDb(tables);
		await withPayPal(async (paypal) => {
			const order = await startPayPalOrder(db, { userId: USER, entry: ENTRY });
			const stored = paypal.objects[order.id];
			(stored.purchase_units as Row[])[0].amount = { value: paid, currency_code: "USD" };
			capture(stored);
			await applyPayPalEvent(db, captureEvent(stored));
			assert.equal(tables.payment_orders[0].status, paid === "97.00" ? "paid" : "pending");
			assert.equal(refusals(tables).length, paid === "97.00" ? 0 : 1);
		});
	}
});

test("the webhook asks PayPal for the order: an unreadable one is delivered again, not granted", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		const order = await startPayPalOrder(db, { userId: USER, entry: ENTRY });
		const stored = paypal.objects[order.id];
		capture(stored);
		const delivered = captureEvent(stored);
		delete paypal.objects[order.id];
		await assert.rejects(applyPayPalEvent(db, delivered));
		assert.equal(tables.payment_orders[0].status, "pending");
	});
});

// ── Subscriptions ─────────────────────────────────────────────────────────────

const SUB = "I-BW452GLLEP1G";
const paypalSubscription = (over: Row = {}): Row => ({
	id: SUB,
	status: "ACTIVE",
	plan_id: "P-STARTER",
	custom_id: USER,
	start_time: new Date().toISOString(),
	billing_info: { next_billing_time: new Date(Date.now() + 30 * 86_400_000).toISOString() },
	...over,
});
const cycles = (value: string) => ({ billing_cycles: [{ tenure_type: "REGULAR", sequence: 1, pricing_scheme: { fixed_price: { value, currency_code: "USD" } } }] });
const startSubscription = (db: never) =>
	rememberStartedSubscription(db, { id: SUB, userId: USER, productId: STARTER_PRODUCT_ID, planId: "P-STARTER", amount: "20.00", currency: "USD" });

test("a subscription the server did not start is never stored: browser-made, plan link, any price", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		paypal.objects[SUB] = paypalSubscription({ plan: cycles("0.01"), subscriber: { email_address: "buyer@example.com" } });
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", paypal.objects[SUB]));
		await applyPayPalEvent(
			db,
			event("PAYMENT.SALE.COMPLETED", { id: "S1", billing_agreement_id: SUB, amount: { total: "20.00", currency: "USD" }, create_time: new Date().toISOString() }),
		);
		assert.equal(tables.payment_subscriptions.length, 0);
		assert.equal(refusals(tables).length, 1);
		assert.equal(refusals(tables)[0].event_type, "subscription.refused");
	});
});

test("our subscription turns active only when PayPal shows it bills the price asked for", async () => {
	for (const [billed, status] of [
		["20.00", "active"],
		["0.01", "pending"],
	] as const) {
		const tables = newTables();
		const db = fakeDb(tables);
		await withPayPal(async (paypal) => {
			await startSubscription(db);
			const row = () => tables.payment_subscriptions[0];
			assert.equal(row().status, "pending");
			assert.equal(row().product_id, STARTER_PRODUCT_ID);
			// The event itself carries no price; PayPal's own answer does.
			paypal.objects[SUB] = paypalSubscription({ plan: cycles(billed) });
			await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", paypalSubscription()));
			assert.equal(row().status, status);
			assert.equal(refusals(tables).length, status === "active" ? 0 : 1);
			// Its payment at that price changes nothing either way.
			await applyPayPalEvent(
				db,
				event("PAYMENT.SALE.COMPLETED", { id: "S1", billing_agreement_id: SUB, amount: { total: billed, currency: "USD" }, create_time: new Date().toISOString() }),
			);
			assert.equal(row().status, status);
			assert.equal(tables.payment_subscriptions.length, 1);
		});
	}
});

test("a subscription with a setup fee opens however PayPal takes it, and not when the fee was taken off", async () => {
	for (const [fee, sales, status] of [
		["500.00", ["1000.00"], "active"],
		["500.00", ["500.00", "500.00"], "active"],
		["0.00", ["500.00"], "pending"],
	] as const) {
		const tables = newTables();
		const db = fakeDb(tables);
		await withPayPal(async (paypal) => {
			await rememberStartedSubscription(db, { id: SUB, userId: USER, productId: STARTER_PRODUCT_ID, planId: "P-STARTER", amount: "500.00", currency: "USD", setupFee: "500.00" });
			paypal.objects[SUB] = paypalSubscription({ plan: { ...cycles("500.00"), payment_preferences: { setup_fee: { value: fee, currency_code: "USD" } } } });
			for (const [i, total] of sales.entries()) {
				await applyPayPalEvent(db, event("PAYMENT.SALE.COMPLETED", { id: `S${i}`, billing_agreement_id: SUB, amount: { total, currency: "USD" }, create_time: new Date().toISOString() }));
			}
			assert.equal(tables.payment_subscriptions[0].status, status);
			// The next month bills the price alone.
			await applyPayPalEvent(db, event("PAYMENT.SALE.COMPLETED", { id: "S9", billing_agreement_id: SUB, amount: { total: "500.00", currency: "USD" }, create_time: new Date().toISOString() }));
			assert.equal(refusals(tables).length, status === "active" ? 0 : 1);
		});
	}
});

test("with no price shown, our subscription waits for its first payment, and only our price opens it", async () => {
	const tables = newTables();
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		await startSubscription(db);
		const row = () => tables.payment_subscriptions[0];
		paypal.objects[SUB] = paypalSubscription();
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", paypal.objects[SUB]));
		assert.equal(row().status, "pending");
		assert.equal(refusals(tables).length, 0);

		const sale = (total: string) =>
			event("PAYMENT.SALE.COMPLETED", { id: `S-${total}`, billing_agreement_id: SUB, amount: { total, currency: "USD" }, create_time: new Date().toISOString() });
		// The plan's own old price, as PayPal's plan link would bill.
		await applyPayPalEvent(db, sale("9.95"));
		assert.equal(row().status, "pending");
		assert.equal(refusals(tables).length, 1);
		await applyPayPalEvent(db, sale("20.00"));
		assert.equal(row().status, "active");
		assert.equal(row().user_id, USER);
		assert.equal(row().product_id, STARTER_PRODUCT_ID);

		// Later, billed less (revised from outside): recorded, access as it was.
		await applyPayPalEvent(db, sale("1.00"));
		assert.equal(row().status, "active");
		assert.equal(refusals(tables).length, 2);
	});
});

test("a running subscription keeps its buyer, product and plan whatever PayPal's copy names", async () => {
	const tables = newTables();
	// From before: no price was kept with it.
	tables.payment_subscriptions.push({
		id: SUB,
		provider: "paypal",
		user_id: USER,
		product_id: STARTER_PRODUCT_ID,
		provider_plan_id: "P-STARTER",
		status: "active",
		current_period_end: new Date(Date.now() + 10 * 86_400_000).toISOString(),
		started_at: new Date(Date.now() - 20 * 86_400_000).toISOString(),
		cancelled_at: null,
		auto_renews: true,
	});
	const db = fakeDb(tables);
	await withPayPal(async () => {
		const row = () => tables.payment_subscriptions[0];
		// Revised onto the dearer plan from a browser.
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.UPDATED", paypalSubscription({ plan_id: "P-TEAM" })));
		assert.equal(row().product_id, STARTER_PRODUCT_ID);
		assert.equal(row().provider_plan_id, "P-STARTER");
		assert.equal(row().status, "active");
		assert.equal(refusals(tables).length, 1);

		// Naming another account: nothing moves.
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.UPDATED", paypalSubscription({ custom_id: OTHER_USER, status: "CANCELLED" })));
		assert.equal(row().user_id, USER);
		assert.equal(row().status, "active");

		// PayPal's ordinary word on it still applies.
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.SUSPENDED", paypalSubscription({ status: "SUSPENDED" })));
		assert.equal(row().status, "past_due");
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.CANCELLED", paypalSubscription({ status: "CANCELLED" })));
		assert.equal(row().status, "cancelled");
		assert.equal(tables.payment_subscriptions.length, 1);
	});
});

test("a pending row with no price of ours (stored before the check existed) never turns active", async () => {
	const tables = newTables();
	tables.payment_subscriptions.push({
		id: SUB,
		provider: "paypal",
		user_id: USER,
		product_id: STARTER_PRODUCT_ID,
		provider_plan_id: "P-STARTER",
		status: "pending",
		current_period_end: null,
		started_at: null,
		cancelled_at: null,
		auto_renews: true,
	});
	const db = fakeDb(tables);
	await withPayPal(async (paypal) => {
		paypal.objects[SUB] = paypalSubscription({ plan: cycles("20.00") });
		await applyPayPalEvent(db, event("BILLING.SUBSCRIPTION.ACTIVATED", paypal.objects[SUB]));
		assert.equal(tables.payment_subscriptions[0].status, "pending");
		assert.equal(refusals(tables).length, 1);
	});
});

test("a site owner's monthly product gets a PayPal plan at its first sale, kept until it is renamed", async () => {
	const { paypalPlanForAccessProduct } = await import("../integrations/paypal/access-plans");
	const { paypalPaymentMethod } = await import("../integrations/paypal/method");
	const entry = { ...ENTRY, name: "Posting", amount: "500.00", kind: "subscription" } as const;
	assert.equal(paypalPaymentMethod.sells(entry), "subscription");
	const tables = newTables();
	const row = () => tables.access_products[0];
	const db = fakeDb(tables);
	await withPayPal(async () => {
		const inner = globalThis.fetch;
		const made: { path: string; body: Row; request: string | null }[] = [];
		globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
			const { pathname } = new URL(String(url));
			if (init?.method !== "POST" || pathname === "/v1/oauth2/token") return inner(url as string, init);
			made.push({ path: pathname, body: JSON.parse(String(init.body)) as Row, request: new Headers(init.headers).get("PayPal-Request-Id") });
			return new Response(JSON.stringify({ id: pathname.endsWith("plans") ? `P-${made.length}` : `PROD-${made.length}` }), { status: 201 });
		}) as typeof fetch;
		assert.equal(await paypalPlanForAccessProduct(db, entry), "P-2");
		assert.deepEqual(made.map((m) => m.path), ["/v1/catalogs/products", "/v1/billing/plans"]);
		assert.equal(made[1].body.product_id, "PROD-1");
		assert.deepEqual((made[1].body.billing_cycles as Row[]).map((c) => (c.pricing_scheme as Row).fixed_price), [{ value: "500.00", currency_code: "USD" }]);
		assert.ok(made[0].request && made[1].request && made[0].request !== made[1].request);
		assert.deepEqual(row().paypal_plan, { env: "sandbox", id: "P-2", name: "Posting" });
		// A new price is sent with each subscription; the plan stays.
		assert.equal(await paypalPlanForAccessProduct(db, { ...entry, amount: "600.00" }), "P-2");
		assert.equal(made.length, 2);
		assert.equal(await paypalPlanForAccessProduct(db, { ...entry, name: "Posting on your accounts" }), "P-4");
		// A plan of PayPal's test site is never used on the live one.
		row().paypal_plan = { env: "live", id: "P-LIVE", name: "Posting" };
		assert.equal(await paypalPlanForAccessProduct(db, entry), "P-6");
		await assert.rejects(paypalPlanForAccessProduct(db, ENTRY));
	});
});
