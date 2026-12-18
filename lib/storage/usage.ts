/**
 * Storage a user takes on our side, and the new storage rules in shadow mode.
 *
 * Usage is Supabase post-media under the user's prefix plus their folder in
 * our shared HighLevel location (`get_user_storage_usage`), plus the ledger's
 * counted files in any other account store (`store_bytes`: an install's own
 * bucket; lib/storage/account). Their own HighLevel location and their own
 * bucket are their storage and never count. A Team seat
 * counts the whole team's files against the team's pool (lib/storage/pool.ts).
 *
 * The rules (plan step 3b):
 *   - Every account, Free included, stores on our shared HighLevel or our
 *     Supabase, and both count toward one cap: 500 MB on Free, the plan's
 *     size on paid plans (`users.max_storage_bytes`).
 *   - HighLevel only takes media and documents (`integrations/highlevel/media-types.ts`).
 *   - An upload that would take usage past the cap is refused.
 *
 * Until STORAGE_USAGE_ENFORCE=1 none of this refuses or reroutes anything: it
 * logs `[storage] would …` so the decisions can be checked against real
 * uploads, and so the shared HighLevel ledger can be backfilled first. Today's
 * Supabase-only quota (`assertStorageQuota`) stays in force meanwhile.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { isGhlSupportedUpload } from "@/integrations/highlevel/browser";
import { getOwnerMaxStorageBytes } from "@/lib/storage/quota";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getPoolUsage, resolveStoragePool } from "@/lib/storage/pool";
import { sharedGhlLocationId } from "@/lib/ghl/shared-location";

export function storageUsageEnforced(): boolean {
	return process.env.STORAGE_USAGE_ENFORCE === "1";
}

export interface StorageUsage {
	supabaseBytes: number;
	sharedGhlBytes: number;
	/** Shared HighLevel files the ledger has no size for yet; usage is low by those. */
	sharedGhlUnsized: number;
	/** Counted files in any other account store, from the ledger. */
	storeBytes: number;
	usedBytes: number;
	maxBytes: number;
	availableBytes: number;
}

