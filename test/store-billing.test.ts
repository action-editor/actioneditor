/**
 * A site that passes its search store's cost on to users
 * (lib/store-billing): what a request's use costs an account, who is held
 * back, when a credit is drawn, and what a paid order adds. No network, no
 * database.
 *
 *   pnpm exec tsx --test test/store-billing.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkProductShape, storageDollarsInput } from "../lib/access/types";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { storeAccountKey, withStoreAccount } from "../lib/source/store/account";
import { countStoreUse, flushStoreUse, gatheredStoreUse, gatherStoreUse, refuseUserStore, USER_STORE_REFUSAL, type UserBillingDeps, userBillingOf, userCharge } from "../lib/store-billing/users";
import { DEFAULT_STORE_RATES as R, keepingCharge, queryCharge, writeCharge } from "../lib/store-hosting/pricing";
import { fakeTables } from "./helpers/fake-tables";

const HOUR = 3_600_000;
const ana = storeAccountKey("ana");
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b)), `${a} ≈ ${b}`);

/** A site's billing over tables in memory; `store_user_charge` and `store_user_add` as the SQL does them. */
function world(opts: { on?: boolean; creditMicros?: number; credits?: number; row?: Record<string, unknown> | null } = {}) {
	const db = fakeTables({
		store_user_accounts: opts.row === null ? [] : [{ account_key: ana, user_id: "ana", balance_micros: 0, stored_bytes: 0, measured_at: new Date(1_000).toISOString(), dirty: false, storage_charged_at: new Date(1_000).toISOString(), ...opts.row }],
		store_user_usage: [],
		store_user_ledger: [],
	});
	const charges: Array<Record<string, unknown>> = [];
	let credits = opts.credits ?? 0;
	const client = {
		from: (t: string) => db.client.from(t),
		rpc: async (fn: string, args: Record<string, unknown>) => {
			const account = db.tables.store_user_accounts.find((r) => r.account_key === args.p_account);
			if (!account) return { data: null, error: null };
			if (fn === "store_user_charge") {
				charges.push(args);
				account.balance_micros = Number(account.balance_micros) - Number(args.p_micros);
				if (args.p_storage_to) account.storage_charged_at = args.p_storage_to;
				return { data: account.balance_micros, error: null };
			}
			if (fn === "store_user_add") {
				if (args.p_ref && db.tables.store_user_ledger.some((l) => l.ref === args.p_ref)) return { data: null, error: null };
				db.tables.store_user_ledger.push({ account_key: args.p_account, kind: args.p_kind, micros: args.p_micros, ref: args.p_ref });
				account.balance_micros = Number(account.balance_micros) + Number(args.p_micros);
				return { data: account.balance_micros, error: null };
			}
			throw new Error(fn);
		},
	};
	let measured = 0;
	const deps: UserBillingDeps = {
		// biome-ignore lint/suspicious/noExplicitAny: stands in for SupabaseClient
		db: () => client as any,
		billing: () => ({ on: opts.on ?? true, rates: R, creditMicros: opts.creditMicros ?? 0 }),
		measure: async () => {
			measured += 1;
			return 300 * R.storedBytesPerHour;
		},
		hasCredit: async () => credits > 0,
		takeCredit: async () => {
			if (credits <= 0) return false;
			credits -= 1;
			return true;
		},
		now: () => 2_000,
	};
	return { db, deps, charges, account: () => db.tables.store_user_accounts[0], creditsLeft: () => credits, measured: () => measured };
}

