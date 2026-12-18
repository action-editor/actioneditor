import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agentCashPaymentMethod } from "../integrations/agentcash";
import { eip712DomainType, evmChainHex, typedDataJson } from "../integrations/agentcash/client";
import { paypalPaymentMethod } from "../integrations/paypal";
import { reportPrepaidPeriod, subscriptionRowFromReport } from "../lib/payments";
import { CATALOG, type CatalogEntry, catalogEntry, planKeyForProduct } from "../lib/payments/catalog";
import { activePaymentMethods, ALL_PAYMENT_METHODS, methodsForEntry } from "../lib/payments/methods";
import type { PaymentSubscriptionRow } from "../lib/payments/status";
import { CREATOR_AI_PRODUCT_ID, STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } from "../lib/plan/grants";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const PAYPAL_ENV = { PUBLIC_PAYPAL_CLIENT_ID: "client", PAYPAL_CLIENT_SECRET: "secret" };
const AGENTCASH_ENV = {
	EVM_PAYEE_ADDRESS: "0x2222222222222222222222222222222222222222",
	CDP_API_KEY_ID: "id",
	CDP_API_KEY_SECRET: "secret",
};

test("a method is on when its settings are set; PAYMENT_METHODS narrows the list", () => {
	const ids = (env: Record<string, string>) => activePaymentMethods(env).map((m) => m.id);
	assert.deepEqual(
		ALL_PAYMENT_METHODS.map((m) => m.id),
		["paypal", "stripe", "agentcash", "highlevel-payments"],
	);
	assert.deepEqual(ids({}), []);
	assert.deepEqual(ids(PAYPAL_ENV), ["paypal"]);
	assert.deepEqual(ids({ ...PAYPAL_ENV, ...AGENTCASH_ENV }), ["paypal", "agentcash"]);
	assert.deepEqual(ids({ ...PAYPAL_ENV, ...AGENTCASH_ENV, PAYMENT_METHODS: "agentcash" }), ["agentcash"]);
	assert.deepEqual(ids({ ...PAYPAL_ENV, ...AGENTCASH_ENV, PAYMENT_METHODS: " PayPal , x" }), ["paypal"]);
	assert.deepEqual(ids({ ...PAYPAL_ENV, ...AGENTCASH_ENV, PAYMENT_METHODS: "none" }), []);
	// AgentCash's build-time placeholders are not real settings.
	assert.deepEqual(ids({ ...AGENTCASH_ENV, EVM_PAYEE_ADDRESS: "0x1111111111111111111111111111111111111111" }), []);
	assert.deepEqual(ids({ ...AGENTCASH_ENV, CDP_API_KEY_ID: "placeholder" }), []);
});

test("each method says how it sells a catalog entry", () => {
	process.env.PUBLIC_PAYPAL_PLAN_STARTER = "P-STARTER";
	delete process.env.PUBLIC_PAYPAL_PLAN_TEAM;
	// Nothing is on sale since 2026-12-11 (CATALOG is empty): entries shaped like the retired
	// monthly plans show how a method would sell one.
	const starter: CatalogEntry = { productId: STARTER_PRODUCT_ID, key: "STARTER", name: "Action Editor", amount: "20.00", currency: "USD", kind: "subscription" };
	const team: CatalogEntry = { productId: TEAM_PRODUCT_ID, key: "TEAM", name: "Team", amount: "97.00", currency: "USD", kind: "subscription" };
	// A made-up entry shows how a one-time purchase would sell.
	const once: CatalogEntry = { ...starter, productId: "prod_once", kind: "one_time" };
	assert.equal(paypalPaymentMethod.sells(starter), "subscription");
	// No PayPal plan for Team here: PayPal does not offer it, USDC still does.
	assert.equal(paypalPaymentMethod.sells(team), null);
	assert.equal(paypalPaymentMethod.sells(once), "one_time");
	assert.equal(agentCashPaymentMethod.sells(starter), "prepaid");
	assert.equal(agentCashPaymentMethod.sells(once), "one_time");
	assert.deepEqual(
		methodsForEntry(team, { ...PAYPAL_ENV, ...AGENTCASH_ENV }).map(({ method, mode }) => [method.id, mode]),
		[["agentcash", "prepaid"]],
	);
	// A prepaid month cannot be cancelled; it ends.
	assert.equal(agentCashPaymentMethod.cancelSubscription, undefined);
	assert.equal(typeof paypalPaymentMethod.cancelSubscription, "function");
	delete process.env.PUBLIC_PAYPAL_PLAN_STARTER;
});

