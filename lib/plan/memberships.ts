import type { SupabaseClient } from "@supabase/supabase-js";
import type { ResolvedMembership } from "@/lib/plan/entitlements";
import { getPlanTier, isLifetimeGrantProduct, statusGrantsPlanAccess } from "@/lib/plan/tiers";
import {
	ORDER_COLUMNS,
	orderAccessStatus,
	PAYMENT_ORDER_MEMBERSHIP,
	PAYMENT_SUBSCRIPTION_MEMBERSHIP,
	type PaymentOrderRow,
	type PaymentSubscriptionRow,
	SUBSCRIPTION_COLUMNS,
	subscriptionAccessStatus,
} from "@/lib/payments/status";

/**
 * Where a user's plan memberships come from.
 *
 *   - Payments, whatever method took them (`payment_subscriptions`,
 *     `payment_orders`; lib/payments).
 *   - Legacy products: what the account held on the old billing system when
 *     it was retired (`user_entitlements.legacy_product_ids`), granted as they
 *     were, with no renewal.
 */
export interface MembershipSubject {
	internalUserId: string;
}

/** Id prefix for a legacy product (no live membership behind it). */
export const LEGACY_MEMBERSHIP = "legacy:";

interface MembershipRead {
	memberships: ResolvedMembership[];
	/** A read failed: the list may be missing plans the account holds. */
	unreadable: boolean;
}

/**
 * Plans the account holds, and whether every source could be read. The
 * entitlement sync must not write from an unreadable result: it can only be
 * lower than the truth, and would turn a paying account free.
 */
export async function readPlanMembershipsChecked(
	supabase: SupabaseClient,
	subject: MembershipSubject,
): Promise<MembershipRead> {
	const [paid, legacy] = await Promise.all([
		readPaymentMemberships(supabase, subject.internalUserId),
		readLegacyMemberships(supabase, subject.internalUserId),
	]);
	return {
		memberships: [...paid.memberships, ...legacy.memberships],
		unreadable: paid.unreadable || legacy.unreadable,
	};
}

/** {@link readPlanMembershipsChecked} for callers where unreadable reads as none. */
export async function readPlanMemberships(
	supabase: SupabaseClient,
	subject: MembershipSubject,
): Promise<ResolvedMembership[]> {
	return (await readPlanMembershipsChecked(supabase, subject)).memberships;
}

/** Same as {@link readPlanMemberships}; kept for display callers. */
export const listActivePlanMemberships = readPlanMemberships;

// ── Payments ──────────────────────────────────────────────────────────────────

/** Pure: payment rows as memberships, keeping only those that grant today. */
export function membershipsFromPaymentRows(
	subscriptions: readonly PaymentSubscriptionRow[],
	orders: readonly PaymentOrderRow[],
	now: Date = new Date(),
): ResolvedMembership[] {
	const out: ResolvedMembership[] = [];
	for (const sub of subscriptions) {
		const tier = getPlanTier(sub.product_id);
		if (!tier) continue;
		const status = subscriptionAccessStatus(sub, now);
		if (!statusGrantsPlanAccess(sub.product_id, status)) continue;
		out.push({
			id: `${PAYMENT_SUBSCRIPTION_MEMBERSHIP}${sub.id}`,
			productId: sub.product_id,
			planId: sub.provider_plan_id,
			status,
			renewalPeriodStart: sub.started_at,
			renewalPeriodEnd: sub.current_period_end,
			tier,
		});
	}
	for (const order of orders) {
		// An order for a lifetime plan has no tier here: it is a lifetime licence
		// (lib/plan/lifetime.ts), which the plan sync reads on its own.
		const tier = getPlanTier(order.product_id);
		if (!tier) continue;
		const status = orderAccessStatus(order);
		if (!statusGrantsPlanAccess(order.product_id, status)) continue;
		out.push({
			id: `${PAYMENT_ORDER_MEMBERSHIP}${order.id}`,
			productId: order.product_id,
			planId: null,
			status,
			renewalPeriodStart: order.paid_at,
			renewalPeriodEnd: null,
			tier,
		});
	}
	return out;
}

async function readPaymentMemberships(
	supabase: SupabaseClient,
	internalUserId: string,
): Promise<MembershipRead> {
	if (!internalUserId) return { memberships: [], unreadable: false };
	try {
		const [subs, orders] = await Promise.all([
			supabase.from("payment_subscriptions").select(SUBSCRIPTION_COLUMNS).eq("user_id", internalUserId),
			supabase.from("payment_orders").select(ORDER_COLUMNS).eq("user_id", internalUserId),
		]);
		if (subs.error) console.warn("[plan-memberships] payment_subscriptions read failed:", subs.error.message);
		if (orders.error) console.warn("[plan-memberships] payment_orders read failed:", orders.error.message);
		return {
			memberships: membershipsFromPaymentRows(
				Array.isArray(subs.data) ? (subs.data as PaymentSubscriptionRow[]) : [],
				Array.isArray(orders.data) ? (orders.data as PaymentOrderRow[]) : [],
			),
			unreadable: Boolean(subs.error || orders.error),
		};
	} catch (err) {
		console.warn("[plan-memberships] payment read failed:", err);
		return { memberships: [], unreadable: true };
	}
}

// ── Legacy products ───────────────────────────────────────────────────────────

/** Pure: legacy product ids as memberships. Unknown products are dropped. */
export function legacyMembershipsFromProductIds(productIds: readonly string[]): ResolvedMembership[] {
	const out: ResolvedMembership[] = [];
	const seen = new Set<string>();
	for (const productId of productIds) {
		if (!productId || seen.has(productId)) continue;
		const tier = getPlanTier(productId);
		if (!tier) continue;
		seen.add(productId);
		out.push({
			id: `${LEGACY_MEMBERSHIP}${productId}`,
			productId,
			planId: null,
			status: isLifetimeGrantProduct(productId) ? "completed" : "active",
			renewalPeriodStart: null,
			renewalPeriodEnd: null,
			tier,
		});
	}
	return out;
}

async function readLegacyMemberships(
	supabase: SupabaseClient,
	internalUserId: string,
): Promise<MembershipRead> {
	if (!internalUserId) return { memberships: [], unreadable: false };
	try {
		const { data, error } = await supabase
			.from("user_entitlements")
			.select("legacy_product_ids")
			.eq("user_id", internalUserId)
			.maybeSingle();
		if (error) {
			console.warn("[plan-memberships] legacy_product_ids read failed:", error.message);
			return { memberships: [], unreadable: true };
		}
		// No row: an account never synced holds no legacy plan.
		if (!data) return { memberships: [], unreadable: false };
		const ids = (data as { legacy_product_ids?: unknown }).legacy_product_ids;
		return {
			memberships: legacyMembershipsFromProductIds(
				Array.isArray(ids) ? ids.filter((v): v is string => typeof v === "string") : [],
			),
			unreadable: false,
		};
	} catch (err) {
		console.warn("[plan-memberships] legacy read failed:", err);
		return { memberships: [], unreadable: true };
	}
}
