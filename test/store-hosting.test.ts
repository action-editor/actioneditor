/**
 * The hosted search store (lib/store-hosting): what it charges, whose
 * namespaces a site reaches, what the gateway passes on and refuses, and how
 * an install with a hosted key reaches it (lib/source/store/endpoint.ts).
 * No network, no database.
 *
 *   pnpm exec tsx --test test/store-hosting.test.ts
 */

import { ns } from "./helpers/store-account";
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedStorePausedUntil, resumeHostedStore, storeEndpoint, storeKeyed } from "../lib/source/store/endpoint";
import { sourceStoreWriteOn, storeRequest } from "../lib/source/store/turbopuffer";
import { forgetGatewaySites, type GatewayCharge, type GatewayData, gatewayCall, handleStoreGateway, KEEPING_CHARGE_EVERY_MS } from "../lib/store-hosting/gateway";
import { billedWriteBytes, DEFAULT_STORE_RATES as R, keepingCharge, queryCharge, readStoreRates, storeAllowed, usageMonth, writeCharge } from "../lib/store-hosting/pricing";
import { namespaceAccount, newStoreSiteKey, type StoreSite, siteNamespace, siteNamespacePrefix, storeSiteKeyOf } from "../lib/store-hosting/sites";

const HOUR = 3_600_000;
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} ≈ ${b}`);

test("a write is billed as turbopuffer bills it", () => {
	assert.equal(billedWriteBytes(0), 0);
	assert.equal(billedWriteBytes(1_000), 10_000, "10 KB at least");
	assert.equal(billedWriteBytes(128_000), Math.round(128_000 * (1 - 0.2 * (Math.log10(128) - 1))));
	assert.equal(billedWriteBytes(6_000_000), 3_000_000, "half off from about 3.2 MB");
});

test("the three meters at the default prices", () => {
	const hour = R.storedBytesPerHour;
	// Indexing: an hour's worth of billed bytes is $0.10, free while the site keeps under 10 hours.
	const big = 100 * hour;
	near(writeCharge(20_000_000, big, R).micros, 100_000, 1e-9);
	assert.equal(writeCharge(20_000_000, 5 * hour, R).micros, 0);
	// Keeping: 100 hours for a month is 90 billable hours at $0.015.
	near(keepingCharge(big, 730 * HOUR, R).micros, 90 * 15_000);
	assert.equal(keepingCharge(5 * hour, 730 * HOUR, R).micros, 0);
	// Searching: 1,000 searches over 500 hours is $0.50; over 10 hours, the $0.05 floor.
	const past = R.freeSearchesPerMonth * R.requestsPerSearch;
	near(queryCharge(500 * hour, past, R) * R.requestsPerSearch * 1000, 500_000);
	near(queryCharge(10 * hour, past, R) * R.requestsPerSearch * 1000, 50_000);
	// The month's first 100 searches are free.
	assert.equal(queryCharge(500 * hour, past - 1, R), 0);
});

test("past what is free, a site needs a balance", () => {
	const hour = R.storedBytesPerHour;
	const past = R.freeSearchesPerMonth * R.requestsPerSearch;
	assert.equal(storeAllowed("write", { balanceMicros: 0, storedBytes: 5 * hour, queriesThisMonth: 0 }, R), true);
	assert.equal(storeAllowed("write", { balanceMicros: 0, storedBytes: 25 * hour, queriesThisMonth: 0 }, R), false);
	assert.equal(storeAllowed("write", { balanceMicros: 1, storedBytes: 25 * hour, queriesThisMonth: 0 }, R), true);
	assert.equal(storeAllowed("read", { balanceMicros: 0, storedBytes: 25 * hour, queriesThisMonth: 10 }, R), true);
	assert.equal(storeAllowed("read", { balanceMicros: -3, storedBytes: 0, queriesThisMonth: past }, R), false);
});

test("saved rates keep their defaults where a number is missing or senseless", () => {
	assert.deepEqual(readStoreRates(null), R);
	const read = readStoreRates({ indexedHourMicros: 0, keptHourMonthMicros: 30_000, storedBytesPerHour: 0, requestsPerSearch: "x", freeKeptHours: -1 });
	assert.equal(read.indexedHourMicros, 0, "a price may be nothing");
	assert.equal(read.keptHourMonthMicros, 30_000);
	assert.equal(read.storedBytesPerHour, R.storedBytesPerHour, "a size may not");
	assert.equal(read.requestsPerSearch, R.requestsPerSearch);
	assert.equal(read.freeKeptHours, R.freeKeptHours);
	assert.equal(usageMonth(Date.UTC(2026, 11, 22, 23, 59)), "2026-12-01");
});

test("a site reaches only namespaces under its own prefix", () => {
	const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
	assert.equal(siteNamespacePrefix(id), "h0f8fad5bd9cb469fa16570867728950e-");
	assert.equal(siteNamespace(id, "source-text-v1"), "h0f8fad5bd9cb469fa16570867728950e-source-text-v1");
	for (const bad of ["", "../x", "a/b", "A", "x".repeat(65), "-lead", "a b", "a?prefix=", "h0f8fad5b%2F"]) assert.equal(siteNamespace(id, bad), null, bad);
	const made = newStoreSiteKey();
	assert.match(made.key, /^aest_[0-9a-f]{64}$/);
	assert.ok(!made.hash.includes(made.key.slice(5, 20)));
	assert.equal(storeSiteKeyOf(new Headers({ authorization: `Bearer ${made.key}` })), made.key);
	assert.equal(storeSiteKeyOf(new Headers({ authorization: "Bearer tpuf_something" })), null);
	assert.equal(storeSiteKeyOf(new Headers()), null);
});

test("the gateway takes the store's three calls and nothing else", () => {
	assert.deepEqual(gatewayCall("POST", ["v2", "namespaces", "n"]), { kind: "write", namespace: "n", rest: "" });
	assert.deepEqual(gatewayCall("DELETE", ["v2", "namespaces", "n"]), { kind: "delete", namespace: "n", rest: "" });
	assert.deepEqual(gatewayCall("POST", ["v2", "namespaces", "n", "query"]), { kind: "query", namespace: "n", rest: "/query" });
	assert.deepEqual(gatewayCall("GET", ["v2", "namespaces", "n", "metadata"]), { kind: "metadata", namespace: "n", rest: "/metadata" });
	assert.deepEqual(gatewayCall("GET", ["status"]), { kind: "status" });
	for (const [m, p] of [
		["GET", ["v1", "namespaces"]],
		["GET", ["v2", "namespaces"]],
		["PATCH", ["v2", "namespaces", "n", "metadata"]],
		["POST", ["v2", "namespaces", "n", "query", "x"]],
		["POST", ["v2", "namespaces", "n", "explain_query"]],
		["POST", ["status"]],
	] as const) {
		assert.equal(gatewayCall(m, p), null, `${m} ${p.join("/")}`);
	}
});

const SITE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
function world(over: Partial<StoreSite> = {}, queries = 0) {
	const key = newStoreSiteKey().key;
	const site: StoreSite = {
		id: SITE_ID,
		name: "Other site",
		origin: "https://other.example",
		ownerUserId: null,
		keyPrefix: key.slice(0, 11),
		balanceMicros: 1_000_000,
		storedBytes: 100 * R.storedBytesPerHour,
		storedAt: 1_000,
		storageChargedAt: 1_000,
		createdAt: "",
		revokedAt: null,
		...over,
	};
	const charges: GatewayCharge[] = [];
	/** What each account keeps, as the database has it; the accounts measured; those written to since. */
	const accounts = new Map<string, number>();
	const measured: string[] = [];
	const dirty = new Set<string>();
	const sent: Array<{ url: string; auth: string; method: string; body?: string }> = [];
	const data: GatewayData = {
		siteForKey: async (k) => (k === key ? { ...site } : null),
		queriesIn: async () => queries,
		charge: async (c) => {
			charges.push(c);
			site.balanceMicros -= c.micros;
			return site.balanceMicros;
		},
		setStored: async () => {},
		accountStored: async (_site, account) => (accounts.has(account) ? { bytes: accounts.get(account) as number, at: 1_999, dirty: false } : null),
		setAccountStored: async (_site, account, bytes) => {
			accounts.set(account, bytes);
			measured.push(account);
			return [...accounts.values()].reduce((a, b) => a + b, 0);
		},
		markAccountDirty: async (_site, account) => void dirty.add(account),
		dirtyAccounts: async () => [...dirty],
	};
	let status = 200;
	/** Sizes turbopuffer reports, by full namespace name; null: metadata answers as any other call. */
	let sizes: Record<string, number> | null = null;
	const doFetch = (async (url: string | URL | Request, init?: RequestInit) => {
		sent.push({ url: String(url), auth: String((init?.headers as Record<string, string>)?.Authorization), method: String(init?.method), body: init?.body as string | undefined });
		if (String(url).endsWith("/metadata") && sizes) {
			const name = String(url).split("/namespaces/")[1].replace("/metadata", "");
			return name in sizes ? Response.json({ approx_logical_bytes: sizes[name] }) : new Response("{}", { status: 404 });
		}
		return new Response(JSON.stringify({ rows: [] }), { status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	const ask = (method: string, path: string[], opts: { body?: string; key?: string | null; on?: boolean; env?: Record<string, string> } = {}) =>
		handleStoreGateway(
			new Request("https://home.example/api/store-gateway/x", { method, headers: opts.key === null ? {} : { authorization: `Bearer ${opts.key ?? key}` }, body: opts.body }),
			path,
			{ data, hosting: { on: opts.on ?? true, rates: null }, env: opts.env ?? { TURBOPUFFER_API_KEY: "home-key" }, fetch: doFetch, now: () => 2_000 },
		);
	return { key, site, charges, sent, ask, accounts, measured, dirty, setStatus: (s: number) => (status = s), setSizes: (v: Record<string, number>) => (sizes = v) };
}

test("the gateway is closed until hosting is on and the host has a key, and needs a site key", async () => {
	forgetGatewaySites();
	const w = world();
	assert.equal((await w.ask("POST", ["v2", "namespaces", "n", "query"], { body: "{}", on: false })).status, 404);
	assert.equal((await w.ask("POST", ["v2", "namespaces", "n", "query"], { body: "{}", env: {} })).status, 404);
	assert.equal((await w.ask("POST", ["v2", "namespaces", "n", "query"], { body: "{}", key: null })).status, 401);
	assert.equal((await w.ask("POST", ["v2", "namespaces", "n", "query"], { body: "{}", key: newStoreSiteKey().key })).status, 401);
	assert.equal(w.sent.length, 0, "nothing reached turbopuffer");
});

test("a request is passed on in the site's own namespace with the host's key, and charged", async () => {
	forgetGatewaySites();
	const past = R.freeSearchesPerMonth * R.requestsPerSearch;
	const w = world({}, past);
	const body = JSON.stringify({ rank_by: ["id", "asc"], limit: 1 });
	const res = await w.ask("POST", ["v2", "namespaces", "source-text-v1", "query"], { body });
	assert.equal(res.status, 200);
	assert.deepEqual(w.sent[0], { url: `https://aws-us-east-1.turbopuffer.com/v2/namespaces/h0f8fad5bd9cb469fa16570867728950e-source-text-v1/query`, auth: "Bearer home-key", method: "POST", body });
	assert.equal(w.charges.length, 1);
	assert.equal(w.charges[0].queries, 1);
	near(w.charges[0].micros, queryCharge(w.site.storedBytes + 0, past, R));
	assert.ok(!JSON.stringify(await res.json()).includes("home-key"));
	// A write is charged by its bytes; a refused request is charged nothing.
	const rows = JSON.stringify({ upsert_rows: [{ id: "a", text: "x".repeat(50_000) }] });
	await w.ask("POST", ["v2", "namespaces", "source-text-v1"], { body: rows });
	assert.equal(w.charges[1].writes, 1);
	assert.equal(w.charges[1].writtenBytes, rows.length);
	near(w.charges[1].micros, writeCharge(rows.length, 100 * R.storedBytesPerHour, R).micros);
	w.setStatus(422);
	assert.equal((await w.ask("POST", ["v2", "namespaces", "source-text-v1"], { body: rows })).status, 422);
	assert.equal(w.charges.length, 2);
	// Names that could leave the prefix never reach turbopuffer.
	const before = w.sent.length;
	assert.equal((await w.ask("POST", ["v2", "namespaces", "..", "query"], { body: "{}" })).status, 400);
	assert.equal((await w.ask("GET", ["v1", "namespaces"])).status, 404);
	assert.equal(w.sent.length, before);
});

