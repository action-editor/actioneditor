import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { highLevelPaymentMethod } from "../integrations/highlevel-payments";
import { invoicePageUrl } from "../integrations/highlevel-payments/api";
import { HIGHLEVEL_PAYMENTS, highLevelPaymentsConfig } from "../integrations/highlevel-payments/config";
import { invoiceIsForOrder, invoiceNameFor, invoiceOutcome } from "../integrations/highlevel-payments/events";
import { reconcileHighLevelOrder, startHighLevelOrder, sweepHighLevelOrders } from "../integrations/highlevel-payments/orders";
import type { CatalogEntry } from "../lib/payments/catalog";
import { methodsForEntry } from "../lib/payments/methods";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";

const ONE_TIME: CatalogEntry = { productId: "access_11111111-1111-4111-8111-111111111111", key: "ACCESS", name: "Course", amount: "25.00", currency: "USD", kind: "one_time" };
const MONTHLY: CatalogEntry = { ...ONE_TIME, productId: "access_22222222-2222-4222-8222-222222222222", kind: "subscription" };
const ENV = { HIGHLEVEL_PAYMENTS_TOKEN: "pit-test", HIGHLEVEL_PAYMENTS_LOCATION_ID: "loc1" };
const CONFIG = { token: "pit-test", locationId: "loc1", liveMode: false, userId: null };

test("on only with the operator's own token and location; live mode only when it says true", () => {
	assert.equal(highLevelPaymentsConfig({}), null);
	assert.equal(highLevelPaymentsConfig({ HIGHLEVEL_PAYMENTS_TOKEN: "x" }), null);
	assert.deepEqual(highLevelPaymentsConfig(ENV), CONFIG);
	assert.equal(highLevelPaymentsConfig({ ...ENV, HIGHLEVEL_PAYMENTS_LIVE_MODE: "TRUE" })?.liveMode, true);
	assert.equal(highLevelPaymentsConfig({ ...ENV, HIGHLEVEL_PAYMENTS_LIVE_MODE: "yes" })?.liveMode, false);
	// Our HighLevel app's and shared location's settings never switch it on.
	assert.equal(highLevelPaymentsConfig({ GHL_SHARED_LOCATION_ID: "testSharedLocation01", GHL_CLIENT_SECRET: "x" }), null);
});

test("stage 1 sells one-time purchases only", () => {
	assert.equal(highLevelPaymentMethod.sells(ONE_TIME), "one_time");
	assert.equal(highLevelPaymentMethod.sells(MONTHLY), null);
	const ids = (env: Record<string, string>) => methodsForEntry(ONE_TIME, env).map((m) => m.method.id);
	assert.ok(!ids({}).includes(HIGHLEVEL_PAYMENTS));
	assert.ok(ids(ENV).includes(HIGHLEVEL_PAYMENTS));
	assert.ok(!ids({ ...ENV, PAYMENT_METHODS: "stripe" }).includes(HIGHLEVEL_PAYMENTS));
});

test("the invoice's name carries the order id, and only that order's invoice matches", () => {
	const name = invoiceNameFor("hlp_1", "Course");
	assert.equal(name, "Course · order hlp_1");
	assert.ok(invoiceIsForOrder({ name }, "hlp_1"));
	assert.ok(!invoiceIsForOrder({ name }, "hlp_"));
	assert.ok(!invoiceIsForOrder({ name: invoiceNameFor("hlp_10", "Course") }, "hlp_1"));
	assert.equal(invoicePageUrl("abc"), "https://link.fastpaydirect.com/invoice/abc");
});

