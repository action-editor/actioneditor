/**
 * lib/store-billing/users.ts — a site that passes the cost of its search
 * store on to its users.
 *
 * The site's owner chooses (site settings): `storeBilling` "site" (the site
 * pays, nobody is counted) or "users"; with "users", the prices and the free
 * allowance for each account (`storeUserRates`, the same three meters as the
 * hosted store's: lib/store-hosting/pricing.ts), and what a cloud credit is
 * worth in search storage (`storeCreditMicros`; 0: credits are not taken).
 * A storage product an account buys adds to its balance directly
 * (`addToUserStoreBalance`). The owner can offer either or both.
 *
 * How it runs: the store reports every request it answered and asks before
 * sending a person's own request (lib/source/store/account.ts setStoreMeter).
 * Use is gathered for the length of one web request and charged once at its
 * end (`flushStoreUse`): a write by its bytes, a search by what the account
 * keeps, and keeping by the time since it was last charged. What an account
 * keeps is measured from its own namespaces. A person past the free
 * allowance with nothing left (no balance, and no credit to draw) is held
 * back: for them the site behaves as one with no store, so search goes on by
 * words and their browser keeps new vectors. A write that reaches them
 * because someone else changed a shared file is never held back, and can
 * take their balance below zero.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type StoreUse, withStoreAccountKey } from "@/lib/source/store/account";
import { serverContext } from "@/lib/source/store/server-context";
import { keepingCharge, queryCharge, readStoreRates, type StoreRates, storeAllowed, usageMonth, writeCharge } from "@/lib/store-hosting/pricing";
import { ACCOUNT_NAMESPACE_NAMES } from "@/lib/store-hosting/sites";

type Db = Pick<SupabaseClient, "from" | "rpc">;

export const USER_STORE_REFUSAL = "your search storage is used up: add to it in Settings, or keep searching by words";
/** What an account keeps is measured again, when it searches, once its measure is this old. */
const MEASURE_EVERY_MS = 6 * 60 * 60_000;
const KEEPING_EVERY_MS = 60 * 60_000;

export interface UserBilling {
	on: boolean;
	rates: StoreRates;
	/** What one cloud credit adds to a search storage balance; 0: credits are not taken. */
	creditMicros: number;
}

export interface UserBillingDeps {
	db: () => Db;
	billing: () => UserBilling;
	/** What the account's namespaces hold, in bytes. */
	measure: (account: string) => Promise<number>;
	/** Take one cloud credit from the person; false when they have none. */
	takeCredit: (userId: string) => Promise<boolean>;
	/** Whether the person has a cloud credit to draw. */
	hasCredit: (userId: string) => Promise<boolean>;
	now?: () => number;
}

interface AccountRow {
	userId: string;
	balanceMicros: number;
	storedBytes: number;
	measuredAt: number | null;
	dirty: boolean;
	storageChargedAt: number;
	queries: number;
}

interface Tally {
	userId: string | null;
	writtenBytes: number;
	writes: number;
	queries: number;
}

/** One web request's use, by account, and what was learned about each account on the way. */
export interface Gathered {
	use: Map<string, Tally>;
	rows: Map<string, AccountRow | null>;
	allowed: Map<string, boolean>;
	/** The request's own charge was made: use that still arrives is charged a little later (./install.ts). */
	charged?: boolean;
	late?: boolean;
	/** The host's waitUntil, so a charge is not cut off when the reply has gone. */
	keepAlive?: (work: Promise<unknown>) => void;
}

const gathered = serverContext<Gathered>();

/** Gather the store use of `run` (one web request), to be charged by `flushStoreUse` after it. */
export function gatherStoreUse<T>(run: () => Promise<T>): Promise<T> {
	return gathered.run({ use: new Map(), rows: new Map(), allowed: new Map() }, run);
}

const ms = (v: unknown): number | null => {
	const t = v ? Date.parse(String(v)) : Number.NaN;
	return Number.isFinite(t) ? t : null;
};

async function readRow(db: Db, account: string, month: string): Promise<AccountRow | null> {
	const { data, error } = await db.from("store_user_accounts").select("user_id, balance_micros, stored_bytes, measured_at, dirty, storage_charged_at").eq("account_key", account).maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) return null;
	const row = data as Record<string, unknown>;
	const usage = await db.from("store_user_usage").select("queries").eq("account_key", account).eq("month", month).maybeSingle();
	if (usage.error) throw new Error(usage.error.message);
	return {
		userId: String(row.user_id),
		balanceMicros: Number(row.balance_micros) || 0,
		storedBytes: Number(row.stored_bytes) || 0,
		measuredAt: ms(row.measured_at),
		dirty: row.dirty === true,
		storageChargedAt: ms(row.storage_charged_at) ?? Date.now(),
		queries: Number((usage.data as { queries?: unknown } | null)?.queries) || 0,
	};
}