test("the owner's choices: who pays, the prices for users, and what a credit is worth", () => {
	assert.equal(SITE_SETTING_DEFAULTS.storeBilling, "site");
	assert.equal(SITE_SETTING_DEFAULTS.storeCreditMicros, 0);
	assert.equal(parseSiteSetting("storeBilling", "users"), "users");
	assert.equal(parseSiteSetting("storeBilling", "everyone"), undefined);
	assert.equal(parseSiteSetting("storeCreditMicros", 250_000), 250_000);
	assert.equal(parseSiteSetting("storeCreditMicros", -1), undefined);
	assert.deepEqual(parseSiteSetting("storeUserRates", { indexedHourMicros: 300_000 }), { indexedHourMicros: 300_000 });
	assert.equal(parseSiteSetting("storeUserRates", { indexedHourMicros: "x" }), undefined);
	assert.deepEqual(userBillingOf({}), { on: false, rates: R, creditMicros: 0 });
	const set = userBillingOf({ storeBilling: "users", storeUserRates: { indexedHourMicros: 300_000, freeKeptHours: 2 }, storeCreditMicros: 250_000 });
	assert.equal(set.on, true);
	assert.equal(set.rates.indexedHourMicros, 300_000, "the owner's markup");
	assert.equal(set.rates.freeKeptHours, 2);
	assert.equal(set.rates.keptHourMonthMicros, R.keptHourMonthMicros);
	assert.equal(set.creditMicros, 250_000);
});

test("one request's use: a write by its bytes, each search by what the account keeps, keeping by the time since it was charged", () => {
	const kept = 300 * R.storedBytesPerHour;
	const past = R.freeSearchesPerMonth * R.requestsPerSearch;
	const row = { storedBytes: kept, queries: past, storageChargedAt: 2_000 - 30 * 60_000 };
	const quick = userCharge(row, { writtenBytes: 5_000_000, writes: 2, queries: 3 }, R, 2_000);
	near(quick.micros, writeCharge(5_000_000, kept, R).micros + 3 * queryCharge(kept, past, R));
	assert.equal(quick.storage, null, "keeping is not charged within the hour");
	const later = userCharge({ ...row, storageChargedAt: 2_000 - 5 * HOUR }, { writtenBytes: 0, writes: 0, queries: 0 }, R, 2_000);
	near(later.micros, keepingCharge(kept, 5 * HOUR, R).micros);
	assert.deepEqual(later.storage, { from: 2_000 - 5 * HOUR, to: 2_000 });
	// The free searches end part-way through a request: only those past them cost.
	const edge = userCharge({ storedBytes: kept, queries: past - 2, storageChargedAt: 2_000 }, { writtenBytes: 0, writes: 0, queries: 5 }, R, 2_000);
	near(edge.micros, 3 * queryCharge(kept, past, R));
	// Within the free hours, indexing and keeping cost nothing.
	const small = userCharge({ storedBytes: 2 * R.storedBytesPerHour, queries: 0, storageChargedAt: 2_000 - 5 * HOUR }, { writtenBytes: 5_000_000, writes: 1, queries: 0 }, R, 2_000);
	assert.equal(small.micros, 0);
});

test("a person past what is free with nothing left is held back; within it, with a balance, or with a credit to draw, they are not", async () => {
	const big = { stored_bytes: 300 * R.storedBytesPerHour };
	const who = { account: ana, userId: "ana" };
	assert.equal(await refuseUserStore(who, "write", world({ row: big }).deps), USER_STORE_REFUSAL);
	assert.equal(await refuseUserStore(who, "read", world({ row: big }).deps), null, "the month's free searches are left");
	assert.equal(await refuseUserStore(who, "write", world({ row: { ...big, balance_micros: 5 } }).deps), null);
	assert.equal(await refuseUserStore(who, "write", world({ row: { stored_bytes: 0 } }).deps), null);
	assert.equal(await refuseUserStore(who, "write", world({ row: big, creditMicros: 250_000, credits: 1 }).deps), null);
	assert.equal(await refuseUserStore(who, "write", world({ row: big, creditMicros: 250_000, credits: 0 }).deps), USER_STORE_REFUSAL);
	assert.equal(await refuseUserStore(who, "write", world({ row: big, creditMicros: 0, credits: 9 }).deps), USER_STORE_REFUSAL, "credits are not taken unless the owner set their worth");
	// The site pays: nobody is asked.
	assert.equal(await refuseUserStore(who, "write", world({ row: big, on: false }).deps), null);
	// Someone never seen is given their row and let through.
	const fresh = world({ row: null });
	assert.equal(await refuseUserStore(who, "write", fresh.deps), null);
	assert.equal(fresh.db.tables.store_user_accounts[0].user_id, "ana");
	// A database that does not answer never takes search away.
	const broken = world({ row: big });
	broken.deps.db = () => {
		throw new Error("down");
	};
	assert.equal(await refuseUserStore(who, "read", broken.deps), null);
});