test("the catalog is core's: what is on sale, at what price, with a plan key for each", () => {
	// Nothing is on sale since 2026-12-11: every checkout refuses the retired plans, whose payments still name them.
	assert.deepEqual(Object.keys(CATALOG), []);
	assert.equal(catalogEntry(STARTER_PRODUCT_ID), null);
	assert.equal(catalogEntry(TEAM_PRODUCT_ID), null);
	assert.equal(planKeyForProduct(STARTER_PRODUCT_ID), "STARTER");
	assert.equal(catalogEntry("prod_EUDcsEq4LvfC4"), null);
	assert.equal(planKeyForProduct("prod_EUDcsEq4LvfC4"), "CONTENT_REWARDS");
	assert.equal(catalogEntry(CREATOR_AI_PRODUCT_ID), null);
	assert.equal(planKeyForProduct(TEAM_PRODUCT_ID), "TEAM");
	assert.equal(planKeyForProduct(CREATOR_AI_PRODUCT_ID), "CREATOR_AI");
	for (const [id, entry] of Object.entries(CATALOG)) {
		assert.equal(entry.productId, id);
		assert.match(entry.amount, /^\d+\.\d{2}$/);
	}
});

test("a report becomes a row: fields left out keep what is stored", () => {
	const now = "2026-11-30T00:00:00.000Z";
	const stored: PaymentSubscriptionRow = {
		id: "I-1",
		provider: "paypal",
		user_id: "u1",
		product_id: STARTER_PRODUCT_ID,
		provider_plan_id: "P-1",
		status: "active",
		current_period_end: "2026-12-30T00:00:00Z",
		started_at: "2026-11-01T00:00:00Z",
		cancelled_at: null,
		auto_renews: true,
	};
	const base = { provider: "paypal", id: "I-1", userId: "u1", productId: STARTER_PRODUCT_ID };
	assert.deepEqual(subscriptionRowFromReport({ ...base, status: "active" }, stored, now), stored);
	const cancelled = subscriptionRowFromReport({ ...base, status: "cancelled" }, stored, now);
	assert.equal(cancelled.cancelled_at, now);
	assert.equal(cancelled.current_period_end, stored.current_period_end);
	const fresh = subscriptionRowFromReport({ ...base, id: "new", status: "active", autoRenews: false }, null, now);
	assert.equal(fresh.started_at, now);
	assert.equal(fresh.auto_renews, false);
	assert.equal(fresh.provider_plan_id, null);
});