test("a search is charged on what its own account keeps, measured from that account's namespaces", async () => {
	forgetGatewaySites();
	const past = R.freeSearchesPerMonth * R.requestsPerSearch;
	const big = "a".repeat(24);
	const small = "b".repeat(24);
	assert.equal(namespaceAccount(`a${big}-source-text-v1`), big);
	assert.equal(namespaceAccount("source-text-v1"), null);
	// The site keeps 1,000 hours in all; this account 600 of them, in two of its namespaces.
	const w = world({ storedBytes: 1_000 * R.storedBytesPerHour }, past);
	const prefix = "h0f8fad5bd9cb469fa16570867728950e-";
	w.setSizes({ [`${prefix}a${big}-source-text-v1`]: 200 * R.storedBytesPerHour, [`${prefix}a${big}-source-look-clip-v1`]: 400 * R.storedBytesPerHour });
	await w.ask("POST", ["v2", "namespaces", `a${big}-source-text-v1`, "query"], { body: "{}" });
	assert.deepEqual(w.measured, [big]);
	near(w.charges[0].micros, queryCharge(600 * R.storedBytesPerHour, past, R));
	// An account that keeps nothing yet pays the floor, whatever the site keeps.
	await w.ask("POST", ["v2", "namespaces", `a${small}-source-text-v1`, "query"], { body: "{}" });
	near(w.charges[1].micros, R.searchFloorPerThousandMicros / 1000 / R.requestsPerSearch);
	// Asked again soon, an account is not measured again; a write marks it to be measured before keeping is charged.
	await w.ask("POST", ["v2", "namespaces", `a${big}-source-text-v1`, "query"], { body: "{}" });
	assert.deepEqual(w.measured, [big, small]);
	await w.ask("POST", ["v2", "namespaces", `a${big}-source-text-v1`], { body: JSON.stringify({ upsert_rows: [] }) });
	assert.deepEqual([...w.dirty], [big]);
});