test("a request's use is gathered and charged once at its end, and a credit is drawn when the balance runs out", async () => {
	const past = R.freeSearchesPerMonth * R.requestsPerSearch;
	const w = world({ row: { stored_bytes: 300 * R.storedBytesPerHour, balance_micros: 10 }, creditMicros: 250_000, credits: 3 });
	w.db.tables.store_user_usage.push({ account_key: ana, month: "1970-01-01", queries: past });
	await gatherStoreUse(async () => {
		await withStoreAccount("ana", async () => {
			countStoreUse({ account: ana, userId: "ana", kind: "write", bytes: 20_000_000 }, w.deps);
			countStoreUse({ account: ana, userId: "ana", kind: "query", bytes: 100 }, w.deps);
			countStoreUse({ account: ana, userId: "ana", kind: "query", bytes: 100 }, w.deps);
			countStoreUse({ account: ana, userId: "ana", kind: "delete", bytes: 100 }, w.deps);
		});
		assert.equal(w.charges.length, 0, "nothing is charged until the request ends");
		await flushStoreUse(gatheredStoreUse(), w.deps);
	});
	assert.equal(w.charges.length, 1);
	assert.equal(w.charges[0].p_writes, 1);
	assert.equal(w.charges[0].p_queries, 2);
	const cost = writeCharge(20_000_000, 300 * R.storedBytesPerHour, R).micros + 2 * queryCharge(300 * R.storedBytesPerHour, past, R);
	near(Number(w.charges[0].p_micros), cost);
	// 10 micros could not cover it: one credit was drawn, and one was enough.
	assert.equal(w.creditsLeft(), 2);
	near(Number(w.account().balance_micros), 10 - cost + 250_000);
	assert.deepEqual(
		w.db.tables.store_user_ledger.map((l) => [l.kind, l.micros]),
		[["credits", 250_000]],
	);
	// Outside a request (a script) nothing is gathered; with the site paying nothing is counted.
	countStoreUse({ account: ana, userId: "ana", kind: "query", bytes: 1 }, w.deps);
	const off = world({ on: false });
	await gatherStoreUse(async () => {
		countStoreUse({ account: ana, userId: "ana", kind: "query", bytes: 1 }, off.deps);
		await flushStoreUse(gatheredStoreUse(), off.deps);
	});
	assert.equal(off.charges.length, 0);
});

test("what an account keeps is measured when it searches on an old measure, and before keeping is charged after writes", async () => {
	const old = { measured_at: new Date(2_000 - 7 * HOUR).toISOString(), storage_charged_at: new Date(2_000).toISOString() };
	const w = world({ row: { ...old, balance_micros: 1_000_000 } });
	await gatherStoreUse(async () => {
		countStoreUse({ account: ana, userId: "ana", kind: "query", bytes: 1 }, w.deps);
		await flushStoreUse(gatheredStoreUse(), w.deps);
	});
	assert.equal(w.measured(), 1);
	assert.equal(w.account().stored_bytes, 300 * R.storedBytesPerHour);
	// A fresh measure and nothing written since: not measured again.
	const fresh = world({ row: { balance_micros: 1_000_000, measured_at: new Date(1_999).toISOString(), storage_charged_at: new Date(2_000 - 2 * HOUR).toISOString() } });
	await gatherStoreUse(async () => {
		countStoreUse({ account: ana, userId: "ana", kind: "query", bytes: 1 }, fresh.deps);
		await flushStoreUse(gatheredStoreUse(), fresh.deps);
	});
	assert.equal(fresh.measured(), 0);
	assert.ok(fresh.charges[0].p_storage_to, "keeping was charged: two hours had passed");
});