test("HighLevel's invoice words map onto core's, and a different invoice never counts", () => {
	const expected = { locationId: "loc1", amount: 25, currency: "USD", liveMode: false };
	const inv = (over: Record<string, unknown>) => ({ _id: "i1", altId: "loc1", currency: "USD", total: 25, amountPaid: 0, liveMode: false, status: "sent", ...over });
	assert.equal(invoiceOutcome(inv({}), expected).kind, "pending");
	assert.equal(invoiceOutcome(inv({ status: "draft" }), expected).kind, "pending");
	assert.equal(invoiceOutcome(inv({ status: "partially_paid", amountPaid: 10 }), expected).kind, "pending");
	assert.deepEqual(invoiceOutcome(inv({ status: "paid", amountPaid: 25, lastPaidAt: "2026-12-12T00:00:00.000Z" }), expected), { kind: "paid", paidAt: "2026-12-12T00:00:00.000Z" });
	assert.equal(invoiceOutcome(inv({ status: "refunded", amountPaid: 25 }), expected).kind, "refunded");
	assert.equal(invoiceOutcome(inv({ status: "void" }), expected).kind, "voided");
	assert.equal(invoiceOutcome(inv({ status: "paid", amountPaid: 25, altId: "loc2" }), expected).kind, "mismatch");
	assert.equal(invoiceOutcome(inv({ status: "paid", amountPaid: 1, total: 1 }), expected).kind, "mismatch");
	assert.equal(invoiceOutcome(inv({ status: "paid", amountPaid: 25, currency: "EUR" }), expected).kind, "mismatch");
	// A live payment on a test-mode install, or the other way round.
	assert.equal(invoiceOutcome(inv({ status: "paid", amountPaid: 25, liveMode: true }), expected).kind, "mismatch");
});

// ── The flow, against stand-ins for Supabase and HighLevel ────────────────────

type Row = Record<string, unknown>;

/** Tables in memory: enough of the query builder for these routes and lib/payments. */
function fakeDb(tables: Record<string, Row[]>) {
	const from = (table: string) => {
		const rows = () => {
			tables[table] ??= [];
			return tables[table];
		};
		const filters: [string, unknown][] = [];
		const matching = () => rows().filter((r) => filters.every(([c, v]) => r[c] === v));
		const chain: Record<string, unknown> = {
			select: () => chain,
			order: () => chain,
			limit: () => chain,
			gte: () => chain,
			is: () => chain,
			in: () => chain,
			neq: () => chain,
			not: () => chain,
			ilike: () => chain,
			delete: () => chain,
			update: () => chain,
			single: async () => ({ data: null, error: null }),
			eq: (c: string, v: unknown) => {
				filters.push([c, v]);
				return chain;
			},
			insert: async (row: Row) => {
				if (table === "payment_events") {
					if (rows().some((r) => r.event_id === row.event_id)) return { error: { code: "23505", message: "duplicate" } };
					rows().push({ ...row });
				}
				return { error: null };
			},
			upsert: async (row: Row) => {
				if (!table.startsWith("payment_")) return { error: null };
				const i = rows().findIndex((r) => r.id === row.id);
				if (i >= 0) rows()[i] = { ...rows()[i], ...row };
				else rows().push({ created_at: new Date().toISOString(), ...row });
				return { error: null };
			},
			maybeSingle: async () => ({ data: table.startsWith("payment_") || table === "users" ? (matching()[0] ?? null) : null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: a thenable stands in for the query builder.
			then: (resolve: (v: unknown) => unknown) =>
				Promise.resolve({ data: table.startsWith("payment_") ? matching() : [], error: null }).then(resolve),
		};
		return chain;
	};
	return { from, rpc: async () => ({ data: null, error: null }) } as never;
}

interface FakeHighLevel {
	invoices: Row[];
	contacts: Row[];
	calls: string[];
	/** Answer Text2Pay with this status instead of making an invoice (still making it when `makeAnyway`). */
	text2payFails?: { status: number; makeAnyway: boolean };
}

async function withHighLevel(hl: FakeHighLevel, run: () => Promise<void>): Promise<void> {
	const saved = globalThis.fetch;
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		const { pathname, searchParams } = new URL(String(url));
		const method = init?.method ?? "GET";
		const headers = init?.headers as Record<string, string>;
		hl.calls.push(`${method} ${pathname}`);
		assert.equal(headers.Authorization, "Bearer pit-test");
		const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
		const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
		if (pathname === "/users/") return json({ users: [{ id: "u_staff", roles: { role: "user" } }, { id: "u_admin", roles: { role: "admin" } }] });
		if (pathname === "/contacts/" && method === "GET") {
			return json({ contacts: hl.contacts.filter((c) => c.email === searchParams.get("query")) });
		}
		if (pathname === "/contacts/" && method === "POST") {
			const contact = { id: `c${hl.contacts.length + 1}`, email: body.email };
			hl.contacts.push(contact);
			return json({ contact }, 201);
		}
		if (pathname === "/invoices/text2pay") {
			assert.equal(headers.Version, "v3");
			assert.equal(body.altId, "loc1");
			assert.equal(body.userId, "u_admin");
			assert.equal(body.action, "draft");
			const items = body.items as Row[];
			const invoice = { _id: `inv${hl.invoices.length + 1}`, altId: "loc1", name: body.name, status: "draft", currency: body.currency, total: items[0].amount, amountPaid: 0, liveMode: body.liveMode };
			if (hl.text2payFails) {
				if (hl.text2payFails.makeAnyway) hl.invoices.unshift(invoice);
				return new Response("<html>timeout</html>", { status: hl.text2payFails.status });
			}
			hl.invoices.unshift(invoice);
			return json({ invoice, invoiceUrl: `https://link.fastpaydirect.com/l/${invoice._id}` }, 201);
		}
		if (pathname === "/invoices/") return json({ invoices: hl.invoices });
		const sent = pathname.match(/^\/invoices\/([^/]+)\/send$/);
		if (sent) {
			assert.equal(body.action, "send_manually");
			const inv = hl.invoices.find((i) => i._id === sent[1]);
			if (inv) inv.status = "sent";
			return json({ invoice: inv });
		}
		const one = pathname.match(/^\/invoices\/([^/]+)$/);
		if (one) {
			const inv = hl.invoices.find((i) => i._id === one[1]);
			return inv ? json({ invoice: inv }) : json({ message: "Invoice not found" }, 404);
		}
		return json({ message: `unexpected ${method} ${pathname}` }, 500);
	}) as typeof fetch;
	try {
		await run();
	} finally {
		globalThis.fetch = saved;
	}
}