test("a used-up balance refuses with 402, yet records can still be removed", async () => {
	forgetGatewaySites();
	const w = world({ balanceMicros: 0 }, R.freeSearchesPerMonth * R.requestsPerSearch);
	const refused = await w.ask("POST", ["v2", "namespaces", "source-text-v1", "query"], { body: "{}" });
	assert.equal(refused.status, 402);
	assert.equal(((await refused.json()) as { code: string }).code, "store_balance");
	assert.equal((await w.ask("POST", ["v2", "namespaces", "source-text-v1"], { body: "{}" })).status, 402);
	assert.equal(w.sent.length, 0);
	assert.equal((await w.ask("DELETE", ["v2", "namespaces", "source-text-v1"])).status, 200);
});

test("keeping is charged for the time since it last was, once an hour has passed", async () => {
	forgetGatewaySites();
	const w = world({ storageChargedAt: 2_000 - 3 * KEEPING_CHARGE_EVERY_MS, storedAt: 1_999 });
	const res = await w.ask("GET", ["status"]);
	assert.equal(res.status, 200);
	assert.equal(w.charges.length, 1);
	assert.deepEqual(w.charges[0].storage, { from: 2_000 - 3 * KEEPING_CHARGE_EVERY_MS, to: 2_000 });
	near(w.charges[0].micros, keepingCharge(w.site.storedBytes, 3 * KEEPING_CHARGE_EVERY_MS, R).micros);
	const status = (await res.json()) as { kept: { hours: number }; prices: { indexedHourMicros: number }; canWrite: boolean };
	assert.equal(status.kept.hours, 100);
	assert.equal(status.prices.indexedHourMicros, 100_000);
	assert.equal(status.canWrite, true);
	// Asked again at once: nothing more to charge.
	await w.ask("GET", ["status"]);
	assert.equal(w.charges.length, 1);
});

