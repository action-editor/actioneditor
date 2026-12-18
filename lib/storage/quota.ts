import type { SupabaseClient } from "@supabase/supabase-js";
import { sharedGhlLocationId } from "@/lib/ghl/shared-location";
import { FREE_TIER_MAX_STORAGE_BYTES } from "@/lib/plan/tiers";
import { getPoolUsage, resolveStoragePool } from "@/lib/storage/pool";

/**
 * Storage quota enforcement for the post-media buckets.
 *
 * One cap: the owner's, a per-user limit driven by the active subscription
 * tier. Stored on `users.max_storage_bytes` and materialized by
 * `lib/plan/entitlements.ts`. Free users get **500 MB**
 * (`FREE_TIER_MAX_STORAGE_BYTES`); paid SKUs raise it to 10 GB. A lifetime
 * licence gives what its plan does (`lib/plan/lifetime.ts`). The column
 * default is that free allowance. A stored 0 is a real cap.
 *
 * All file paths live under the owner's user prefix (`${owner_id}/...`).
 * (Projects had an optional sub-cap of their own; projects are gone.)
 *
 * A Team owner and their seats share one pool (lib/storage/pool.ts): the
 * owner cap is the pool's 100 GB and usage is every member's files.
 */

/**
 * Fallback owner cap when the row is missing entirely. Same value as
 * `FREE_TIER_MAX_STORAGE_BYTES` (500 MB). A stored 0 is kept as 0.
 *
 * @deprecated Read from `users.max_storage_bytes` via `getOwnerStorageStats`.
 *   Re-exports `FREE_TIER_MAX_STORAGE_BYTES` for callers that need a
 *   compile-time constant.
 */
export const OWNER_DEFAULT_MAX_BYTES = FREE_TIER_MAX_STORAGE_BYTES;
export const POST_MEDIA_BUCKETS = ["post-media", "post-media-private"] as const;

export class StorageQuotaError extends Error {
	readonly status: number;
	readonly code: "owner_full";
	/** The owner's usage, for an upgrade offer. */
	readonly usage: { usedBytes: number; maxBytes: number } | null;
	constructor(
		code: "owner_full",
		message: string,
		status = 413,
		usage: { usedBytes: number; maxBytes: number } | null = null,
	) {
		super(message);
		this.name = "StorageQuotaError";
		this.code = code;
		this.status = status;
		this.usage = usage;
	}

	/** JSON body; it carries the upgrade offer the upgrade prompt opens on. */
	toBody(): Record<string, unknown> {
		return {
			error: this.message,
			code: this.code,
			...(this.usage
				? { upgrade: { feature: "cloud_compute", storage: { usedBytes: this.usage.usedBytes, maxBytes: this.usage.maxBytes } } }
				: {}),
		};
	}

	toResponse(): Response {
		return Response.json(this.toBody(), { status: this.status });
	}
}

export interface OwnerStorageStats {
	usedBytes: number;
	maxBytes: number;
	availableBytes: number;
}

interface BucketStatsRow {
	bucket_id: string;
	file_count: number;
	total_bytes: number;
}

function sumTotalBytes(rows: BucketStatsRow[] | null | undefined): number {
	if (!rows) return 0;
	return rows.reduce((acc, row) => acc + Number(row.total_bytes ?? 0), 0);
}

/**
 * Look up the owner's effective storage cap from `users.max_storage_bytes`.
 * Falls back to `FREE_TIER_MAX_STORAGE_BYTES` if the row is missing or the
 * value is not a finite number. A stored 0 is a real cap.
 */
export async function getOwnerMaxStorageBytes(
	supabase: SupabaseClient,
	ownerId: string,
): Promise<number> {
	const { data, error } = await supabase
		.from("users")
		.select("max_storage_bytes")
		.eq("id", ownerId)
		.maybeSingle();
	if (error) {
		console.warn(`[storage-quota] getOwnerMaxStorageBytes lookup failed for ${ownerId}:`, error);
		return FREE_TIER_MAX_STORAGE_BYTES;
	}
	const raw = (data as { max_storage_bytes: number | string | null } | null)?.max_storage_bytes;
	const n = raw == null ? NaN : Number(raw);
	if (!Number.isFinite(n) || n < 0) return FREE_TIER_MAX_STORAGE_BYTES;
	return Math.floor(n);
}

