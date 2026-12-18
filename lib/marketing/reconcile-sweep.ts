/**
 * Re-read every marketing provider that keeps its own status (BeeHiiv) for
 * the accounts that opted in or have a subscription on record, so a missed
 * webhook does not leave a stale status in `marketing_subscriptions`. Run from
 * the upkeep pass (lib/fleet/scheduled-upkeep.ts) and by hand from
 * /api/cron/marketing-reconcile.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { activeMarketingProviders, reconcileMarketingForUser } from "@/lib/marketing";

const USERS_PER_RUN = 200;

type Due = { id: string; email: string | null; at: string | null };

export interface MarketingReconcileRun {
	due: number;
	reconciled: number;
	failed: string[];
}

/** Accounts opted in with nothing on record first, then the oldest readings. */
async function dueUsers(supabase: SupabaseClient, providers: string[]): Promise<Due[]> {
	const [subs, opted] = await Promise.all([
		supabase
			.from("marketing_subscriptions")
			.select("user_id, status_at, users!inner(email)")
			.in("provider", providers)
			.order("status_at", { ascending: true, nullsFirst: true })
			.limit(USERS_PER_RUN),
		supabase.from("users").select("id, email").eq("email_opt_in", true).limit(USERS_PER_RUN * 5),
	]);
	if (subs.error) throw new Error(subs.error.message);
	if (opted.error) throw new Error(opted.error.message);
	const due = new Map<string, Due>();
	const recorded = new Set<string>();
	for (const row of (subs.data ?? []) as unknown as { user_id: string; status_at: string | null; users: { email: string | null } }[]) {
		recorded.add(row.user_id);
		if (!due.has(row.user_id)) due.set(row.user_id, { id: row.user_id, email: row.users?.email ?? null, at: row.status_at });
	}
	const fresh = ((opted.data ?? []) as { id: string; email: string | null }[])
		.filter((u) => !recorded.has(u.id))
		.map((u) => ({ ...u, at: null }));
	return [...fresh, ...due.values()].slice(0, USERS_PER_RUN);
}

/**
 * Where in the list a run starts. A run that stops at its deadline reads only
 * the first few accounts, and a reading does not always move an account down
 * the list, so each hour starts a tenth of the list further on.
 */
export function reconcileStart(count: number, now: number): number {
	if (count <= 0) return 0;
	const step = Math.max(1, Math.ceil(count / 10));
	return (Math.floor(now / 3_600_000) * step) % count;
}

/**
 * Starts no account after `deadline`. `rotate`: start further down the list
 * each hour (the upkeep pass, whose runs are short). Throws when the accounts
 * cannot be read.
 */
export async function reconcileDueMarketing(
	supabase: SupabaseClient,
	opts: { deadline?: number; rotate?: boolean } = {},
): Promise<MarketingReconcileRun> {
	const providers = activeMarketingProviders().filter((p) => p.readStatus);
	if (providers.length === 0) return { due: 0, reconciled: 0, failed: [] };
	const users = await dueUsers(
		supabase,
		providers.map((p) => p.id),
	);
	const start = opts.rotate === false ? 0 : reconcileStart(users.length, Date.now());
	const ordered = [...users.slice(start), ...users.slice(0, start)];
	let reconciled = 0;
	const failed: string[] = [];
	for (const user of ordered) {
		if (opts.deadline != null && Date.now() >= opts.deadline) break;
		try {
			await reconcileMarketingForUser(supabase, user, providers);
			reconciled++;
		} catch (err) {
			console.error("[marketing-reconcile] failed", user.id, err);
			failed.push(user.id);
		}
	}
	return { due: users.length, reconciled, failed };
}