/** The account's row, made when this is the first time it is seen with its person known. */
async function rowOf(db: Db, account: string, userId: string | null, month: string, held: Gathered | undefined): Promise<AccountRow | null> {
	if (held?.rows.has(account)) return held.rows.get(account) ?? null;
	let row = await readRow(db, account, month);
	if (!row && userId) {
		const { error } = await db.from("store_user_accounts").insert({ account_key: account, user_id: userId });
		if (error && (error as { code?: string }).code !== "23505") throw new Error(error.message);
		row = await readRow(db, account, month);
	}
	held?.rows.set(account, row);
	return row;
}

/**
 * Why this person's own request may not be sent, or null. Free while they
 * are within the free allowance; past it they need a balance above zero, or
 * (where credits are taken) a credit to draw. A failure to read lets the
 * request through: a billing fault never takes search away.
 */
export async function refuseUserStore(who: { account: string; userId: string }, kind: "read" | "write", deps: UserBillingDeps): Promise<string | null> {
	const billing = deps.billing();
	if (!billing.on) return null;
	const held = gathered.getStore();
	const key = `${who.account}:${kind}`;
	const known = held?.allowed.get(key);
	if (known !== undefined) return known ? null : USER_STORE_REFUSAL;
	let allowed = true;
	try {
		const row = await rowOf(deps.db(), who.account, who.userId, usageMonth((deps.now ?? Date.now)()), held);
		if (row) {
			allowed = storeAllowed(kind, { balanceMicros: row.balanceMicros, storedBytes: row.storedBytes, queriesThisMonth: row.queries }, billing.rates);
			if (!allowed && billing.creditMicros > 0) allowed = await deps.hasCredit(who.userId);
		}
	} catch (e) {
		console.warn(`[store-billing] an account's search storage could not be read; the request goes on: ${e instanceof Error ? e.message : String(e)}`);
	}
	held?.allowed.set(key, allowed);
	return allowed ? null : USER_STORE_REFUSAL;
}

/** A request the store answered: counted for the web request it belongs to. Outside one (a script), nothing is counted. */
export function countStoreUse(use: StoreUse, deps: Pick<UserBillingDeps, "billing">): void {
	if (!deps.billing().on) return;
	const held = gathered.getStore();
	if (!held || use.kind === "delete") {
		// A removal costs nothing, but what the account keeps changed: its tally exists so it is measured again.
		if (held && !held.use.has(use.account)) held.use.set(use.account, { userId: use.userId, writtenBytes: 0, writes: 0, queries: 0 });
		return;
	}
	const tally = held.use.get(use.account) ?? { userId: use.userId, writtenBytes: 0, writes: 0, queries: 0 };
	tally.userId ??= use.userId;
	if (use.kind === "write") {
		tally.writtenBytes += use.bytes;
		tally.writes += 1;
	} else tally.queries += 1;
	held.use.set(use.account, tally);
}

/** What one account's use in a request comes to, at these rates. Pure. */
export function userCharge(
	row: Pick<AccountRow, "storedBytes" | "queries" | "storageChargedAt">,
	tally: Pick<Tally, "writtenBytes" | "writes" | "queries">,
	rates: StoreRates,
	now: number,
): { billedBytes: number; micros: number; keepingMicros: number; keptByteHours: number; storage: { from: number; to: number } | null } {
	const write = tally.writes ? writeCharge(tally.writtenBytes, row.storedBytes, rates) : { billedBytes: 0, micros: 0 };
	let micros = write.micros;
	// Each query at the count it was the month's n-th: the free searches end part-way through a request.
	for (let i = 0; i < tally.queries; i += 1) micros += queryCharge(row.storedBytes, row.queries + i, rates);
	const elapsed = now - row.storageChargedAt;
	if (elapsed < KEEPING_EVERY_MS) return { billedBytes: write.billedBytes, micros, keepingMicros: 0, keptByteHours: 0, storage: null };
	const keeping = keepingCharge(row.storedBytes, elapsed, rates);
	return { billedBytes: write.billedBytes, micros: micros + keeping.micros, keepingMicros: keeping.micros, keptByteHours: keeping.byteHours, storage: { from: row.storageChargedAt, to: now } };
}

