/**
 * When a plan source (PayPal rows, legacy product ids) cannot be read, syncing
 * entitlements must not downgrade the account: sign-in syncs, so one failed
 * read would write has_upgraded=false and the free storage cap on a payer.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { syncUserEntitlements } from "../lib/plan/entitlements";

type Result = { data: unknown; error: { message: string } | null };

/** Every query resolves to `results[table]` (default empty); writes to users / user_entitlements are recorded. */
function fakeSupabase(results: Record<string, Result>) {
	const writes: { table: string; op: string }[] = [];
	const builder = (table: string): unknown =>
		new Proxy(
			{},
			{
				get(_t, prop) {
					if (prop === "then")
						return (ok: (v: unknown) => void) => ok(results[table] ?? { data: null, error: null });
					return () => {
						if (
							(prop === "update" || prop === "upsert" || prop === "insert") &&
							(table === "users" || table === "user_entitlements")
						)
							writes.push({ table, op: String(prop) });
						return builder(table);
					};
				},
			},
		);
	return { supabase: { from: (t: string) => builder(t) } as unknown as SupabaseClient, writes };
}

const failed: Result = { data: null, error: { message: "canceling statement due to statement timeout" } };
const storedPaid: Result = { data: { has_upgraded: true }, error: null };
const storedFree: Result = { data: { has_upgraded: false }, error: null };

const sync = (supabase: SupabaseClient) =>
	syncUserEntitlements(supabase, { internalUserId: "user-1", skipTeamCascade: true });

test("PayPal unreadable: a paid stored row is left alone", async () => {
	const { supabase, writes } = fakeSupabase({ payment_subscriptions: failed, users: storedPaid });
	await sync(supabase);
	assert.deepEqual(writes, []);
});

test("legacy plans unreadable: a paid stored row is left alone", async () => {
	const { supabase, writes } = fakeSupabase({ user_entitlements: failed, users: storedPaid });
	await sync(supabase);
	assert.deepEqual(writes, []);
});

test("unreadable and derived free: nothing is written, even over a free row", async () => {
	const { supabase, writes } = fakeSupabase({ payment_orders: failed, users: storedFree });
	const result = await sync(supabase);
	assert.equal(result.hasUpgraded, false);
	assert.deepEqual(writes, []);
});

test("everything readable and no plan: the free result is written", async () => {
	const { supabase, writes } = fakeSupabase({ users: storedPaid });
	const result = await sync(supabase);
	assert.equal(result.hasUpgraded, false);
	assert.ok(writes.length > 0);
});