const USER = "33333333-3333-4333-8333-333333333333";

test("a purchase: pending order, draft invoice marked sent, then paid on read-back, once", async () => {
	const tables: Record<string, Row[]> = { users: [{ id: USER, email: "buyer@example.com" }] };
	const db = fakeDb(tables);
	const hl: FakeHighLevel = { invoices: [], contacts: [], calls: [] };
	await withHighLevel(hl, async () => {
		const started = await startHighLevelOrder(db, CONFIG, { userId: USER, entry: ONE_TIME, itemName: "Course", email: "buyer@example.com" });
		assert.match(started.orderId, /^hlp_/);
		assert.equal(started.invoiceUrl, "https://link.fastpaydirect.com/l/inv1");
		assert.equal(hl.contacts.length, 1, "a contact is made for a new buyer");
		assert.equal(hl.invoices[0].status, "sent", "a draft cannot be paid, so it is marked sent");
		const order = tables.payment_orders[0];
		assert.equal(order.provider, HIGHLEVEL_PAYMENTS);
		assert.equal(order.status, "pending");
		assert.equal(order.payment_ref, "inv1");
		assert.equal(order.amount, 25);

		// Opening checkout again the same day gives the same invoice.
		const again = await startHighLevelOrder(db, CONFIG, { userId: USER, entry: ONE_TIME, itemName: "Course", email: "buyer@example.com" });
		assert.equal(again.orderId, started.orderId);
		assert.equal(hl.invoices.length, 1);

		const read = () => reconcileHighLevelOrder(db, CONFIG, tables.payment_orders[0] as never);
		assert.equal((await read()).result, "pending");
		Object.assign(hl.invoices[0], { status: "paid", amountPaid: 25, lastPaidAt: "2026-12-12T10:00:00.000Z", updatedAt: "2026-12-12T10:00:01.000Z" });
		assert.equal((await read()).result, "paid");
		assert.equal(tables.payment_orders[0].status, "paid");
		assert.equal(tables.payment_orders[0].paid_at, "2026-12-12T10:00:00.000Z");
		// The payment, and that its buyer was thanked for the product.
		assert.deepEqual(tables.payment_events.map((e) => e.event_type).sort(), ["bought", "invoice.paid"]);
		// Reading it again changes nothing.
		assert.equal((await read()).result, "paid");
		assert.equal(tables.payment_events.length, 2);
		// A refund in HighLevel reverses it.
		Object.assign(hl.invoices[0], { status: "refunded", updatedAt: "2026-12-13T09:00:00.000Z" });
		assert.equal((await read()).result, "refunded");
		assert.equal(tables.payment_orders[0].reversal, "refund");
	});
});