test("an install uses its own key first, a hosted key otherwise, and steps back when the balance is used up", async () => {
	resumeHostedStore();
	assert.equal(storeEndpoint({}), null);
	assert.deepEqual(storeEndpoint({ TURBOPUFFER_API_KEY: "own", SOURCE_STORE_HOSTED_KEY: "aest_x" }), { kind: "own", base: "https://aws-us-east-1.turbopuffer.com", key: "own" });
	assert.equal(storeEndpoint({ TURBOPUFFER_API_KEY: "own", TURBOPUFFER_REGION: "evil.example/x" }), null, "a region is one host name part");
	const hosted = { SOURCE_STORE_HOSTED_KEY: "aest_x", SOURCE_STORE_HOSTED_URL: "https://home.example/anything", SOURCE_STORE_WRITE: "1" };
	assert.deepEqual(storeEndpoint(hosted), { kind: "hosted", base: "https://home.example/api/store-gateway", key: "aest_x" });
	assert.equal(storeEndpoint({ SOURCE_STORE_HOSTED_KEY: "aest_x", SOURCE_STORE_HOSTED_URL: "http://plain.example" }), null, "never over plain http");
	assert.equal(sourceStoreWriteOn(hosted), true);
	const asked: string[] = [];
	const answer = (status: number) =>
		(async (url: string | URL | Request) => {
			asked.push(String(url));
			return new Response(JSON.stringify({ code: "store_balance" }), { status });
		}) as typeof fetch;
	await storeRequest("source-text-v1", "/query", {}, { env: hosted, fetch: answer(200) });
	assert.equal(asked[0], `https://home.example/api/store-gateway/v2/namespaces/${ns("source-text-v1")}/query`);
	await assert.rejects(storeRequest("source-text-v1", "/query", {}, { env: hosted, fetch: answer(402) }), /balance is used up/);
	assert.ok(hostedStorePausedUntil() > Date.now());
	assert.equal(storeKeyed(hosted), false, "for a while it is an install with no store");
	assert.equal(sourceStoreWriteOn(hosted), false);
	assert.equal(storeKeyed({ TURBOPUFFER_API_KEY: "own" }), true, "a key of its own is never paused");
	resumeHostedStore();
	assert.equal(storeKeyed(hosted), true);
});
