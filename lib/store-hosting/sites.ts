/**
 * lib/store-hosting/sites.ts — the installs that use this site's hosted
 * search store: their keys, balances and use. Server only.
 *
 * A site's key looks like `aest_<64 hex>`. Only its SHA-256 and a short
 * prefix are kept (as lib/mcp/api-key.ts keeps a personal key): the key is
 * shown once, when it is made, and a new one replaces it.
 *
 * Every site's records live in namespaces of its own, `h<site id>-<name>`,
 * so no request of one site can name another's, and what a site keeps is
 * what turbopuffer reports for those namespaces.
 */

import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

type Db = Pick<SupabaseClient, "from" | "rpc">;

export const STORE_SITE_KEY_PREFIX = "aest_";
const KEY_SHAPE = /^aest_[0-9a-f]{64}$/;

export interface StoreSite {
	id: string;
	name: string;
	origin: string;
	ownerUserId: string | null;
	keyPrefix: string;
	balanceMicros: number;
	storedBytes: number;
	/** When the kept bytes were last measured (ms), or null. */
	storedAt: number | null;
	/** Keeping is charged from this moment (ms). */
	storageChargedAt: number;
	createdAt: string;
	revokedAt: string | null;
}

const COLUMNS = "id, name, origin, owner_user_id, key_prefix, balance_micros, stored_bytes, stored_at, storage_charged_at, created_at, revoked_at";

function siteOf(row: Record<string, unknown>): StoreSite {
	const ms = (v: unknown) => (v ? Date.parse(String(v)) : Number.NaN);
	return {
		id: String(row.id),
		name: String(row.name ?? ""),
		origin: String(row.origin ?? ""),
		ownerUserId: row.owner_user_id ? String(row.owner_user_id) : null,
		keyPrefix: String(row.key_prefix ?? ""),
		balanceMicros: Number(row.balance_micros) || 0,
		storedBytes: Number(row.stored_bytes) || 0,
		storedAt: Number.isFinite(ms(row.stored_at)) ? ms(row.stored_at) : null,
		storageChargedAt: Number.isFinite(ms(row.storage_charged_at)) ? ms(row.storage_charged_at) : Date.now(),
		createdAt: String(row.created_at ?? ""),
		revokedAt: row.revoked_at ? String(row.revoked_at) : null,
	};
}

export const hashStoreSiteKey = (key: string): string => createHash("sha256").update(key).digest("hex");

export function newStoreSiteKey(): { key: string; hash: string; prefix: string } {
	const key = `${STORE_SITE_KEY_PREFIX}${randomBytes(32).toString("hex")}`;
	return { key, hash: hashStoreSiteKey(key), prefix: key.slice(0, 11) };
}

/** The key a request carries (`Authorization: Bearer aest_…`), or null when it is not one. */
export function storeSiteKeyOf(headers: Headers): string | null {
	const m = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "");
	return m && KEY_SHAPE.test(m[1]) ? m[1] : null;
}

/** The prefix of every namespace a site may touch. A site id is a uuid; its 32 hex name the site. */
export function siteNamespacePrefix(siteId: string): string {
	return `h${siteId.replace(/-/g, "").toLowerCase()}-`;
}

/** The account a site's namespace belongs to (`a<24 hex>-<name>`, lib/source/store/account.ts), or null for any other name. */
export function namespaceAccount(name: string): string | null {
	const m = /^a([0-9a-f]{24})-[a-z0-9][a-z0-9-]*$/.exec(name);
	return m ? m[1] : null;
}

/** The names an account's records live under: what is measured to know what it keeps. */
export const ACCOUNT_NAMESPACE_NAMES = [
	"source-text-v1",
	"source-card-v2",
	"source-look-clip-v1",
	"source-face-v1",
	"source-appearance-v1",
	"source-face-people-v1",
	"source-appearance-people-v1",
	"source-speaker-v1",
] as const;

/** A namespace as the site names it: the store's own short names, nothing that could reach outside its prefix. */
const SITE_NAMESPACE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The namespace a site's request reaches, or null for a name it may not use. */
export function siteNamespace(siteId: string, name: string): string | null {
	return SITE_NAMESPACE.test(name) ? `${siteNamespacePrefix(siteId)}${name}` : null;
}

/** The live site a key belongs to, or null. */
export async function storeSiteForKey(db: Db, key: string): Promise<StoreSite | null> {
	if (!KEY_SHAPE.test(key)) return null;
	const { data, error } = await db.from("store_sites").select(COLUMNS).eq("key_hash", hashStoreSiteKey(key)).is("revoked_at", null).maybeSingle();
	if (error) throw new Error(error.message);
	return data ? siteOf(data as Record<string, unknown>) : null;
}

