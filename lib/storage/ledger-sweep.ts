/**
 * A slice of the storage ledger sync, for the upkeep pass
 * (lib/fleet/scheduled-upkeep.ts): missing sizes read from the CDN, then the
 * ledger of the people synced longest ago filled from HighLevel's listing of
 * their folders in the shared location, so storage usage counts those bytes.
 * It adds rows and sizes only, never deletes.
 *
 * /api/cron/storage-ledger-sync is the whole run by hand. Its two other
 * parts are left out here: moving My Files fallbacks back to HighLevel (one
 * file can take minutes, and nothing new waits to be moved), and deleting the
 * Supabase copies of moved files (owner's decision 2026-12-15).
 */

import type { SupabaseClient } from "@supabase/supabase-js";

const CDN_SIZES_PER_SLICE = 60;
const USERS_PER_SLICE = 8;

export interface LedgerSlice {
	cdn: { checked: number; sized: number };
	skipped?: string;
	candidates: number;
	synced: number;
	errors: string[];
}

export async function syncStorageLedgerSlice(supabase: SupabaseClient, opts: { deadline: number }): Promise<LedgerSlice> {
	const [{ fillLedgerSizesFromCdn, sharedGhlUsersToSync, syncSharedGhlLedgerForUser }, { getSharedGhlToken }] = await Promise.all([
		import("@/integrations/highlevel"),
		import("@/lib/ghl"),
	]);
	const cdn = await fillLedgerSizesFromCdn(supabase, { limit: CDN_SIZES_PER_SLICE, apply: true });
	const out: LedgerSlice = { cdn, candidates: 0, synced: 0, errors: [] };
	if (Date.now() >= opts.deadline) return out;
	let token: string;
	try {
		token = await getSharedGhlToken();
	} catch (err) {
		return { ...out, skipped: `Shared HighLevel unavailable: ${err instanceof Error ? err.message : String(err)}` };
	}
	const users = await sharedGhlUsersToSync(supabase, token, USERS_PER_SLICE);
	if (!users) return { ...out, skipped: "Could not list the shared location" };
	out.candidates = users.length;
	for (const user of users) {
		if (Date.now() >= opts.deadline) break;
		try {
			const synced = await syncSharedGhlLedgerForUser({ supabase, token, ...user, apply: true });
			out.synced++;
			if (synced.error) out.errors.push(`${user.userId}: ${synced.error}`);
		} catch (err) {
			out.errors.push(`${user.userId}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return out;
}
