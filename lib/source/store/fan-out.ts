/**
 * A write of a file's records in the store, done once for every account
 * that holds the file (./holders.ts): the store's own write functions call
 * `fanOut` around what they send, so no caller can write to one holder and
 * leave the others stale.
 *
 * The person the work is being done for starts holding the file here (and
 * is given a copy of what another holder already keeps, ./holder-copy.ts).
 * Work done for nobody reaches the accounts that already hold the file; a
 * file nobody holds has nowhere to be written, and the write is refused.
 *
 * Inside one fan-out a nested one runs as it is: the account is already one
 * of the holders.
 *
 * A script or a test that set one account for the whole process
 * (./account.ts useStoreAccountForProcess) and gave no way to read holders
 * writes for that account alone.
 *
 * Server only. The database and ./holder-copy.ts are loaded when first
 * needed, so the modules that call this stay loadable without either.
 */

import { currentStoreAccount, currentStoreUser, NoStoreAccountError, storeAccountForProcess, withStoreAccountKey } from "./account";
import { serverContext } from "./server-context";

export type FanOutFile = { provider: string; fileId: string };
/** The account keys that hold the file at an address. `join`: the current person starts holding it. */
export type HoldersReader = (file: FanOutFile, join: boolean) => Promise<string[]>;

const inside = serverContext<true>();
let reader: HoldersReader | null = null;

/** Replace how holders are read (a test, or a script with its own database client). Null: the default. */
export function setHoldersReader(next: HoldersReader | null): void {
	reader = next;
}

async function defaultReader(file: FanOutFile, join: boolean): Promise<string[]> {
	const [{ getServiceSupabase }, copy] = await Promise.all([import("@/lib/supabase/service"), import("./holder-copy")]);
	return join ? copy.joinHolders(getServiceSupabase(), file) : copy.holdersOfAddress(getServiceSupabase(), file);
}

async function holders(file: FanOutFile, join: boolean): Promise<string[]> {
	if (reader) return reader(file, join);
	const whole = storeAccountForProcess();
	if (whole) return [whole];
	return defaultReader(file, join);
}

/**
 * Do `work` for every account that holds the file, the current person's
 * included from now on. Answers what `work` answered for the current
 * account, else for the first holder.
 */
export async function fanOut<T>(file: FanOutFile, work: () => Promise<T>): Promise<T> {
	if (inside.getStore()) return work();
	const keys = [...new Set(await holders(file, true))];
	if (!keys.length) throw new NoStoreAccountError(`${file.provider} ${file.fileId} (no account holds the file)`);
	const mine = currentStoreAccount();
	// In the person's own account the work stays theirs (it is counted and limited as theirs); in another holder's it is nobody's.
	const me = currentStoreUser();
	let out: { value: T } | null = null;
	for (const key of keys) {
		const value = await inside.run(true, () => withStoreAccountKey(key, work, me));
		if (!out || key === mine) out = { value };
	}
	return (out as { value: T }).value;
}

/**
 * Do `work` for every account that holds the file, and nobody new: a
 * removal, or a move of records that are already there. Nothing runs when
 * nobody holds it. Answers how many accounts it ran for.
 */
export async function fanOutExisting(file: FanOutFile, work: () => Promise<unknown>): Promise<number> {
	if (inside.getStore()) {
		await work();
		return 1;
	}
	const keys = [...new Set(await holders(file, false))];
	const me = currentStoreUser();
	for (const key of keys) await inside.run(true, () => withStoreAccountKey(key, work, me));
	return keys.length;
}

/** Do `work` once for each of these account keys, as one fan-out (the caller read the holders itself). */
export async function fanOutTo(keys: readonly string[], work: () => Promise<unknown>): Promise<void> {
	const me = currentStoreUser();
	for (const key of new Set(keys)) await inside.run(true, () => withStoreAccountKey(key, work, me));
}