export async function getStorageUsage(
	userId: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<StorageUsage> {
	// A Team seat draws on the team's one pool, under the owner's cap.
	const pool = await resolveStoragePool(supabase, userId);
	if (pool) {
		const row = await getPoolUsage(supabase, pool.memberIds, sharedGhlLocationId() ?? "");
		const usedBytes = row.supabaseBytes + row.sharedGhlBytes + row.storeBytes;
		return {
			...row,
			usedBytes,
			maxBytes: pool.maxBytes,
			availableBytes: Math.max(0, pool.maxBytes - usedBytes),
		};
	}
	const [{ data, error }, maxBytes] = await Promise.all([
		supabase.rpc("get_user_storage_usage", {
			p_user_id: userId,
			p_shared_location_id: sharedGhlLocationId() ?? "",
		}),
		getOwnerMaxStorageBytes(supabase, userId),
	]);
	if (error) throw new Error(`storage usage read failed: ${error.message}`);
	const row = (Array.isArray(data) ? data[0] : data) as
		| { supabase_bytes?: unknown; shared_ghl_bytes?: unknown; shared_ghl_unsized?: unknown; store_bytes?: unknown }
		| null;
	const supabaseBytes = Number(row?.supabase_bytes ?? 0);
	const sharedGhlBytes = Number(row?.shared_ghl_bytes ?? 0);
	const storeBytes = Number(row?.store_bytes ?? 0) || 0;
	const usedBytes = supabaseBytes + sharedGhlBytes + storeBytes;
	return {
		supabaseBytes,
		sharedGhlBytes,
		sharedGhlUnsized: Number(row?.shared_ghl_unsized ?? 0),
		storeBytes,
		usedBytes,
		maxBytes,
		availableBytes: Math.max(0, maxBytes - usedBytes),
	};
}

export type StorageShadowReason = "unsupported_type" | "over_cap";

export interface StorageDecisionInput {
	userId: string;
	/** Where the upload is going under today's rules. */
	destination: "shared_ghl" | "supabase";
	/** The call site, for the log. */
	where: string;
	filename?: string | null;
	contentType?: string | null;
	sizeBytes?: number | null;
}

/**
 * What the new rules say about an upload, as reasons it would be rerouted or
 * refused. Empty when it would go ahead as it does today.
 */
export async function storageRuleViolations(
	input: StorageDecisionInput,
	deps: {
		usage?: (userId: string) => Promise<Pick<StorageUsage, "usedBytes" | "maxBytes">>;
	} = {},
): Promise<StorageShadowReason[]> {
	const reasons: StorageShadowReason[] = [];
	if (
		input.destination === "shared_ghl" &&
		input.filename &&
		!isGhlSupportedUpload(input.filename, input.contentType ?? "")
	) {
		reasons.push("unsupported_type");
	}
	const usage = await (deps.usage ?? getStorageUsage)(input.userId);
	const adding = Math.max(0, Number(input.sizeBytes ?? 0) || 0);
	if (usage.usedBytes + adding > usage.maxBytes) reasons.push("over_cap");
	return reasons;
}

const LOG_EVERY_MS = 30 * 60_000;
const lastLogged = new Map<string, number>();

/**
 * Shadow mode: log what the new rules would do to this upload. Never throws
 * and never changes the upload; callers fire and forget.
 */
export async function shadowStorageDecision(input: StorageDecisionInput): Promise<void> {
	try {
		const reasons = await storageRuleViolations(input);
		if (reasons.length === 0) return;
		const key = `${input.userId}:${reasons.join(",")}`;
		const now = Date.now();
		if (now - (lastLogged.get(key) ?? 0) < LOG_EVERY_MS) return;
		lastLogged.set(key, now);
		console.warn("[storage] would reroute or refuse", {
			userId: input.userId,
			where: input.where,
			destination: input.destination,
			reasons,
			filename: input.filename ?? null,
			sizeBytes: input.sizeBytes ?? null,
		});
	} catch (err) {
		console.warn("[storage] shadow check failed", input.where, err instanceof Error ? err.message : err);
	}
}

/** Over the storage cap, or uploads blocked after a downgrade. HTTP 413 with an upgrade offer. */
export class StorageFullError extends Error {
	readonly status = 413;
	constructor(
		readonly usedBytes: number,
		readonly maxBytes: number,
	) {
		super(
			`Storage is full: ${formatBytes(usedBytes)} of ${formatBytes(maxBytes)} used. Free up space or upgrade for more.`,
		);
		this.name = "StorageFullError";
	}

	toResponse(): Response {
		return Response.json(
			{
				error: this.message,
				upgrade: { feature: "cloud_compute", storage: { usedBytes: this.usedBytes, maxBytes: this.maxBytes } },
			},
			{ status: 413 },
		);
	}
}

function formatBytes(n: number): string {
	if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
	if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
	return `${Math.max(0, Math.round(n / 1024))} KB`;
}

/**
 * Refuse an upload to our storage (shared HighLevel or Supabase) that would
 * take the account past its cap. Uploads to the user's own HighLevel
 * never come here. In shadow mode it only logs, without waiting on a read.
 */
export async function assertStorageRoom(input: StorageDecisionInput): Promise<void> {
	if (!storageUsageEnforced()) {
		void shadowStorageDecision(input);
		return;
	}
	let usage: StorageUsage;
	let blocked = false;
	try {
		[usage, blocked] = await Promise.all([
			getStorageUsage(input.userId),
			getEntitlements(input.userId).then((e) => e.uploadsBlocked),
		]);
	} catch (err) {
		// A read failure must not stop uploads; the cap is checked on the next one.
		console.warn("[storage] usage read failed; allowing", input.where, err instanceof Error ? err.message : err);
		return;
	}
	const adding = Math.max(0, Number(input.sizeBytes ?? 0) || 0);
	if (blocked || usage.usedBytes + adding > usage.maxBytes) {
		throw new StorageFullError(usage.usedBytes, usage.maxBytes);
	}
}

/**
 * Whether HighLevel is passed over for this file because it rejects its type
 * (enforced only): a folder of the person's own keeps it, else it is refused.
 * The name is from when this site's Supabase took it.
 */
export function routeTypeToSupabase(filename: string | null | undefined, contentType?: string | null): boolean {
	return storageUsageEnforced() && Boolean(filename) && !isGhlSupportedUpload(filename ?? "", contentType ?? "");
}
