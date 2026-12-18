import type { SupabaseClient } from "@supabase/supabase-js";
import {
	LIFETIME_ACTION_EDITOR_GRANTS,
	LIFETIME_TEAM_10_GRANTS,
	LIFETIME_TEAM_5_GRANTS,
	type PlanGrants,
} from "@/lib/plan/grants";

/**
 * Lifetime licences: "this account holds plan X for life, bought from source S".
 *
 * Core owns the plans, the record (`lifetime_licenses`) and the rules. A source
 * only reports what happened: a one-time order by any payment method
 * (lib/payments `reportOrder`), and any other that calls
 * {@link recordLifetimeLicense}. Putting a licence on an account is
 * lib/plan/lifetime-activation.ts.
 */

// ── Plans ──────────────────────────────────────────────────────────────────

export interface LifetimePlan {
	/** Stored in `lifetime_licenses.plan`, and the product id of a one-time order for it (lib/payments). */
	id: string;
	/** Higher wins when an account holds more than one licence. */
	rank: number;
	name: string;
	grants: PlanGrants;
	/** Where the account's media goes: a lifetime account keeps it in our shared HighLevel location. */
	preferredStorage: "ghl";
}

export const LIFETIME_PLANS: readonly LifetimePlan[] = [
	{
		id: "lifetime_action_editor",
		rank: 1,
		name: "Action Editor Lifetime",
		grants: LIFETIME_ACTION_EDITOR_GRANTS,
		preferredStorage: "ghl",
	},
	{
		id: "lifetime_team_5",
		rank: 2,
		name: "Team Lifetime, 5 seats",
		grants: LIFETIME_TEAM_5_GRANTS,
		preferredStorage: "ghl",
	},
	{
		id: "lifetime_team_10",
		rank: 3,
		name: "Team Lifetime, 10 seats",
		grants: LIFETIME_TEAM_10_GRANTS,
		preferredStorage: "ghl",
	},
];

/**
 * The plan a licence counts as when its source sold something we do not map
 * (no plan stored): the first one. Every licence opens the editor.
 */
export const DEFAULT_LIFETIME_PLAN: LifetimePlan = LIFETIME_PLANS[0];

export function isLifetimePlanId(id: string | null | undefined): boolean {
	return typeof id === "string" && LIFETIME_PLANS.some((p) => p.id === id);
}

/** The plan with this id, or null. */
export function getLifetimePlan(id: string | null | undefined): LifetimePlan | null {
	return LIFETIME_PLANS.find((p) => p.id === id) ?? null;
}

/** The plan a licence with this stored plan counts as: unknown or none is {@link DEFAULT_LIFETIME_PLAN}. */
export function lifetimePlanFor(id: string | null | undefined): LifetimePlan {
	return getLifetimePlan(id) ?? DEFAULT_LIFETIME_PLAN;
}

/** What a licence with this stored plan grants. */
export function lifetimeGrants(id: string | null | undefined): PlanGrants {
	return lifetimePlanFor(id).grants;
}

// ── The record ─────────────────────────────────────────────────────────────

export type LifetimeLicenseStatus = "inactive" | "active" | "deactivated";

export interface LifetimeLicenseRow {
	source: string;
	external_key: string;
	plan: string | null;
	status: LifetimeLicenseStatus;
	user_id: string | null;
	linked_at: string | null;
	replaces_key: string | null;
	parent_key: string | null;
	quantity: number | null;
	source_details: Record<string, unknown>;
	last_event: string | null;
	created_at: string;
	updated_at: string;
	activated_at: string | null;
	deactivated_at: string | null;
}

/** Which licence a row is, for callers that pass one around. */
export interface LifetimeLicenseRef {
	source: string;
	externalKey: string;
}

/** One report from a source. Fields left out keep what an earlier report said. */
export interface LifetimeLicenseUpdate {
	source: string;
	externalKey: string;
	status: LifetimeLicenseStatus;
	/** A plan id; null stores "not one we map". Left out: unchanged. */
	plan?: string | null;
	replacesKey?: string | null;
	parentKey?: string | null;
	quantity?: number | null;
	/** Merged over what is stored. */
	sourceDetails?: Record<string, unknown>;
	lastEvent?: string | null;
	/** When the source made it; used on the first report only. */
	createdAt?: string | null;
	/** Put (or keep) the licence on this account. Never clears one. */
	userId?: string | null;
}

export async function getLifetimeLicense(
	supabase: SupabaseClient,
	source: string,
	externalKey: string,
): Promise<LifetimeLicenseRow | null> {
	if (!source || !externalKey) return null;
	const { data, error } = await supabase
		.from("lifetime_licenses")
		.select("*")
		.eq("source", source)
		.eq("external_key", externalKey)
		.maybeSingle();
	if (error) {
		console.error("[lifetime] getLifetimeLicense failed:", error);
		return null;
	}
	return (data as LifetimeLicenseRow | null) ?? null;
}

/**
 * Create or update a licence from a source's report. A sparse report (a
 * deactivation that names no plan) keeps what an earlier, richer one said. The
 * account a licence is on is never cleared: support can still answer "whose was
 * this?", and a reactivation lands on the same account. Null when it could not
 * be stored.
 */