test("a product may add search storage, paid once, and the store asks and reports through one place", () => {
	assert.equal(storageDollarsInput("12.50"), 12.5);
	assert.equal(storageDollarsInput(0), 0);
	for (const bad of ["-1", "10001", "1.005", "x", ""]) assert.throws(() => storageDollarsInput(bad), /Search storage/, bad);
	checkProductShape({ unlocks: [], cloud_credits: 0, billing: "one_time", storage: 5 });
	assert.throws(() => checkProductShape({ unlocks: [], cloud_credits: 0, billing: "monthly", storage: 5 }), /paid once/);
	assert.throws(() => checkProductShape({ unlocks: [], cloud_credits: 0, billing: "one_time", storage: 0 }), /unlocks/);
	const store = readFileSync("lib/source/store/turbopuffer.ts", "utf8");
	assert.match(store, /if \(counting\?\.refuse && who\.userId && !removal\)/, "only a person's own work is held back, and never a removal");
	assert.match(store, /counting\.used\(\{ \.\.\.who, kind:/);
	const orders = readFileSync("lib/payments/index.ts", "utf8");
	assert.match(orders, /await applyStorageOrder\(supabase, \{[\s\S]{0,300}paid: report\.status === "paid" && !reversedNow,\s+reversed: report\.status === "paid" && reversedNow,/);
	const hook = readFileSync("lib/store-billing/orders.ts", "utf8");
	assert.match(hook, /ref: `account:\$\{ref\}`/);
	assert.match(hook, /ref: `site:\$\{ref\}`/);
	assert.match(readFileSync("src/server.ts", "utf8"), /installStoreBilling\(\);/);
});

test("a search is charged though the keeping clock holds microseconds", () => {
	// Found live 2026-12-23: the clock (default now(), microseconds) never equalled the milliseconds sent, and a miss set the whole charge to 0.
	const kept = 300 * R.storedBytesPerHour;
	const past = R.freeSearchesPerMonth * R.requestsPerSearch;
	const due = userCharge({ storedBytes: kept, queries: past, storageChargedAt: 2_000 - 5 * HOUR }, { writtenBytes: 0, writes: 0, queries: 3 }, R, 2_000);
	near(due.keepingMicros, keepingCharge(kept, 5 * HOUR, R).micros);
	near(due.micros - due.keepingMicros, 3 * queryCharge(kept, past, R));
	const quick = userCharge({ storedBytes: kept, queries: past, storageChargedAt: 2_000 }, { writtenBytes: 0, writes: 0, queries: 3 }, R, 2_000);
	assert.equal(quick.keepingMicros, 0);
	const sql = readFileSync("supabase/migrations/20261223110000_store_charge_keeping_clock.sql", "utf8");
	for (const fn of ["store_user_charge", "store_site_charge"]) {
		const body = sql.slice(sql.indexOf(`create or replace function public.${fn}(`));
		assert.match(body, /date_trunc\('milliseconds', storage_charged_at\) = date_trunc\('milliseconds', p_storage_from\)/, `${fn} compares the clock to the millisecond`);
		assert.match(body, /p_micros := greatest\(0, p_micros - coalesce\(p_keeping_micros, 0\)\);/, `${fn} leaves out only the keeping`);
		assert.doesNotMatch(body.slice(0, body.indexOf("$$;")), /p_micros := 0;/);
	}
	assert.match(readFileSync("lib/store-billing/users.ts", "utf8"), /p_keeping_micros: Number\(charge\.keepingMicros\.toFixed\(4\)\)/);
	assert.match(readFileSync("lib/store-hosting/data.ts", "utf8"), /p_keeping_micros: Number\(\(c\.keepingMicros \?\? 0\)\.toFixed\(4\)\)/);
});
