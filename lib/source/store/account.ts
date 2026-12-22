/**
 * Whose namespaces a store request reaches.
 *
 * Every account keeps its records in namespaces of its own (owner decision,
 * 2026-12-22): `a<account key>-<name>` for each of the store's names (text,
 * card meaning, look windows, faces, appearances, their people, voices). A
 * search is billed on the size of the namespace it runs in, so one account's
 * search never pays for, or reads, another's records.
 *
 * The account is not an argument of the store's functions: it is set once
 * around the work done for a person (`withStoreAccount`) and read at the one
 * place every request passes (turbopuffer.ts storeRequest). A request made
 * with no account set is refused there, so a path nobody wrapped fails
 * instead of reaching a shared namespace.
 *
 * A file several people reach is held by each of them separately
 * (./holders.ts): a write of a file's records runs once for each account that
 * holds it (`forEachStoreAccount`).
 *
 * Server only in use; loadable anywhere (./server-context.ts).
 */

import { builtin, serverContext } from "./server-context";

const ACCOUNT_KEY = /^[0-9a-f]{24}$/;
/** Whose work is being done: the account's key, and the person when it is being done for one (null: for a holder, by fan-out). */
type Account = { key: string; userId: string | null };
const current = serverContext<Account>();
let processAccount: Account | null = null;

/** An account's key in namespace names: a hash, so a name tells nobody whose it is. */
export function storeAccountKey(userId: string): string {
	if (!userId) throw new Error("a store account needs a user id");
	const crypto = builtin<{ createHash(name: string): { update(text: string): { digest(as: "hex"): string } } }>("node:crypto");
	if (!crypto) throw new Error("the search store's account is set on the server only");
	return crypto.createHash("sha256").update(`ae:store-account:${userId}`).digest("hex").slice(0, 24);
}

/** Do `work` for this person: every store request inside reaches their namespaces, and a file they index is held by them. */
export function withStoreAccount<T>(userId: string, work: () => Promise<T>): Promise<T> {
	return current.run({ key: storeAccountKey(userId), userId }, work);
}

/** The same for an account key already in hand (./holders.ts lists keys, not people). */
export function withStoreAccountKey<T>(key: string, work: () => Promise<T>, userId: string | null = null): Promise<T> {
	if (!ACCOUNT_KEY.test(key)) throw new Error("not a store account key");
	return current.run({ key, userId: userId && storeAccountKey(userId) === key ? userId : null }, work);
}

/**
 * From here to the end of the calling function, the work is done for this
 * person: for a handler that learns whose work it is part-way (a worker's
 * route, once it has read the job). Call it in the handler itself, not in a
 * helper it awaits: the account does not travel back to a caller.
 */
export function enterStoreAccount(userId: string): void {
	current.enterWith({ key: storeAccountKey(userId), userId });
}

/**
 * For a script or a test that works for one person from start to end: the
 * account every request reaches when none is set around it. Never called by
 * the app (test/source-store-account.test.ts holds that): a request path
 * nobody wrapped must fail, not borrow somebody's namespaces.
 */
export function useStoreAccountForProcess(userId: string | null): void {
	processAccount = userId ? { key: storeAccountKey(userId), userId } : null;
}

/** The key of the account set for the whole process, or null (./fan-out.ts). */
export function storeAccountForProcess(): string | null {
	return current.getStore() ? null : (processAccount?.key ?? null);
}

/** The account key set around the current work, or null. */
export function currentStoreAccount(): string | null {
	return (current.getStore() ?? processAccount)?.key ?? null;
}

/** The person the current work is done for, or null (no account set, or a fan-out to a holder). */
export function currentStoreUser(): string | null {
	return (current.getStore() ?? processAccount)?.userId ?? null;
}

/** Thrown by a store request made with no account set. */
export class NoStoreAccountError extends Error {
	constructor(namespace: string) {
		super(`a store request to ${namespace} was made for no account`);
		this.name = "NoStoreAccountError";
	}
}

/** The namespace an account's request reaches for one of the store's names. */
export function accountNamespace(key: string, name: string): string {
	return `a${key}-${name}`;
}

/** The namespace the current work reaches for `name`; throws when no account is set. */
export function resolveNamespace(name: string): string {
	const key = currentStoreAccount();
	if (!key) throw new NoStoreAccountError(name);
	return accountNamespace(key, name);
}

/** Do `work` once for each account key, in turn. The first failure stops it and is thrown. */
export async function forEachStoreAccount(keys: readonly string[], work: (key: string) => Promise<void>): Promise<void> {
	for (const key of new Set(keys)) await withStoreAccountKey(key, () => work(key));
}

/* ------------------------------------------------------------------ */
/*  Metering (lib/store-billing)                                       */
/* ------------------------------------------------------------------ */

/** One request the store answered, for whoever counts use. */
export interface StoreUse {
	account: string;
	/** The person, when the request was their own work (not a fan-out to another holder). */
	userId: string | null;
	kind: "write" | "query" | "delete";
	/** The request body's bytes. */
	bytes: number;
}

export interface StoreMeter {
	/** Why this person's own request may not be sent (their search storage is used up), or null. Never asked for a fan-out to another holder, or for a removal. */
	refuse?: (who: { account: string; userId: string }, kind: "read" | "write") => Promise<string | null>;
	/** A request was answered. Must not throw. */
	used?: (use: StoreUse) => void;
}

let meter: StoreMeter | null = null;

/** Count and limit each account's use of the store (a site that passes its cost on to users). Null: nobody counts. */
export function setStoreMeter(next: StoreMeter | null): void {
	meter = next;
}

export function storeMeter(): StoreMeter | null {
	return meter;
}