test("an invoice whose creation got no answer is found by name, sent, and paid", async () => {
	const tables: Record<string, Row[]> = {};
	const db = fakeDb(tables);
	const hl: FakeHighLevel = { invoices: [], contacts: [{ id: "c_known", email: "buyer@example.com" }], calls: [], text2payFails: { status: 524, makeAnyway: true } };
	await withHighLevel(hl, async () => {
		const started = await startHighLevelOrder(db, CONFIG, { userId: USER, entry: ONE_TIME, itemName: "Course", email: "buyer@example.com" });
		assert.equal(started.invoiceUrl, null);
		assert.ok(!hl.calls.includes("POST /contacts/"), "a known contact is reused");
		assert.equal(tables.payment_orders[0].status, "pending");
		assert.equal(tables.payment_orders[0].payment_ref, null);

		const first = await reconcileHighLevelOrder(db, CONFIG, tables.payment_orders[0] as never);
		assert.equal(first.result, "pending");
		assert.equal(first.invoiceUrl, "https://link.fastpaydirect.com/invoice/inv1");
		assert.equal(tables.payment_orders[0].payment_ref, "inv1");
		assert.equal(hl.invoices[0].status, "sent");

		hl.invoices[0].status = "paid";
		hl.invoices[0].amountPaid = 25;
		const run = await sweepHighLevelOrders(db, CONFIG, { budgetMs: 10_000 });
		assert.deepEqual(run, { checked: 1, changed: 1, failed: 0 });
		assert.equal(tables.payment_orders[0].status, "paid");
	});
});

test("a failed creation voids the order; one never made is voided after an hour; a wrong invoice grants nothing", async () => {
	const tables: Record<string, Row[]> = {};
	const db = fakeDb(tables);
	const hl: FakeHighLevel = { invoices: [], contacts: [], calls: [], text2payFails: { status: 422, makeAnyway: false } };
	await withHighLevel(hl, async () => {
		await assert.rejects(startHighLevelOrder(db, CONFIG, { userId: USER, entry: ONE_TIME, itemName: "Course", email: "buyer@example.com" }));
		assert.equal(tables.payment_orders[0].status, "voided");

		hl.text2payFails = { status: 524, makeAnyway: false };
		const lost = await startHighLevelOrder(db, CONFIG, { userId: USER, entry: ONE_TIME, itemName: "Course", email: "buyer@example.com" });
		const row = tables.payment_orders.find((r) => r.id === lost.orderId) as Row;
		assert.equal((await reconcileHighLevelOrder(db, CONFIG, row as never)).result, "pending");
		const later = new Date(Date.parse(String(row.created_at)) + 2 * 3600_000);
		assert.equal((await reconcileHighLevelOrder(db, CONFIG, row as never, { now: later })).result, "voided");

		hl.text2payFails = undefined;
		const odd = await startHighLevelOrder(db, CONFIG, { userId: USER, entry: ONE_TIME, itemName: "Course", email: "buyer@example.com" });
		Object.assign(hl.invoices[0], { status: "paid", total: 1, amountPaid: 1 });
		const oddRow = tables.payment_orders.find((r) => r.id === odd.orderId) as Row;
		assert.equal((await reconcileHighLevelOrder(db, CONFIG, oddRow as never)).result, "mismatch");
		assert.equal(oddRow.status, "pending");
	});
});

