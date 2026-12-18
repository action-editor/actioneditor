import assert from "node:assert/strict";
import { isUserEntitled } from "../lib/plan/user-entitlement";

// ---------------------------------------------------------------------------
// Mock Supabase client. `isUserEntitled` makes up to 4 reads:
//   1. users(has_upgraded) by id                 → maybeSingle()
//   2. pipeline_shares(pipeline_id) by user      → array of { pipeline_id }
//   3. pipeline_configs(user_id).in("id", ids)   → array of { user_id }
//   4. users(id).in("id", owners).eq("has_upgraded", true).limit(1)
// ---------------------------------------------------------------------------

interface Seed {
	users: Record<string, { has_upgraded: boolean }>; // id → row
	shares: Array<{ user_id: string; pipeline_id: string }>;
	pipelines: Record<string, { user_id: string }>; // pipeline id → owner
}

function makeSupabase(seed: Seed) {
	const supabase = {
		from(table: string) {
			let activeUserId: string | null = null;
			let inIds: string[] | null = null;
			let needsUpgraded = false;
			const builder: Record<string, unknown> = {
				select: (_cols: string) => builder,
				eq: (col: string, val: unknown) => {
					if (table === "users" && col === "id") activeUserId = String(val);
					if (table === "pipeline_shares" && col === "user_id") activeUserId = String(val);
					if (table === "users" && col === "has_upgraded" && val === true) needsUpgraded = true;
					return builder;
				},
				in: (_col: string, ids: string[]) => {
					inIds = ids;
					return builder;
				},
				limit: (_n: number) => builder,
				maybeSingle: async () => {
					if (table === "users" && activeUserId) {
						const row = seed.users[activeUserId];
						return { data: row ?? null, error: null };
					}
					return { data: null, error: null };
				},
				then: (resolve: (v: { data: unknown[]; error: null }) => unknown) => {
					if (table === "pipeline_shares" && activeUserId) {
						const rows = seed.shares
							.filter((m) => m.user_id === activeUserId)
							.map((m) => ({ pipeline_id: m.pipeline_id }));
						return resolve({ data: rows, error: null });
					}
					if (table === "pipeline_configs" && inIds) {
						const rows = inIds
							.map((id) => seed.pipelines[id])
							.filter((p): p is { user_id: string } => !!p);
						return resolve({ data: rows, error: null });
					}
					if (table === "users" && inIds) {
						const rows = inIds
							.filter((id) => !needsUpgraded || seed.users[id]?.has_upgraded === true)
							.map((id) => ({ id }));
						return resolve({ data: rows, error: null });
					}
					return resolve({ data: [], error: null });
				},
			};
			return builder;
		},
	};
	return supabase as unknown as Parameters<typeof isUserEntitled>[0];
}

void (async () => {
	// 1. Paid user → entitled, reason=paid (and the share lookup is skipped).
	{
		const supabase = makeSupabase({
			users: { "u-paid": { has_upgraded: true } },
			shares: [],
			pipelines: {},
		});
		const out = await isUserEntitled(supabase, "u-paid");
		assert.deepEqual(out, { entitled: true, reason: "paid" });
	}

	// 2. Free user with no shared pipelines → not entitled.
	{
		const supabase = makeSupabase({
			users: { "u-free": { has_upgraded: false } },
			shares: [],
			pipelines: {},
		});
		const out = await isUserEntitled(supabase, "u-free");
		assert.deepEqual(out, { entitled: false, reason: null });
	}

	// 3. Free user, shared on a pipeline owned by ANOTHER free user → not entitled.
	{
		const supabase = makeSupabase({
			users: {
				"u-free": { has_upgraded: false },
				"u-other-free": { has_upgraded: false },
			},
			shares: [{ user_id: "u-free", pipeline_id: "p-1" }],
			pipelines: { "p-1": { user_id: "u-other-free" } },
		});
		const out = await isUserEntitled(supabase, "u-free");
		assert.deepEqual(out, { entitled: false, reason: null });
	}

	// 4. Free user, shared on a pipeline owned by a PAID user → entitled through it.
	{
		const supabase = makeSupabase({
			users: {
				"u-free": { has_upgraded: false },
				"u-paid-owner": { has_upgraded: true },
			},
			shares: [{ user_id: "u-free", pipeline_id: "p-paid" }],
			pipelines: { "p-paid": { user_id: "u-paid-owner" } },
		});
		const out = await isUserEntitled(supabase, "u-free");
		assert.deepEqual(out, { entitled: true, reason: "project_member" });
	}

	// 5. Empty user id is a defensive no-op.
	{
		const supabase = makeSupabase({ users: {}, shares: [], pipelines: {} });
		const out = await isUserEntitled(supabase, "");
		assert.deepEqual(out, { entitled: false, reason: null });
	}

	// 6. Mixed shares: at least one paid sponsor wins.
	{
		const supabase = makeSupabase({
			users: {
				"u-free": { has_upgraded: false },
				"u-other-free": { has_upgraded: false },
				"u-paid-owner": { has_upgraded: true },
			},
			shares: [
				{ user_id: "u-free", pipeline_id: "p-free" },
				{ user_id: "u-free", pipeline_id: "p-paid" },
			],
			pipelines: {
				"p-free": { user_id: "u-other-free" },
				"p-paid": { user_id: "u-paid-owner" },
			},
		});
		const out = await isUserEntitled(supabase, "u-free");
		assert.deepEqual(out, { entitled: true, reason: "project_member" });
	}

	// 7. A share row on the user's own pipeline sponsors nothing.
	{
		const supabase = makeSupabase({
			users: { "u-free": { has_upgraded: false } },
			shares: [{ user_id: "u-free", pipeline_id: "p-own" }],
			pipelines: { "p-own": { user_id: "u-free" } },
		});
		const out = await isUserEntitled(supabase, "u-free");
		assert.deepEqual(out, { entitled: false, reason: null });
	}

	console.log("user-entitlement.test.ts ok");
})();
