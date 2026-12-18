/**
 * The claim to copy one file into an account's store (template re-hosting,
 * lib/my-files/upload.ts).
 *
 * The ledger names a copy once it is made (`copied_from_url`,
 * ./object-ledger.ts), and one server process lets one copy of a file run at
 * a time. Neither stops two requests that reach two servers together: both
 * find no copy and both make one (seen 2026-12-12 and 2026-12-14, two copies
 * under a millisecond apart). A row in `storage_copy_claims` does: its
 * primary key (account, source address) lets one request insert it, and the
 * other waits for that one's copy.
 *
 * Server only. Never throws.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { copiedFromKey } from "@/lib/storage/object-ledger";
import { getServiceSupabase } from "@/lib/supabase/service";

export const COPY_CLAIMS_TABLE = "storage_copy_claims";

/**
 * After how long a claim counts as left behind by a server that stopped, and
 * the next request takes it over. Longer than any copy: a read of at most
 * 60 s and an upload.
 */
export const COPY_CLAIM_STALE_MS = 3 * 60_000;

/**
 * `mine`: this request makes the copy, and releases the claim after.
 * `theirs`: another request is making it.
 * `unknown`: it cannot be told (an install whose database has no claims
 * table yet, a write that failed): the caller copies, as it did before.
 */
export type CopyClaim = "mine" | "theirs" | "unknown";

const UNIQUE_VIOLATION = "23505";

export async function claimCopy(
	userId: string,
	originalUrl: string,
	supabase?: Pick<SupabaseClient, "from">,
	now: number = Date.now(),
): Promise<CopyClaim> {
	const key = copiedFromKey(originalUrl);
	try {
		const db = supabase ?? getServiceSupabase();
		const { error } = await db
			.from(COPY_CLAIMS_TABLE)
			.insert({ user_id: userId, copied_from_url: key, claimed_at: new Date(now).toISOString() });
		if (!error) return "mine";
		if (error.code !== UNIQUE_VIOLATION) {
			console.warn("[copy-claim] claim not made:", error.message);
			return "unknown";
		}
		// Claimed already. One left by a server that stopped is taken over: the
		// update names the old time, so of two requests that try, one gets the row.
		const { data, error: takeError } = await db
			.from(COPY_CLAIMS_TABLE)
			.update({ claimed_at: new Date(now).toISOString() })
			.eq("user_id", userId)
			.eq("copied_from_url", key)
			.lt("claimed_at", new Date(now - COPY_CLAIM_STALE_MS).toISOString())
			.select("user_id");
		if (takeError) {
			console.warn("[copy-claim] claim not read:", takeError.message);
			return "theirs";
		}
		return (data ?? []).length > 0 ? "mine" : "theirs";
	} catch (err) {
		console.warn("[copy-claim] claim not made:", err instanceof Error ? err.message : err);
		return "unknown";
	}
}

/** Give the claim back once the copy is made, or could not be. */
export async function releaseCopyClaim(userId: string, originalUrl: string, supabase?: Pick<SupabaseClient, "from">): Promise<void> {
	try {
		const db = supabase ?? getServiceSupabase();
		const { error } = await db.from(COPY_CLAIMS_TABLE).delete().eq("user_id", userId).eq("copied_from_url", copiedFromKey(originalUrl));
		if (error) console.warn("[copy-claim] claim not released:", error.message);
	} catch (err) {
		console.warn("[copy-claim] claim not released:", err instanceof Error ? err.message : err);
	}
}