export async function listStoreSites(db: Db): Promise<StoreSite[]> {
	const { data, error } = await db.from("store_sites").select(COLUMNS).order("created_at", { ascending: false }).limit(500);
	if (error) throw new Error(error.message);
	return ((data ?? []) as Record<string, unknown>[]).map(siteOf);
}

/** The live sites an account owns, oldest first. */
export async function storeSitesOwnedBy(db: Db, userId: string): Promise<StoreSite[]> {
	const { data, error } = await db.from("store_sites").select(COLUMNS).eq("owner_user_id", userId).is("revoked_at", null).order("created_at", { ascending: true }).limit(20);
	if (error) throw new Error(error.message);
	return ((data ?? []) as Record<string, unknown>[]).map(siteOf);
}

/** Make a site and its key. The key is returned here and nowhere again. */
export async function createStoreSite(db: Db, input: { name: string; origin?: string; ownerUserId?: string | null }): Promise<{ site: StoreSite; key: string }> {
	const name = input.name.trim().slice(0, 120);
	if (!name) throw new RangeError("A site needs a name.");
	let origin = "";
	if (input.origin?.trim()) {
		try {
			origin = new URL(input.origin.trim()).origin;
		} catch {
			throw new RangeError("That address is not a web address.");
		}
	}
	const made = newStoreSiteKey();
	const { data, error } = await db
		.from("store_sites")
		.insert({ name, origin, owner_user_id: input.ownerUserId ?? null, key_hash: made.hash, key_prefix: made.prefix })
		.select(COLUMNS)
		.single();
	if (error) throw new Error(error.message);
	return { site: siteOf(data as Record<string, unknown>), key: made.key };
}

/** A new key for a site: the one before stops working at once. */
export async function replaceStoreSiteKey(db: Db, siteId: string): Promise<{ key: string } | null> {
	const made = newStoreSiteKey();
	const { data, error } = await db.from("store_sites").update({ key_hash: made.hash, key_prefix: made.prefix }).eq("id", siteId).is("revoked_at", null).select("id").maybeSingle();
	if (error) throw new Error(error.message);
	return data ? { key: made.key } : null;
}

/** End a site's access. Its records stay until they are removed by hand: ending access is not a deletion. */
export async function revokeStoreSite(db: Db, siteId: string): Promise<boolean> {
	const { data, error } = await db.from("store_sites").update({ revoked_at: new Date().toISOString() }).eq("id", siteId).is("revoked_at", null).select("id").maybeSingle();
	if (error) throw new Error(error.message);
	return Boolean(data);
}

/** Add to a site's balance. `ref` names what paid for it: the same ref adds once. Answers the new balance, or null when the ref was already added. */
export async function addToStoreSiteBalance(
	db: Db,
	siteId: string,
	entry: { kind: "topup" | "grant" | "refund"; micros: number; note?: string; ref?: string | null; byUserId?: string | null },
): Promise<number | null> {
	if (!Number.isFinite(entry.micros) || entry.micros === 0) throw new RangeError("An amount is needed.");
	const { data, error } = await db.rpc("store_site_add", {
		p_site: siteId,
		p_kind: entry.kind,
		p_micros: entry.micros,
		p_note: entry.note ?? "",
		p_ref: entry.ref ?? null,
		p_by: entry.byUserId ?? null,
	});
	if (error) throw new Error(error.message);
	return data === null || data === undefined ? null : Number(data);
}

export interface StoreSiteMonth {
	month: string;
	writtenBytes: number;
	billedWrittenBytes: number;
	writeRequests: number;
	queries: number;
	keptByteHours: number;
	chargedMicros: number;
}

/** A site's use, newest month first. */
export async function storeSiteUsage(db: Db, siteId: string, months = 12): Promise<StoreSiteMonth[]> {
	const { data, error } = await db
		.from("store_site_usage")
		.select("month, written_bytes, billed_written_bytes, write_requests, queries, kept_byte_hours, charged_micros")
		.eq("site_id", siteId)
		.order("month", { ascending: false })
		.limit(months);
	if (error) throw new Error(error.message);
	return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
		month: String(r.month),
		writtenBytes: Number(r.written_bytes) || 0,
		billedWrittenBytes: Number(r.billed_written_bytes) || 0,
		writeRequests: Number(r.write_requests) || 0,
		queries: Number(r.queries) || 0,
		keptByteHours: Number(r.kept_byte_hours) || 0,
		chargedMicros: Number(r.charged_micros) || 0,
	}));
}

/** This month's queries so far, for the free searches. 0 when the site has no row yet. */
export async function storeSiteQueriesIn(db: Db, siteId: string, month: string): Promise<number> {
	const { data, error } = await db.from("store_site_usage").select("queries").eq("site_id", siteId).eq("month", month).maybeSingle();
	if (error) throw new Error(error.message);
	return Number((data as { queries?: unknown } | null)?.queries) || 0;
}
