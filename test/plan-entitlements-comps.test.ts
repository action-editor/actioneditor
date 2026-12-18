/**
 * Comped accounts (`entitlement_comps`) and HighLevel referrals get their
 * grants through the same sync as a PayPal membership.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

const load = async () => ({
	...(await import("../lib/plan/entitlements")),
});

const GB = 1024 * 1024 * 1024;

/** Tables answer from `rows`; every `users` update and upsert is recorded. */
function fakeSupabase(rows: Record<string, unknown>) {
	const writes: Array<{ table: string; op: string; value: Record<string, unknown> }> = [];
	const builder = (table: string): unknown =>
		new Proxy(
			{},
			{
				get(_t, prop) {
					if (prop === "then")
						return (ok: (v: unknown) => void) => {
							const data = rows[table] ?? null;
							ok({ data: Array.isArray(data) ? data : data, error: null });
						};
					if (prop === "maybeSingle")
						return () => {
							const data = rows[table] ?? null;
							return Promise.resolve({
								data: Array.isArray(data) ? (data[0] ?? null) : data,
								error: null,
							});
						};
					return (arg: unknown) => {
						if (prop === "update" || prop === "upsert")
							writes.push({ table, op: String(prop), value: arg as Record<string, unknown> });
						return builder(table);
					};
				},
			},
		);
	return { supabase: { from: builder } as unknown as SupabaseClient, writes };
}

const sync = async (supabase: SupabaseClient) =>
	(await load()).syncUserEntitlements(supabase, {
		internalUserId: "user-1",
		skipTeamCascade: true,
		dryRun: true,
	});

test("a comped Team email gets Team grants with no paid membership", async () => {
	const { supabase } = fakeSupabase({
		users: { email: "partner@example.com" },
		entitlement_comps: [{ product_id: "prod_lrJQLyejTjhLl" }],
	});
	const e = await sync(supabase);
	assert.equal(e.hasUpgraded, true);
	assert.deepEqual(e.grants.features, ["cloud_compute", "comfy", "team_share"]);
	assert.equal(e.grants.maxHostedSocialAccounts, 20);
	assert.equal(e.tier?.maxSeats, 10);
	assert.ok(e.sources.includes("comp"));
	assert.equal(e.storagePoolOwnerId, "user-1");
});

test("an in-window HighLevel referral gets the Social Media plan", async () => {
	const { supabase } = fakeSupabase({
		users: { email: "agency@example.com" },
		entitlement_comps: [],
		ghl_referrals: {
			subscription_status: "active",
			access_started_at: "2026-10-01T00:00:00Z",
			trial_started_at: null,
			first_paid_at: "2026-10-01T00:00:00Z",
			customer_since: "2026-10-01T00:00:00Z",
			cancelled_at: null,
			is_placeholder: false,
		},
	});
	const e = await sync(supabase);
	assert.equal(e.hasUpgraded, true);
	// Action Editor's features (AI generation since the $20 plan) on the limits it was sold with.
	assert.deepEqual(e.grants.features, ["cloud_compute", "comfy"]);
	assert.equal(e.grants.maxHostedSocialAccounts, null);
	assert.equal(e.maxStorageBytes, 250 * GB);
	assert.ok(e.sources.includes("ghl_referral"));
});

const syncAndWrite = async (supabase: SupabaseClient) =>
	(await load()).syncUserEntitlements(supabase, {
		internalUserId: "user-1",
		skipTeamCascade: true,
	});

test("a free account's comp is written to users and user_entitlements", async () => {
	const { supabase, writes } = fakeSupabase({
		users: { email: "member@example.com", has_upgraded: false },
		entitlement_comps: [{ product_id: "prod_GQm6ACiglnNoq" }],
	});
	await syncAndWrite(supabase);
	const usersWrite = writes.find((w) => w.table === "users");
	assert.equal(usersWrite?.value.has_upgraded, true);
	assert.ok(writes.some((w) => w.table === "user_entitlements"));
});

test("no comp and no referral stays Free", async () => {
	const { supabase } = fakeSupabase({ users: { email: "someone@example.com" } });
	const e = await sync(supabase);
	assert.equal(e.hasUpgraded, false);
	assert.deepEqual(e.grants.features, []);
});

test("a lifetime licence grants what its plan sells, whichever source sold it", async () => {
	const { deriveEntitlements } = await load();
	const license = (plan: string | null, source = "paypal") =>
		({ source, external_key: "lk-1", plan, status: "active", user_id: "user-1" }) as never;

	const editor = deriveEntitlements([], license("lifetime_action_editor"));
	assert.deepEqual(editor.grants.features, ["cloud_compute"]);
	assert.equal(editor.hasUpgraded, true);
	assert.equal(editor.maxStorageBytes, 10 * GB);
	assert.equal(editor.grants.maxHostedSocialAccounts, null);
	assert.equal(editor.grants.maxSeats, 1);
	assert.equal(editor.lifetimePlan?.name, "Action Editor Lifetime");
	assert.deepEqual(editor.lifetimeLicense, { source: "paypal", externalKey: "lk-1" });
	assert.deepEqual(editor.sources, ["lifetime"]);

	// A PayPal one-time order for the same plan grants the same.
	const paid = deriveEntitlements([], license("lifetime_action_editor", "paypal"));
	assert.deepEqual(paid.grants, editor.grants);
	assert.deepEqual(paid.lifetimeLicense, { source: "paypal", externalKey: "lk-1" });

	const team10 = deriveEntitlements([], license("lifetime_team_10"));
	assert.deepEqual(team10.grants.features, ["cloud_compute", "team_share"]);
	assert.equal(team10.grants.maxSeats, 10);
	assert.equal(team10.grants.storagePooled, true);
	// The pool is the plan's 100 GB; the users row keeps the per-user paid cap.
	assert.equal(team10.grants.maxStorageBytes, 100 * GB);
	assert.equal(team10.maxStorageBytes, 10 * GB);
	assert.equal(team10.lifetimePlan?.name, "Team Lifetime, 10 seats");

	// No plan we map: Action Editor Lifetime's grants, and no plan named.
	const unknown = deriveEntitlements([], license(null));
	assert.deepEqual(unknown.grants.features, ["cloud_compute"]);
	assert.equal(unknown.lifetimePlan, null);

	// A stored permanent feature no longer sold (Monetize With Ads' content_rewards) adds nothing.
	assert.deepEqual(deriveEntitlements([], license("lifetime_action_editor"), ["content_rewards" as never]).grants.features, [
		"cloud_compute",
	]);
});

test("a Team Lifetime, 5 seats owner draws on their own pool, with no membership tier", async () => {
	const { supabase } = fakeSupabase({
		users: { email: "owner@example.com" },
		lifetime_licenses: [
			{ source: "paypal", external_key: "lk-1", plan: "lifetime_team_5", status: "active", user_id: "user-1", parent_key: null },
		],
	});
	const e = await sync(supabase);
	assert.equal(e.hasUpgraded, true);
	assert.deepEqual(e.grants.features, ["cloud_compute", "team_share"]);
	assert.equal(e.grants.maxSeats, 5);
	assert.equal(e.grants.maxStorageBytes, 50 * GB);
	assert.equal(e.tier, null);
	assert.ok(e.sources.includes("lifetime"));
	assert.equal(e.storagePoolOwnerId, "user-1");
});
