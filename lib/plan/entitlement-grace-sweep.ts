/**
 * End downgrade grace months that have run out (./entitlement-grace.ts): each
 * account is resynced, which clears its grace columns and writes the plan it
 * holds itself. Files, shared pipelines and connections are kept; uploads past
 * the new cap are refused by the storage checks. Run from the upkeep pass
 * (lib/fleet/scheduled-upkeep.ts) and by hand from /api/cron/entitlement-grace.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { syncUserEntitlementsById } from "@/lib/plan/entitlements";

export interface GraceRun {
	due: number;
	ended: number;
	failed: string[];
}

/** Starts no account after `deadline`; the next run takes the rest. Throws when the accounts cannot be read. */
export async function endRunOutGrace(supabase: SupabaseClient, opts: { deadline?: number; limit?: number } = {}): Promise<GraceRun> {
	const { data, error } = await supabase
		.from("user_entitlements")
		.select("user_id")
		.not("grace_until", "is", null)
		.lte("grace_until", new Date().toISOString())
		.limit(opts.limit ?? 200);
	if (error) throw new Error(error.message);
	const rows = (data ?? []) as { user_id: string }[];
	let ended = 0;
	const failed: string[] = [];
	for (const row of rows) {
		if (opts.deadline != null && Date.now() >= opts.deadline) break;
		try {
			await syncUserEntitlementsById(supabase, row.user_id);
			ended++;
		} catch (err) {
			console.error("[entitlement-grace] resync failed", row.user_id, err);
			failed.push(row.user_id);
		}
	}
	return { due: rows.length, ended, failed };
}
