/**
 * scripts/store-account.ts — whose part of the search store a script works
 * in. Every account has its own namespaces (lib/source/store/account.ts),
 * and a store request made for no account throws, so a script says which
 * account it means before its first request:
 *
 *   - a self-test or a trial that writes made-up files: `useTrialAccount`,
 *     an account no person has (or --account <user id> to pick one);
 *   - a script run for one person (--user <id>): `useAccountOf`;
 *   - a script that goes through real files of many people: each file in
 *     the accounts that hold it (`inHoldersOf`), read from
 *     source_store_holders. A file nobody holds has no records anywhere.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { storeAccountKey, useStoreAccountForProcess, withStoreAccountKey } from "../lib/source/store/account";
import { holdersOf, STORE_HOLDERS } from "../lib/source/store/holders";

/** The made-up person whose account self-tests and trials write to. */
export const TRIAL_STORE_USER = "script-trial";

/** `--account <user id>` on a command line, or null. */
export function accountFlag(argv: readonly string[] = process.argv): string | null {
	const i = argv.indexOf("--account");
	const value = i >= 0 ? (argv[i + 1] ?? "").trim() : "";
	return value && !value.startsWith("--") ? value : null;
}

/** Every store request of this process goes to `userId`'s account. Answers its key. */
export function useAccountOf(userId: string, log: (line: string) => void = console.log): string {
	const id = userId.trim();
	if (!id) throw new Error("a user id is needed to choose the store account");
	useStoreAccountForProcess(id);
	const key = storeAccountKey(id);
	log(`store account: a${key}-* (user ${id})`);
	return key;
}

/** Every store request of this process goes to the trial account, or to --account's. */
export function useTrialAccount(argv: readonly string[] = process.argv, log: (line: string) => void = console.log): string {
	return useAccountOf(accountFlag(argv) ?? TRIAL_STORE_USER, log);
}

/**
 * Do `work` once in each account that holds the file, in turn. Answers how
 * many accounts that was: 0 means nobody holds the file and nothing ran.
 */
export async function inHoldersOf(db: SupabaseClient, canonicalId: string, work: (accountKey: string) => Promise<void>): Promise<number> {
	const keys = await holdersOf(db, canonicalId);
	for (const key of keys) await withStoreAccountKey(key, () => work(key));
	return keys.length;
}

/** The accounts that hold records, with how many files each holds: two small reads an account, at most `max` accounts. */
export async function holdingAccounts(db: SupabaseClient, max = 500): Promise<Array<{ userId: string; accountKey: string; files: number }>> {
	const out: Array<{ userId: string; accountKey: string; files: number }> = [];
	let after = "";
	while (out.length < max) {
		// The next account in key order: one row of it.
		const next = await db.from(STORE_HOLDERS).select("account_key, user_id").gt("account_key", after).order("account_key", { ascending: true }).limit(1);
		if (next.error) throw new Error(`${STORE_HOLDERS}: ${next.error.message}`);
		const row = ((next.data ?? []) as Array<{ account_key: string; user_id: string }>)[0];
		if (!row) break;
		const held = await db.from(STORE_HOLDERS).select("canonical_id", { count: "exact", head: true }).eq("account_key", row.account_key);
		if (held.error) throw new Error(`${STORE_HOLDERS}: ${held.error.message}`);
		out.push({ userId: String(row.user_id), accountKey: row.account_key, files: held.count ?? 0 });
		after = row.account_key;
	}
	return out.sort((a, b) => b.files - a.files);
}