/**
 * Bytes the owner's files in our shared HighLevel location take, plus counted
 * files in any other account store (`store_bytes`), once
 * STORAGE_USAGE_ENFORCE=1 makes them count (lib/storage/usage.ts). 0 before.
 */
async function sharedGhlBytes(supabase: SupabaseClient, ownerId: string): Promise<number> {
	if (process.env.STORAGE_USAGE_ENFORCE !== "1") return 0;
	const { data, error } = await supabase.rpc("get_user_storage_usage", {
		p_user_id: ownerId,
		p_shared_location_id: sharedGhlLocationId() ?? "",
	});
	if (error) {
		console.warn(`[storage-quota] shared HighLevel usage read failed for ${ownerId}:`, error.message);
		return 0;
	}
	const row = (Array.isArray(data) ? data[0] : data) as { shared_ghl_bytes?: unknown; store_bytes?: unknown } | null;
	return (Number(row?.shared_ghl_bytes ?? 0) || 0) + (Number(row?.store_bytes ?? 0) || 0);
}

/**
 * Sum bytes across both post-media buckets for the owner's user prefix, plus
 * their shared HighLevel files once those count.
 */
export async function getOwnerStorageStats(
	supabase: SupabaseClient,
	ownerId: string,
): Promise<OwnerStorageStats> {
	// A Team seat draws on the team's one pool, under the owner's cap.
	const pool = await resolveStoragePool(supabase, ownerId).catch((err) => {
		console.warn(`[storage-quota] storage pool read failed for ${ownerId}:`, err instanceof Error ? err.message : err);
		return null;
	});
	if (pool) {
		const row = await getPoolUsage(supabase, pool.memberIds, sharedGhlLocationId() ?? "");
		const usedBytes =
			row.supabaseBytes + (process.env.STORAGE_USAGE_ENFORCE === "1" ? row.sharedGhlBytes + row.storeBytes : 0);
		return {
			usedBytes,
			maxBytes: pool.maxBytes,
			availableBytes: Math.max(0, pool.maxBytes - usedBytes),
		};
	}
	const [{ data, error }, maxBytes, sharedBytes] = await Promise.all([
		supabase.rpc("get_user_storage_stats", {
			p_user_prefix: `${ownerId}/`,
			p_bucket_ids: POST_MEDIA_BUCKETS as unknown as string[],
		}),
		getOwnerMaxStorageBytes(supabase, ownerId),
		sharedGhlBytes(supabase, ownerId),
	]);
	if (error) {
		throw new Error(`getOwnerStorageStats: ${error.message}`);
	}
	const usedBytes = sumTotalBytes(data as BucketStatsRow[] | null) + sharedBytes;
	return {
		usedBytes,
		maxBytes,
		availableBytes: Math.max(0, maxBytes - usedBytes),
	};
}

/**
 * Throw `StorageQuotaError` when the upload would push the owner past their cap.
 */
export async function assertStorageQuota(
	supabase: SupabaseClient,
	{ ownerId, addBytes }: { ownerId: string; addBytes: number },
): Promise<{ owner: OwnerStorageStats }> {
	const safeAdd = Number.isFinite(addBytes) && addBytes > 0 ? Math.floor(addBytes) : 0;
	// Shadow mode: the new cap counts shared HighLevel too (lib/storage/usage.ts).
	// Once enforced, getOwnerStorageStats below already counts it.
	if (process.env.STORAGE_USAGE_ENFORCE !== "1") void import("@/lib/storage/usage")
		.then((m) =>
			m.shadowStorageDecision({
				userId: ownerId,
				destination: "supabase",
				where: "assertStorageQuota",
				sizeBytes: safeAdd,
			}),
		)
		.catch(() => {});
	const owner = await getOwnerStorageStats(supabase, ownerId);
	if (owner.usedBytes + safeAdd > owner.maxBytes) {
		throw new StorageQuotaError(
			"owner_full",
			`Storage has only ${owner.availableBytes} bytes free of ${owner.maxBytes}.`,
			413,
			{ usedBytes: owner.usedBytes, maxBytes: owner.maxBytes },
		);
	}
	return { owner };
}
