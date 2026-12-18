import type { SupabaseClient } from "@supabase/supabase-js";
import type { MarketingOutcome, MarketingSubscription } from "./types";

/**
 * `marketing_subscriptions`: one row per account and provider, holding the
 * provider's id for the person and its status word. Core owns the table; a
 * provider only reports what came back (lib/marketing/types.ts MarketingOutcome).
 */

const COLUMNS = "user_id, provider, external_id, status, status_at";

export async function loadMarketingSubscriptions(
	supabase: SupabaseClient,
	userId: string,
): Promise<MarketingSubscription[]> {
	const { data, error } = await supabase.from("marketing_subscriptions").select(COLUMNS).eq("user_id", userId);
	if (error) {
		console.warn("[marketing] subscriptions read failed:", error.message);
		return [];
	}
	return (data ?? []) as MarketingSubscription[];
}

/**
 * Pure: the row an outcome leaves, or null when it changes nothing. A status
 * always writes (its time is when it was last read, which the daily re-read
 * goes by); an id alone writes only when it is new.
 */
export function mergeMarketingOutcome(
	stored: MarketingSubscription | null,
	userId: string,
	provider: string,
	outcome: MarketingOutcome | null,
	nowIso: string,
): MarketingSubscription | null {
	if (!outcome) return null;
	const hasStatus = outcome.status !== undefined;
	const externalId = outcome.externalId ?? stored?.external_id ?? null;
	if (!hasStatus && (outcome.externalId === undefined || externalId === (stored?.external_id ?? null))) return null;
	return {
		user_id: userId,
		provider,
		external_id: externalId,
		status: hasStatus ? (outcome.status ?? null) : (stored?.status ?? null),
		status_at: hasStatus ? nowIso : (stored?.status_at ?? null),
	};
}

export async function saveMarketingSubscription(supabase: SupabaseClient, row: MarketingSubscription): Promise<void> {
	const { error } = await supabase
		.from("marketing_subscriptions")
		.upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: "user_id,provider" });
	if (error) console.warn("[marketing] subscription write failed:", row.provider, error.message);
}
