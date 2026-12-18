import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeHostSession, hostMonthStartMs } from "../integrations/hosts/session";
import { createMemoryHostStore } from "../integrations/hosts/store";
import {
	createMemoryHostUsageStore,
	createSupabaseHostUsageStore,
	readHostUsage,
	HostUsageUnavailableError,
	hostUsageReader,
} from "../integrations/hosts/usage";

const SITE = "11111111-1111-4111-8111-111111111111";
const OTHER_SITE = "22222222-2222-4222-8222-222222222222";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW_MS = Date.parse("2026-11-17T12:00:00Z");
const MONTH_START = Date.UTC(2026, 10, 1);

async function seeded() {
	const store = createMemoryHostUsageStore();
	const row = (connectionId: string, hostUserId: string, credits: number, createdAt: number) =>
		store.insert({ connectionId, hostUserId, billingUserId: OWNER, tool: "source_transcribe", credits, jobId: null, createdAt });
	await row(SITE, "7", 1, MONTH_START); // first instant of the month: counts
	await row(SITE, "7", 2, NOW_MS);
	await row(SITE, "7", 100, MONTH_START - 1); // last instant of October: does not
	await row(SITE, "8", 40, NOW_MS); // another WordPress user
	await row(OTHER_SITE, "7", 50, NOW_MS); // the same WordPress id on another site
	return store;
}

test("usage sums by site + WordPress user from the UTC month start", async () => {
	const store = await seeded();
	assert.equal(hostMonthStartMs(NOW_MS), MONTH_START);
	assert.equal(await readHostUsage({ connectionId: SITE, hostUserId: "7", since: MONTH_START }, { store }), 3);
	assert.equal(await readHostUsage({ connectionId: SITE, hostUserId: "8", since: MONTH_START }, { store }), 40);
	assert.equal(await readHostUsage({ connectionId: OTHER_SITE, hostUserId: "7", since: MONTH_START }, { store }), 50);
	assert.equal(await readHostUsage({ connectionId: SITE, hostUserId: "9", since: MONTH_START }, { store }), 0);
	// December: November's rows no longer count.
	const dec = hostMonthStartMs(Date.parse("2026-12-01T00:00:00Z"));
	assert.equal(await readHostUsage({ connectionId: SITE, hostUserId: "7", since: dec }, { store }), 0);
});

test("the session summary reports the role's remaining credit from the ledger", async () => {
	const usage = await seeded();
	const store = createMemoryHostStore();
	store.connections.set(SITE, {
		id: SITE,
		hostAppId: "wordpress",
		externalId: "https://blog.example.com",
		name: null,
		publicKey: "pk",
		ownerUserId: OWNER,
		accountMode: "site",
		rolePolicy: { author: { monthlyCredits: 5 } },
		createdAt: 0,
		updatedAt: 0,
		revokedAt: null,
		verifiedAt: NOW_MS - 1000,
		siteBilling: true,
		meta: {},
	});
	const summary = await summarizeHostSession(
		{ hostAppId: "wordpress", connectionId: SITE, hostUserId: "7", role: "author", caps: [], billingUserId: OWNER, tier: "site", expiresAt: NOW_MS + 1 },
		{ store, readUsage: hostUsageReader(usage), nowMs: NOW_MS },
	);
	assert.equal(summary?.creditsUsedThisMonth, 3);
	assert.equal(summary?.creditsRemaining, 2);
});

/** A supabase-js stand-in for the ledger's read: every query's page answers `answer`. */
function fakeDb(answer: { data: unknown; error: { code?: string; message: string } | null }) {
	const q: Record<string, unknown> = {};
	for (const m of ["select", "eq", "gte", "order"]) q[m] = () => q;
	q.range = async () => answer;
	return { from: () => q } as never;
}

test("Supabase ledger: a missing table is reported as missing (the session route falls back to the stub)", async () => {
	for (const code of ["42P01", "PGRST205"]) {
		const store = createSupabaseHostUsageStore(fakeDb({ data: null, error: { code, message: "relation does not exist" } }));
		await assert.rejects(
			() => readHostUsage({ connectionId: SITE, hostUserId: "7", since: MONTH_START }, { store }),
			(e: unknown) => e instanceof HostUsageUnavailableError && e.missing === true,
		);
	}
	const outage = createSupabaseHostUsageStore(fakeDb({ data: null, error: { code: "57014", message: "timeout" } }));
	await assert.rejects(
		() => readHostUsage({ connectionId: SITE, hostUserId: "7", since: MONTH_START }, { store: outage }),
		(e: unknown) => e instanceof HostUsageUnavailableError && e.missing === false,
	);
});

test("Supabase ledger: sums numeric strings and skips a non-uuid site without a query", async () => {
	const store = createSupabaseHostUsageStore(fakeDb({ data: [{ credits: "1.5" }, { credits: 2 }, { credits: null }], error: null }));
	assert.equal(await readHostUsage({ connectionId: SITE, hostUserId: "7", since: MONTH_START }, { store }), 3.5);
	const never = createSupabaseHostUsageStore({
		from() {
			throw new Error("queried");
		},
	} as never);
	assert.equal(await readHostUsage({ connectionId: "not-a-uuid", hostUserId: "7", since: MONTH_START }, { store: never }), 0);
});
