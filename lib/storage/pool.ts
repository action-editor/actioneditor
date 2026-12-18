/**
 * A Team's storage pool: the owner and every seat share one cap (the owner's,
 * 100 GB on Team), so usage is the sum of all their files.
 *
 * Pool membership is `user_entitlements.storage_pool_owner_id`, written by the
 * entitlement sync. The owner's own row points at the owner, so the pool is
 * every row that names the owner. A seat that left is out of the pool on its
 * next sync, and its files count against its own cap again; nothing moves.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export interface StoragePool {
	ownerId: string;
	memberIds: string[];
	maxBytes: number;
}

/** The pool `userId` draws on, or null when they store on their own cap. */
export async function resolveStoragePool(
	supabase: SupabaseClient,
	userId: string,
): Promise<StoragePool | null> {
	const { data, error } = await supabase
		.from("user_entitlements")
		.select("storage_pool_owner_id")
		.eq("user_id", userId)
		.maybeSingle();
	if (error) throw new Error(`storage pool read failed: ${error.message}`);
	const ownerId = (data as { storage_pool_owner_id?: string | null } | null)?.storage_pool_owner_id;
	if (!ownerId) return null;

	const { data: rows, error: rowsError } = await supabase
		.from("user_entitlements")
		.select("user_id, max_storage_bytes")
		.eq("storage_pool_owner_id", ownerId);
	if (rowsError) throw new Error(`storage pool read failed: ${rowsError.message}`);
	const members = (rows ?? []) as { user_id: string; max_storage_bytes: number | string | null }[];
	const memberIds = new Set(members.map((m) => m.user_id));
	memberIds.add(ownerId);
	memberIds.add(userId);
	const owner = members.find((m) => m.user_id === ownerId);
	const maxBytes = Number(owner?.max_storage_bytes ?? NaN);
	// The owner's row holds the pool's cap; without it there is no pool to read.
	if (!Number.isFinite(maxBytes) || maxBytes < 0) return null;
	return { ownerId, memberIds: [...memberIds], maxBytes: Math.floor(maxBytes) };
}

export interface PoolUsageRow {
	supabaseBytes: number;
	sharedGhlBytes: number;
	sharedGhlUnsized: number;
	/** Counted files in any other account store (lib/storage/account), from the ledger. */
	storeBytes: number;
}

/** Usage summed over the pool (`get_pool_storage_usage`). */
export async function getPoolUsage(
	supabase: SupabaseClient,
	memberIds: readonly string[],
	sharedLocationId: string,
): Promise<PoolUsageRow> {
	const { data, error } = await supabase.rpc("get_pool_storage_usage", {
		p_user_ids: [...memberIds],
		p_shared_location_id: sharedLocationId,
	});
	if (error) throw new Error(`pool storage usage read failed: ${error.message}`);
	const row = (Array.isArray(data) ? data[0] : data) as
		| { supabase_bytes?: unknown; shared_ghl_bytes?: unknown; shared_ghl_unsized?: unknown; store_bytes?: unknown }
		| null;
	return {
		supabaseBytes: Number(row?.supabase_bytes ?? 0) || 0,
		sharedGhlBytes: Number(row?.shared_ghl_bytes ?? 0) || 0,
		sharedGhlUnsized: Number(row?.shared_ghl_unsized ?? 0) || 0,
		storeBytes: Number(row?.store_bytes ?? 0) || 0,
	};
}