/** payment_subscriptions in memory; every other table answers empty. */
function fakeDb(rows: (PaymentSubscriptionRow & { raw?: unknown })[]) {
	const from = (table: string) => {
		const filters: [string, unknown][] = [];
		let pendingUpdate: Record<string, unknown> | null = null;
		const matching = () =>
			table === "payment_subscriptions" ? rows.filter((r) => filters.every(([c, v]) => (r as never)[c] === v)) : [];
		const chain: Record<string, unknown> = {
			select: () => chain,
			order: () => chain,
			limit: () => chain,
			is: () => chain,
			in: () => chain,
			neq: () => chain,
			single: async () => ({ data: null, error: null }),
			insert: async () => ({ error: null }),
			eq: (c: string, v: unknown) => {
				filters.push([c, v]);
				return chain;
			},
			update: (row: Record<string, unknown>) => {
				pendingUpdate = row;
				return chain;
			},
			upsert: async (row: PaymentSubscriptionRow) => {
				if (table !== "payment_subscriptions") return { error: null };
				const i = rows.findIndex((r) => r.id === row.id);
				if (i >= 0) rows[i] = { ...rows[i], ...row };
				else rows.push(row);
				return { error: null };
			},
			maybeSingle: async () => ({ data: matching()[0] ?? null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: a thenable stands in for the query builder.
			then: (resolve: (v: unknown) => unknown) => {
				if (pendingUpdate) for (const r of matching()) Object.assign(r, pendingUpdate);
				return Promise.resolve({ data: matching(), error: null }).then(resolve);
			},
		};
		return chain;
	};
	return { from, rpc: async () => ({ data: null, error: null }) } as never;
}

test("a prepaid month extends a running one, and starts afresh once it has ended", async () => {
	const rows: PaymentSubscriptionRow[] = [];
	const db = fakeDb(rows);
	const pay = (paidAt: string, newId: string) =>
		reportPrepaidPeriod(db, { provider: "agentcash", userId: "u1", productId: STARTER_PRODUCT_ID, amount: 20, paidAt, newId });
	const first = await pay("2026-11-01T00:00:00.000Z", "a");
	assert.equal(first.id, "a");
	assert.equal(first.current_period_end, "2026-12-01T00:00:00.000Z");
	assert.equal(first.auto_renews, false);
	// Paid again mid-month: a month on from where it ends, same row.
	const second = await pay("2026-11-15T00:00:00.000Z", "b");
	assert.equal(second.id, "a");
	assert.equal(second.current_period_end, "2027-01-01T00:00:00.000Z");
	assert.equal(second.started_at, "2026-11-01T00:00:00.000Z");
	// Paid after it ran out: a new period from the payment.
	const third = await pay("2027-03-10T00:00:00.000Z", "c");
	assert.equal(third.id, "c");
	assert.equal(third.current_period_end, "2027-04-10T00:00:00.000Z");
});

test("the wallet signs what x402 asks, in eth_signTypedData_v4's shape", () => {
	const domain = { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: "0xabc" };
	assert.deepEqual(
		eip712DomainType(domain).map((f) => f.name),
		["name", "version", "chainId", "verifyingContract"],
	);
	const json = JSON.parse(
		typedDataJson({ domain, types: { T: [] }, primaryType: "T", message: { value: 97000000n, nonce: "0x1" } }),
	);
	assert.equal(json.message.value, "97000000");
	assert.deepEqual(Object.keys(json.types), ["EIP712Domain", "T"]);
	assert.equal(evmChainHex("eip155:8453"), "0x2105");
	assert.equal(evmChainHex("eip155:84532"), "0x14a34");
	assert.equal(evmChainHex("solana:mainnet"), null);
	assert.equal(evmChainHex(undefined), null);
});

test("core payments never name a method; methods report through core", () => {
	for (const p of [
		"lib/payments/index.ts",
		"lib/payments/status.ts",
		"lib/payments/catalog.ts",
		"lib/plan/memberships.ts",
		"lib/plan/entitlements.ts",
		"components/checkout-host.tsx",
		"components/billing-panel.tsx",
	]) {
		const code = read(p).replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "");
		assert.ok(!/paypal|stripe|agentcash/i.test(code.replace(/"payment_[a-z_]+"/g, "")), `${p} names a payment method`);
	}
	// Each method writes nothing itself: no payment table outside lib/payments.
	for (const p of [
		"integrations/paypal/events.ts",
		"integrations/paypal/orders.ts",
		"integrations/agentcash/checkout-routes.ts",
		...["orders-capture", "subscriptions-confirm", "webhook"].map((r) => `integrations/paypal/routes/${r}.ts`),
	]) {
		assert.doesNotMatch(read(p), /from\("payment_(subscriptions|orders|events)"\)/, p);
	}
	// Every method has a checkout button, and nothing else does.
	const buttons = read("components/checkout-methods.tsx");
	for (const m of ALL_PAYMENT_METHODS) assert.match(buttons, new RegExp(`(\\b${m.id}|"${m.id}"): `), m.id);
	// The USDC checkout records nothing until the payment has settled.
	const checkout = read("integrations/agentcash/checkout-routes.ts");
	const handler = checkout.slice(checkout.indexOf(".handler("));
	assert.doesNotMatch(handler, /reportOrder|reportPrepaidPeriod/);
	assert.ok(checkout.indexOf("afterSettle") < checkout.indexOf("reportOrder("));
});