/** Charge what `gatherStoreUse` gathered. Never throws: a charge that fails is logged and lost, not retried. */
export async function flushStoreUse(held: { use: Map<string, Tally>; rows: Map<string, AccountRow | null> } | undefined, deps: UserBillingDeps): Promise<void> {
	const billing = deps.billing();
	if (!held?.use.size || !billing.on) return;
	const db = deps.db();
	const now = (deps.now ?? Date.now)();
	const month = usageMonth(now);
	// Taken out first: what arrives while this runs belongs to the next charge.
	const entries = [...held.use];
	held.use.clear();
	for (const [account, tally] of entries) {
		try {
			// Read afresh: the row gathered for the gate is from before this request's writes.
			held.rows.delete(account);
			const row = await rowOf(db, account, tally.userId, month, undefined);
			if (!row) continue;
			const keepingDue = now - row.storageChargedAt >= KEEPING_EVERY_MS;
			const stale = row.measuredAt === null || now - row.measuredAt >= MEASURE_EVERY_MS;
			if ((tally.queries > 0 && stale) || (keepingDue && (row.dirty || stale))) {
				try {
					row.storedBytes = await deps.measure(account);
					const { error } = await db.from("store_user_accounts").update({ stored_bytes: Math.round(row.storedBytes), measured_at: new Date(now).toISOString(), dirty: false }).eq("account_key", account);
					if (error) throw new Error(error.message);
				} catch (e) {
					console.warn(`[store-billing] what an account keeps was not measured: ${e instanceof Error ? e.message : String(e)}`);
				}
			}
			const charge = userCharge(row, tally, billing.rates, now);
			if (!tally.writes && !tally.queries && !charge.storage) continue;
			const { data, error } = await db.rpc("store_user_charge", {
				p_account: account,
				p_month: month,
				p_written: Math.round(tally.writtenBytes),
				p_billed: Math.round(charge.billedBytes),
				p_writes: tally.writes,
				p_queries: tally.queries,
				p_kept_byte_hours: Number(charge.keptByteHours.toFixed(4)),
				p_micros: Number(charge.micros.toFixed(4)),
				p_storage_from: charge.storage ? new Date(charge.storage.from).toISOString() : null,
				p_storage_to: charge.storage ? new Date(charge.storage.to).toISOString() : null,
				// The keeping part by itself: left out when another request already charged this stretch.
				p_keeping_micros: Number(charge.keepingMicros.toFixed(4)),
			});
			if (error) throw new Error(error.message);
			let balance = Number(data) || 0;
			// Below zero where credits are taken: one credit at a time until it is not, or none is left.
			for (let drawn = 0; balance < 0 && billing.creditMicros > 0 && drawn < 20; drawn += 1) {
				if (!(await deps.takeCredit(row.userId))) break;
				const added = await addToUserStoreBalance(db, account, { kind: "credits", micros: billing.creditMicros, note: "1 cloud credit", byUserId: row.userId });
				if (added === null) break;
				balance = added;
			}
		} catch (e) {
			console.warn(`[store-billing] an account's search storage use was not charged: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
}

/** What `gatherStoreUse` holds for the current request, to hand to `flushStoreUse` once the request's work is done. */
export function gatheredStoreUse(): Gathered | undefined {
	return gathered.getStore();
}

/** Add to an account's search storage balance. `ref` names what paid: the same ref adds once. Answers the new balance, or null when nothing was added. */
export async function addToUserStoreBalance(
	db: Db,
	account: string,
	entry: { kind: "purchase" | "credits" | "grant" | "refund"; micros: number; note?: string; ref?: string | null; byUserId?: string | null },
): Promise<number | null> {
	if (!Number.isFinite(entry.micros) || entry.micros === 0) throw new RangeError("An amount is needed.");
	const { data, error } = await db.rpc("store_user_add", { p_account: account, p_kind: entry.kind, p_micros: entry.micros, p_note: entry.note ?? "", p_ref: entry.ref ?? null, p_by: entry.byUserId ?? null });
	if (error) throw new Error(error.message);
	return data === null || data === undefined ? null : Number(data);
}

/** The account row of a person, made if it is not there: a purchase can arrive before their first search. */
export async function ensureUserStoreAccount(db: Db, account: string, userId: string): Promise<void> {
	const { error } = await db.from("store_user_accounts").insert({ account_key: account, user_id: userId });
	if (error && (error as { code?: string }).code !== "23505") throw new Error(error.message);
}

/** What the account's eight namespaces hold, read through the store's own request path (its own key, or the hosted gateway). */
export async function measureUserStored(account: string, request: (namespace: string) => Promise<Record<string, unknown>>): Promise<number> {
	let bytes = 0;
	await withStoreAccountKey(account, async () => {
		for (const name of ACCOUNT_NAMESPACE_NAMES) {
			try {
				bytes += Number((await request(name)).approx_logical_bytes) || 0;
			} catch (e) {
				// A namespace never written to holds nothing.
				if (!(e instanceof Error && / 404: /.test(e.message))) throw e;
			}
		}
	});
	return bytes;
}

/** A site's saved choices as the billing reads them. */
export function userBillingOf(settings: { storeBilling?: unknown; storeUserRates?: unknown; storeCreditMicros?: unknown }): UserBilling {
	const credit = Number(settings.storeCreditMicros);
	return { on: settings.storeBilling === "users", rates: readStoreRates(settings.storeUserRates), creditMicros: Number.isFinite(credit) && credit > 0 ? credit : 0 };
}