export async function recordLifetimeLicense(
	supabase: SupabaseClient,
	update: LifetimeLicenseUpdate,
): Promise<LifetimeLicenseRow | null> {
	if (!update.source || !update.externalKey) return null;
	const existing = await getLifetimeLicense(supabase, update.source, update.externalKey);
	const now = new Date().toISOString();

	const row: Record<string, unknown> = {
		source: update.source,
		external_key: update.externalKey,
		status: update.status,
		updated_at: now,
		source_details: { ...(existing?.source_details ?? {}), ...(update.sourceDetails ?? {}) },
	};
	if (update.lastEvent !== undefined) row.last_event = update.lastEvent;
	if (update.plan !== undefined) row.plan = update.plan;
	if (update.replacesKey) row.replaces_key = update.replacesKey;
	if (update.parentKey) row.parent_key = update.parentKey;
	if (typeof update.quantity === "number") row.quantity = update.quantity;
	if (!existing && update.createdAt) row.created_at = update.createdAt;
	if (update.status === "active" && !existing?.activated_at) row.activated_at = now;
	if (update.status === "deactivated") row.deactivated_at = now;
	if (update.userId) {
		row.user_id = update.userId;
		row.linked_at = existing?.linked_at ?? now;
	}

	const { data, error } = await supabase
		.from("lifetime_licenses")
		.upsert(row, { onConflict: "source,external_key" })
		.select("*")
		.single();
	if (error) {
		console.error("[lifetime] recordLifetimeLicense failed:", error);
		return null;
	}
	return data as LifetimeLicenseRow;
}

/** Retire a licence another one replaced (an upgrade or downgrade). */
export async function retireLifetimeLicense(
	supabase: SupabaseClient,
	source: string,
	externalKey: string,
): Promise<void> {
	const now = new Date().toISOString();
	const { error } = await supabase
		.from("lifetime_licenses")
		.update({ status: "deactivated", deactivated_at: now, updated_at: now })
		.eq("source", source)
		.eq("external_key", externalKey);
	if (error) console.error("[lifetime] retireLifetimeLicense failed:", error);
}

/**
 * Put a licence on an account and mark it active. Refuses one already on
 * another account (a replayed key would move a paid licence between people) and
 * one that was deactivated, unless `opts.status` says to make it active.
 */
export async function bindLifetimeLicense(
	supabase: SupabaseClient,
	ref: LifetimeLicenseRef,
	userId: string,
	opts: { status?: LifetimeLicenseStatus } = {},
): Promise<{ ok: true; license: LifetimeLicenseRow } | { ok: false; reason: string }> {
	if (!ref.source || !ref.externalKey || !userId) return { ok: false, reason: "missing_params" };
	const existing = await getLifetimeLicense(supabase, ref.source, ref.externalKey);
	if (existing?.user_id && existing.user_id !== userId) {
		return { ok: false, reason: "already_linked_to_another_account" };
	}
	if (existing?.status === "deactivated" && opts.status !== "active") {
		return { ok: false, reason: "license_deactivated" };
	}
	const now = new Date().toISOString();
	const status = opts.status ?? "active";
	const { data, error } = await supabase
		.from("lifetime_licenses")
		.upsert(
			{
				source: ref.source,
				external_key: ref.externalKey,
				user_id: userId,
				status,
				linked_at: existing?.linked_at ?? now,
				activated_at: existing?.activated_at ?? (status === "active" ? now : null),
				updated_at: now,
			},
			{ onConflict: "source,external_key" },
		)
		.select("*")
		.single();
	if (error || !data) {
		console.error("[lifetime] bindLifetimeLicense failed:", error);
		return { ok: false, reason: error?.message ?? "bind_failed" };
	}
	return { ok: true, license: data as LifetimeLicenseRow };
}

/** Pure: the highest-ranked of these licences, ignoring add-ons (an add-on alone grants nothing). */
export function bestLifetimeLicense(rows: readonly LifetimeLicenseRow[]): LifetimeLicenseRow | null {
	let best: LifetimeLicenseRow | null = null;
	for (const row of rows) {
		if (row.status !== "active" || row.parent_key) continue;
		if (!best || lifetimePlanFor(row.plan).rank > lifetimePlanFor(best.plan).rank) best = row;
	}
	return best;
}

/** The account's best active licence, from any source, or null. */
export async function activeLifetimeLicenseForUser(
	supabase: SupabaseClient,
	userId: string,
): Promise<LifetimeLicenseRow | null> {
	if (!userId) return null;
	const { data, error } = await supabase
		.from("lifetime_licenses")
		.select("*")
		.eq("user_id", userId)
		.eq("status", "active")
		.is("parent_key", null);
	if (error) {
		console.error("[lifetime] activeLifetimeLicenseForUser failed:", error);
		return null;
	}
	return bestLifetimeLicense((data ?? []) as LifetimeLicenseRow[]);
}

// ── Activation rule ────────────────────────────────────────────────────────

export type LifetimeActivationPlan =
	| "activate"
	| "already_active"
	| "license_deactivated"
	| "already_linked_to_another_account";

/**
 * Pure: what activating a licence on the signed-in account does, given its
 * state and the account it is on (if any). A licence that has an account stays
 * there. The same account again is a repeat of an activation that worked. Any
 * other account is refused.
 */
export function planLifetimeActivation(opts: {
	status: string | null | undefined;
	/** The account the licence is on, if any. */
	boundUserId: string | null | undefined;
	/** The signed-in account asking for it. */
	userId: string;
}): LifetimeActivationPlan {
	if (opts.status === "deactivated") return "license_deactivated";
	if (!opts.boundUserId) return "activate";
	return opts.boundUserId === opts.userId ? "already_active" : "already_linked_to_another_account";
}
