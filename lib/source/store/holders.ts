/**
 * Which accounts hold a file's records in the store (`source_store_holders`).
 *
 * A file's records live once in each holding account's namespaces
 * (./account.ts). A person starts holding a file when they index it or make
 * it searchable; if someone else already holds it, the records are copied
 * for them instead of being made again (./holder-copy.ts). A person stops
 * holding a file when a complete list of what they reach no longer names it
 * (`releaseUnreached`): only that file's records leave their namespaces.
 *
 * Server only. Canonical ids never leave the server.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { storeAccountKey } from "./account";

type Db = Pick<SupabaseClient, "from">;

export const STORE_HOLDERS = "source_store_holders";
const BATCH = 200;

/** The account keys that hold a file. Throws when the table cannot be read: a write that skipped a holder would leave their copy stale. */
export async function holdersOf(db: Db, canonicalId: string): Promise<string[]> {
	const { data, error } = await db.from(STORE_HOLDERS).select("account_key").eq("canonical_id", canonicalId).limit(1000);
	if (error) throw new Error(`the holders of a file could not be read: ${error.message}`);
	return ((data ?? []) as Array<{ account_key: string }>).map((r) => r.account_key);
}

/** The holders of several files, by canonical id. */
export async function holdersOfMany(db: Db, canonicalIds: readonly string[]): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	const ids = [...new Set(canonicalIds)];
	for (let i = 0; i < ids.length; i += BATCH) {
		const { data, error } = await db.from(STORE_HOLDERS).select("account_key, canonical_id").in("canonical_id", ids.slice(i, i + BATCH)).limit(10_000);
		if (error) throw new Error(`the holders of files could not be read: ${error.message}`);
		for (const r of (data ?? []) as Array<{ account_key: string; canonical_id: string }>) {
			const list = out.get(r.canonical_id);
			if (list) list.push(r.account_key);
			else out.set(r.canonical_id, [r.account_key]);
		}
	}
	return out;
}

/** The canonical ids a person holds, of those named (or all of theirs, up to `max`). */
export async function heldBy(db: Db, userId: string, canonicalIds?: readonly string[], max = 50_000): Promise<Set<string>> {
	const key = storeAccountKey(userId);
	const out = new Set<string>();
	if (!canonicalIds) {
		const { data, error } = await db.from(STORE_HOLDERS).select("canonical_id").eq("account_key", key).limit(max);
		if (error) throw new Error(`what an account holds could not be read: ${error.message}`);
		for (const r of (data ?? []) as Array<{ canonical_id: string }>) out.add(r.canonical_id);
		return out;
	}
	const ids = [...new Set(canonicalIds)];
	for (let i = 0; i < ids.length; i += BATCH) {
		const { data, error } = await db.from(STORE_HOLDERS).select("canonical_id").eq("account_key", key).in("canonical_id", ids.slice(i, i + BATCH));
		if (error) throw new Error(`what an account holds could not be read: ${error.message}`);
		for (const r of (data ?? []) as Array<{ canonical_id: string }>) out.add(r.canonical_id);
	}
	return out;
}

/**
 * A person starts holding a file. Answers whether they already did, and one
 * other account that holds it (to copy from), if any.
 */
export async function hold(db: Db, userId: string, canonicalId: string): Promise<{ already: boolean; other: string | null }> {
	const key = storeAccountKey(userId);
	const before = await holdersOf(db, canonicalId);
	const already = before.includes(key);
	if (!already) {
		const { error } = await db.from(STORE_HOLDERS).insert({ account_key: key, canonical_id: canonicalId, user_id: userId });
		// Two requests of one person at once: the other made the row.
		if (error && (error as { code?: string }).code !== "23505") throw new Error(`the file could not be added to the account's store: ${error.message}`);
	}
	return { already, other: before.find((k) => k !== key) ?? null };
}

/** A person stops holding files (their records are removed by the caller first). */
export async function release(db: Db, accountKey: string, canonicalIds: readonly string[]): Promise<void> {
	const ids = [...new Set(canonicalIds)];
	for (let i = 0; i < ids.length; i += BATCH) {
		const { error } = await db.from(STORE_HOLDERS).delete().eq("account_key", accountKey).in("canonical_id", ids.slice(i, i + BATCH));
		if (error) throw new Error(`the account's hold on files could not be ended: ${error.message}`);
	}
}