test("it never reaches our HighLevel app, and its routes check who is asking", () => {
	const dir = "integrations/highlevel-payments";
	for (const file of ["api.ts", "config.ts", "orders.ts", "method.ts", "index.ts", "routes/checkout-create.ts", "routes/checkout-status.ts", "routes/notify.ts", "routes/sweep.ts"]) {
		// The site's shared location id may name where the money goes (config.ts only); never our app or its tokens.
		const code = readFileSync(`${dir}/${file}`, "utf8").replace(file === "config.ts" ? /GHL_SHARED_LOCATION_ID/g : /$^/, "");
		assert.doesNotMatch(code, /lib\/ghl|integrations\/highlevel"|SHARED_GHL|GHL_SHARED|ghl_connections/, `${file} stays off our HighLevel app`);
	}
	for (const file of ["routes/checkout-create.ts", "routes/checkout-status.ts"]) {
		assert.match(readFileSync(`${dir}/${file}`, "utf8"), /getCookieUserId\(\)[\s\S]*status: 401/, `${file} needs a signed-in account`);
	}
	assert.match(readFileSync(`${dir}/routes/checkout-status.ts`, "utf8"), /row\.user_id !== userId/);
	assert.match(readFileSync("app/api/cron/highlevel-payments-sweep/route.ts", "utf8"), /cronRefusal\(request\)/);
});

test("the location defaults to the site's shared HighLevel location, and its own setting wins", () => {
	const shared = { HIGHLEVEL_PAYMENTS_TOKEN: "pit-test", GHL_SHARED_LOCATION_ID: "shared1" };
	assert.equal(highLevelPaymentsConfig(shared)?.locationId, "shared1");
	assert.equal(highLevelPaymentsConfig({ ...shared, HIGHLEVEL_PAYMENTS_LOCATION_ID: "own1" })?.locationId, "own1");
	assert.equal(highLevelPaymentsConfig({ GHL_SHARED_LOCATION_ID: "shared1" }), null);
	const entry = { kind: "one_time", amount: 25 } as unknown as CatalogEntry;
	assert.ok(methodsForEntry(entry, shared).some((m) => m.method.id === HIGHLEVEL_PAYMENTS));
	// AI Studio keeps the shared location in Admin → Site, not in the environment.
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [], sharedHighLevelLocationId: "fromSite" });
	try {
		assert.equal(highLevelPaymentsConfig({ HIGHLEVEL_PAYMENTS_TOKEN: "pit-test" })?.locationId, "fromSite");
		// On the shared location, invoices are made as the posting user; elsewhere the lookup decides.
		assert.equal(highLevelPaymentsConfig({ HIGHLEVEL_PAYMENTS_TOKEN: "pit-test" })?.userId, "yUCHjdHOW3xf8KJVII2D");
		assert.equal(highLevelPaymentsConfig({ HIGHLEVEL_PAYMENTS_TOKEN: "pit-test", HIGHLEVEL_POSTING_USER_ID: "poster" })?.userId, "poster");
		assert.equal(highLevelPaymentsConfig({ HIGHLEVEL_PAYMENTS_TOKEN: "pit-test", HIGHLEVEL_PAYMENTS_LOCATION_ID: "other" })?.userId, null);
		assert.equal(highLevelPaymentsConfig({ HIGHLEVEL_PAYMENTS_TOKEN: "pit-test", HIGHLEVEL_PAYMENTS_USER_ID: "own" })?.userId, "own");
		assert.equal(highLevelPaymentsConfig(shared)?.locationId, "shared1");
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [] });
	}
	assert.match(readFileSync("integrations/highlevel-payments/config.ts", "utf8"), /HIGHLEVEL_PAYMENTS_LOCATION_ID\?\.trim\(\) \|\| sharedGhlLocationId\(env\)/);
});
