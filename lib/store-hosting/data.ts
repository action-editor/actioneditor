/**
 * lib/store-hosting/data.ts — the gateway's database calls
 * (./gateway.ts GatewayData) on this site's Supabase. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { GatewayData } from "./gateway";
import { storeSiteForKey, storeSiteQueriesIn } from "./sites";

type Db = Pick<SupabaseClient, "from" | "rpc">;

export function gatewayData(db: Db): GatewayData {
	return {
		siteForKey: (key) => storeSiteForKey(db, key),
		queriesIn: (siteId, month) => storeSiteQueriesIn(db, siteId, month),
		async charge(c) {
			const { data, error } = await db.rpc("store_site_charge", {
				p_site: c.siteId,
				p_month: c.month,
				p_written: Math.round(c.writtenBytes),
				p_billed: Math.round(c.billedBytes),
				p_writes: c.writes,
				p_queries: c.queries,
				p_kept_byte_hours: Number(c.keptByteHours.toFixed(4)),
				p_micros: Number(c.micros.toFixed(4)),
				p_storage_from: c.storage ? new Date(c.storage.from).toISOString() : null,
				p_storage_to: c.storage ? new Date(c.storage.to).toISOString() : null,
				p_keeping_micros: Number((c.keepingMicros ?? 0).toFixed(4)),
			});
			if (error) throw new Error(error.message);
			return Number(data) || 0;
		},
		async accountStored(siteId, account) {
			const { data, error } = await db.from("store_site_accounts").select("stored_bytes, measured_at, dirty").eq("site_id", siteId).eq("account_key", account).maybeSingle();
			if (error) throw new Error(error.message);
			const row = data as { stored_bytes?: unknown; measured_at?: string | null; dirty?: boolean } | null;
			return row ? { bytes: Number(row.stored_bytes) || 0, at: row.measured_at ? Date.parse(row.measured_at) : null, dirty: row.dirty === true } : null;
		},
		async setAccountStored(siteId, account, bytes, at) {
			const iso = new Date(at).toISOString();
			const { error } = await db
				.from("store_site_accounts")
				.upsert({ site_id: siteId, account_key: account, stored_bytes: Math.round(bytes), measured_at: iso, dirty: false }, { onConflict: "site_id,account_key" });
			if (error) throw new Error(error.message);
			const { data, error: sumError } = await db.from("store_site_accounts").select("stored_bytes").eq("site_id", siteId).limit(100_000);
			if (sumError) throw new Error(sumError.message);
			const total = ((data ?? []) as Array<{ stored_bytes: unknown }>).reduce((a, r) => a + (Number(r.stored_bytes) || 0), 0);
			const { error: siteError } = await db.from("store_sites").update({ stored_bytes: total, stored_at: iso }).eq("id", siteId);
			if (siteError) throw new Error(siteError.message);
			return total;
		},
		async markAccountDirty(siteId, account) {
			const { error } = await db.from("store_site_accounts").upsert({ site_id: siteId, account_key: account, dirty: true }, { onConflict: "site_id,account_key" });
			if (error) throw new Error(error.message);
		},
		async dirtyAccounts(siteId, limit) {
			const { data, error } = await db.from("store_site_accounts").select("account_key").eq("site_id", siteId).eq("dirty", true).limit(limit);
			if (error) throw new Error(error.message);
			return ((data ?? []) as Array<{ account_key: string }>).map((r) => r.account_key);
		},
		async setStored(siteId, bytes, at) {
			const { error } = await db.from("store_sites").update({ stored_bytes: Math.round(bytes), stored_at: new Date(at).toISOString() }).eq("id", siteId);
			if (error) throw new Error(error.message);
		},
	};
}
