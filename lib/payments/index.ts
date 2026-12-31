/**
 * Payments: core owns what we sell, the record of what was paid and what a
 * payment does to the account. A payment
 * method (integrations/paypal, integrations/agentcash, …) takes the money and
 * reports what happened through the functions here; it never writes the
 * tables or the plan itself.
 *
 * The record: `payment_subscriptions` (recurring plans and prepaid periods),
 * `payment_orders` (one-time purchases), `payment_events` (each provider
 * delivery or settlement, once). The plan sync (lib/plan/memberships.ts)
 * reads the first two as memberships, so every report ends by resyncing the
 * account.
 *
 * The rules, whatever the method:
 *   - A payment that opens a plan is announced to the marketing providers
 *     (`paid`, with the plan key). One for a product of /admin → Access also
 *     thanks its buyer, once (after-purchase.ts).
 *   - An order for a lifetime plan is a lifetime licence (lib/plan/lifetime.ts),
 *     source = the method, keyed by the order id: paid makes it active, a
 *     refund, reversal or void deactivates it.
 *   - Money taken back. A method reports a full refund of the running month,
 *     or a dispute when it opens, as a `refunded` payment (access ends now)
 *     and stops its own billing; a partial refund, or a refund of a month
 *     already over, is not reported. A dispute we win gives the buyer back
 *     the days they lost plus two weeks, as a prepaid period with billing
 *     left off ({@link reportDisputeWonOnSubscription}); the prepaid reminders
 *     (lib/payments/prepaid-reminder.ts) tell them before it ends. A one-time
 *     purchase taken back by a dispute is theirs again
 *     ({@link reportDisputeWonOnOrder}).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { accessProductUuid } from "@/lib/access/types";
import { recordReferralForOrder } from "@/lib/affiliates/store";
import { applyStorageOrder } from "@/lib/store-billing/orders";
import { announceMarketingEvent } from "@/lib/marketing";
import { afterPurchase } from "@/lib/payments/after-purchase";
import { planKeyForProduct } from "@/lib/payments/catalog";
import {
	normalizeOrderStatus,
	ORDER_COLUMNS,
	type OrderStatus,
	type PaymentOrderRow,
	type PaymentSubscriptionRow,
	periodEndAfterPayment,
	restoredAccessEnd,
	SUBSCRIPTION_COLUMNS,
	type SubscriptionStatus,
	subscriptionAccessStatus,
} from "@/lib/payments/status";
import { syncUserEntitlementsById } from "@/lib/plan/entitlements";
import { clearEntitlementsCache } from "@/lib/plan/entitlements-read";
import { isLifetimePlanId, recordLifetimeLicense } from "@/lib/plan/lifetime";
import { applyLifetimePlanStorage } from "@/lib/plan/lifetime-activation";
import { waitUntil } from "@/lib/util/wait-until";

export type { PaymentOrderRow, PaymentSubscriptionRow } from "@/lib/payments/status";

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

// ── Reading ───────────────────────────────────────────────────────────────────

export async function readSubscription(supabase: SupabaseClient, id: string): Promise<PaymentSubscriptionRow | null> {
	const { data, error } = await supabase.from("payment_subscriptions").select(SUBSCRIPTION_COLUMNS).eq("id", id).maybeSingle();
	if (error) throw new Error(`payment_subscriptions read failed: ${error.message}`);
	return (data as PaymentSubscriptionRow | null) ?? null;
}

export async function readOrder(supabase: SupabaseClient, id: string): Promise<PaymentOrderRow | null> {
	const { data, error } = await supabase.from("payment_orders").select(ORDER_COLUMNS).eq("id", id).maybeSingle();
	if (error) throw new Error(`payment_orders read failed: ${error.message}`);
	return (data as PaymentOrderRow | null) ?? null;
}

/**
 * What a method stored with a row as `raw`: the provider's last object, or,
 * for a row it has just started, what it asked the provider for.
 */
export async function readStoredRaw(
	supabase: SupabaseClient,
	table: "payment_orders" | "payment_subscriptions",
	id: string,
): Promise<unknown> {
	const { data, error } = await supabase.from(table).select("raw").eq("id", id).maybeSingle();
	if (error) throw new Error(`${table} read failed: ${error.message}`);
	return (data as { raw?: unknown } | null)?.raw ?? null;
}

/** The order a provider's payment id (PayPal capture, on-chain transaction) paid for. */
export async function readOrderByPaymentRef(
	supabase: SupabaseClient,
	provider: string,
	paymentRef: string,
): Promise<PaymentOrderRow | null> {
	const { data, error } = await supabase
		.from("payment_orders")
		.select(ORDER_COLUMNS)
		.eq("provider", provider)
		.eq("payment_ref", paymentRef)
		.limit(1)
		.maybeSingle();
	if (error) throw new Error(`payment_orders read failed: ${error.message}`);
	return (data as PaymentOrderRow | null) ?? null;
}

// ── The event log ─────────────────────────────────────────────────────────────

export interface PaymentEventLog {
	provider: string;
	eventId: string;
	eventType: string;
	resourceType?: string | null;
	resourceId?: string | null;
	signatureValid: boolean;
	payload: unknown;
}

/**
 * Log a provider delivery once. `duplicate` when this event id was logged
 * before (answer the provider 200 and do nothing); `logged` otherwise, also
 * when the log write itself failed (the event is still applied).
 */
export async function logPaymentEvent(supabase: SupabaseClient, event: PaymentEventLog): Promise<"logged" | "duplicate"> {
	try {
		const { error } = await supabase.from("payment_events").insert({
			provider: event.provider,
			event_id: event.eventId,
			event_type: event.eventType,
			resource_type: event.resourceType ?? null,
			resource_id: event.resourceId ?? null,
			signature_valid: event.signatureValid,
			payload: event.payload,
		});
		if (error?.code === "23505") return "duplicate";
		if (error) console.error("[payments] event log insert failed:", error.message);
	} catch (err) {
		console.error("[payments] event log failed:", err);
	}
	return "logged";
}

/** Forget a logged event that could not be applied, so the provider's retry gets a second try. */
export async function forgetPaymentEvent(supabase: SupabaseClient, provider: string, eventId: string): Promise<void> {
	try {
		await supabase.from("payment_events").delete().eq("provider", provider).eq("event_id", eventId);
	} catch (err) {
		console.error("[payments] could not forget the failed event:", err);
	}
}

/**
 * A payment that was refused: it did not match what was sold (another amount,
 * another receiving account, an order or subscription the server never
 * started). Nothing is granted and nothing is refunded; this keeps it where
 * the owner can find it: a `payment_events` row of type `<kind>.refused`,
 * once per id and reason, and a line in the server log. Never throws.
 */
export async function recordRefusedPayment(
	supabase: SupabaseClient,
	refused: { provider: string; kind: "order" | "subscription"; id: string; reason: string; detail?: unknown },
): Promise<void> {
	console.warn(`[payments] ${refused.provider} ${refused.kind} refused; nothing granted`, { id: refused.id, reason: refused.reason });
	await logPaymentEvent(supabase, {
		provider: refused.provider,
		eventId: `refused:${refused.id}:${refused.reason.split(":")[0]}`,
		eventType: `${refused.kind}.refused`,
		resourceType: refused.kind,
		resourceId: refused.id,
		// Our own finding, made from the provider's signed event or its API's answer.
		signatureValid: true,
		payload: { reason: refused.reason, detail: refused.detail ?? null },
	});
}

// ── After a payment ───────────────────────────────────────────────────────────

/** Tell the marketing providers (lib/marketing) the account paid for `productId`. Never throws. */
export async function announcePaidPlan(supabase: SupabaseClient, userId: string, productId: string): Promise<void> {
	try {
		const { data } = await supabase.from("users").select("id, email, name").eq("id", userId).maybeSingle();
		const user = data as { id: string; email?: string | null; name?: string | null } | null;
		if (!user?.email) return;
		await announceMarketingEvent(
			supabase,
			{ userId: user.id, email: user.email, name: user.name },
			{ type: "paid", planKey: planKeyForProduct(productId) },
		);
	} catch (err) {
		console.warn("[payments] paid announcement failed:", err);
	}
}

/**
 * A payment that opened something: the marketing providers hear of it, and the buyer of a product of
 * /admin → Access is thanked, once: the checkout and the webhook may both bring the news. The payment does
 * not wait for those emails. Never throws.
 */
async function announceBought(supabase: SupabaseClient, paid: { provider: string; id: string; userId: string; productId: string }): Promise<void> {
	await announcePaidPlan(supabase, paid.userId, paid.productId);
	const productId = accessProductUuid(paid.productId);
	if (!productId) return;
	const news = await logPaymentEvent(supabase, { provider: paid.provider, eventId: `bought:${paid.id}`, eventType: "bought", resourceId: paid.id, signatureValid: true, payload: { product: productId } });
	if (news === "logged") waitUntil(afterPurchase(supabase, { paymentId: paid.id, userId: paid.userId, productId }));
}

/** Resync the account's plan from its rows and drop the cached read. Never throws. */
export async function resyncUser(supabase: SupabaseClient, userId: string): Promise<void> {
	try {
		await syncUserEntitlementsById(supabase, userId);
	} catch (err) {
		console.error("[payments] entitlement sync failed for", userId, err);
	}
	clearEntitlementsCache(userId);
}

// ── Subscriptions ─────────────────────────────────────────────────────────────

/** A subscription as a payment method sees it. Fields left out keep what is stored. */
export interface SubscriptionReport {
	provider: string;
	/** The provider's id for it (PayPal `I-…`), or one the method made. */
	id: string;
	userId: string;
	productId: string;
	providerPlanId?: string | null;
	status: SubscriptionStatus;
	currentPeriodEnd?: string | null;
	startedAt?: string | null;
	cancelledAt?: string | null;
	/** False for a prepaid period that ends unless paid again. */
	autoRenews?: boolean;
	raw?: unknown;
}

/** Pure: the row a report makes, over what is stored. */
export function subscriptionRowFromReport(
	report: SubscriptionReport,
	existing: PaymentSubscriptionRow | null,
	now: string = new Date().toISOString(),
): PaymentSubscriptionRow {
	const keep = <T>(v: T | undefined, old: T): T => (v === undefined ? old : v);
	return {
		id: report.id,
		provider: report.provider,
		user_id: report.userId,
		product_id: report.productId,
		provider_plan_id: keep(report.providerPlanId, existing?.provider_plan_id ?? null),
		status: report.status,
		current_period_end: keep(report.currentPeriodEnd, existing?.current_period_end ?? null),
		started_at: keep(report.startedAt, existing?.started_at ?? null) ?? (report.status === "active" ? now : null),
		cancelled_at:
			report.status === "cancelled"
				? (existing?.cancelled_at ?? report.cancelledAt ?? now)
				: keep(report.cancelledAt, existing?.cancelled_at ?? null),
		auto_renews: keep(report.autoRenews, existing?.auto_renews ?? true),
	};
}

/**
 * Store a subscription as its method describes it. With `opened`, the plan
 * was just bought: the marketing providers hear of it. Resyncs the account.
 * Throws when the row cannot be written, so a webhook is delivered again.
 */
export async function reportSubscription(
	supabase: SupabaseClient,
	report: SubscriptionReport,
	opts: { opened?: boolean } = {},
): Promise<PaymentSubscriptionRow> {
	const existing = await readSubscription(supabase, report.id);
	const row = subscriptionRowFromReport(report, existing);
	const { error } = await supabase
		.from("payment_subscriptions")
		.upsert({ ...row, raw: report.raw ?? null, updated_at: new Date().toISOString() }, { onConflict: "id" });
	if (error) throw new Error(`payment_subscriptions write failed: ${error.message}`);
	if (opts.opened) await announceBought(supabase, { provider: row.provider, id: row.id, userId: row.user_id, productId: row.product_id });
	await resyncUser(supabase, row.user_id);
	return row;
}

/**
 * A payment on a stored subscription. `paid`: access runs to at least
 * `periodEnd` (or a month from `paidAt`) and an opening payment is announced.
 * `refunded` (or reversed): access ends now. Resyncs the account.
 */
export async function reportSubscriptionPayment(
	supabase: SupabaseClient,
	sub: PaymentSubscriptionRow,
	payment: {
		kind: "paid" | "refunded";
		/** The payment that opened the subscription, not a renewal. */
		opening: boolean;
		amount?: number | null;
		paidAt?: string | null;
		/** Extend access to here when it ends sooner (no fresher read from the provider). */
		periodEnd?: string | null;
	},
): Promise<void> {
	const now = new Date().toISOString();
	if (payment.kind === "paid") {
		const end = payment.periodEnd ?? (payment.paidAt ? (periodEndAfterPayment(payment.paidAt)?.toISOString() ?? null) : null);
		if (end && (!sub.current_period_end || new Date(sub.current_period_end) < new Date(end))) {
			const { error } = await supabase
				.from("payment_subscriptions")
				.update({ current_period_end: end, status: "active", updated_at: now })
				.eq("id", sub.id);
			if (error) throw new Error(`payment_subscriptions write failed: ${error.message}`);
		}
		if (payment.opening) await announceBought(supabase, { provider: sub.provider, id: sub.id, userId: sub.user_id, productId: sub.product_id });
	} else {
		const { error } = await supabase
			.from("payment_subscriptions")
			.update({ status: "cancelled", current_period_end: now, cancelled_at: sub.cancelled_at ?? now, updated_at: now })
			.eq("id", sub.id);
		if (error) throw new Error(`payment_subscriptions write failed: ${error.message}`);
	}
	await resyncUser(supabase, sub.user_id);
}

/**
 * A prepaid month of a plan, for a method that cannot renew on its own
 * (AgentCash). It extends the account's prepaid subscription from this method
 * for the product by a month from where it ends (or from now, when it has
 * ended or there is none), and counts as an opening payment when the plan was
 * not running. Resyncs the account. Returns the row.
 */
export async function reportPrepaidPeriod(
	supabase: SupabaseClient,
	input: {
		provider: string;
		userId: string;
		productId: string;
		amount: number;
		paidAt: string;
		/** Made by the caller when no running period exists, so a retry can reuse it. */
		newId: string;
		raw?: unknown;
	},
): Promise<PaymentSubscriptionRow> {
	const { data, error } = await supabase
		.from("payment_subscriptions")
		.select(SUBSCRIPTION_COLUMNS)
		.eq("user_id", input.userId)
		.eq("product_id", input.productId)
		.eq("provider", input.provider)
		.eq("auto_renews", false)
		.order("current_period_end", { ascending: false, nullsFirst: false })
		.limit(1)
		.maybeSingle();
	if (error) throw new Error(`payment_subscriptions read failed: ${error.message}`);
	const existing = (data as PaymentSubscriptionRow | null) ?? null;
	const paidAt = new Date(input.paidAt);
	const running = existing !== null && subscriptionAccessStatus(existing, paidAt) === "active";
	const from = running && existing.current_period_end ? new Date(existing.current_period_end) : paidAt;
	const end = periodEndAfterPayment(from, 0)?.toISOString() ?? null;
	const row = await reportSubscription(supabase, {
		provider: input.provider,
		id: running ? existing.id : input.newId,
		userId: input.userId,
		productId: input.productId,
		providerPlanId: null,
		status: "active",
		currentPeriodEnd: end,
		startedAt: running ? existing.started_at : input.paidAt,
		autoRenews: false,
		raw: input.raw,
	});
	await reportSubscriptionPayment(supabase, row, {
		kind: "paid",
		opening: !running,
		amount: input.amount,
	});
	return row;
}

/**
 * A dispute over a subscription payment ended in our favour: the buyer was
 * billed and we kept the money, so they get back the days they had paid for
 * and lost, plus the bonus ({@link restoredAccessEnd}). The method has
 * stopped its billing, so the row becomes a prepaid period that simply ends;
 * to go on, the buyer subscribes again. Returns the row, or null when it had
 * been given back already.
 */
export async function reportDisputeWonOnSubscription(
	supabase: SupabaseClient,
	sub: PaymentSubscriptionRow,
	input: {
		/** The end of the period the buyer had paid for when access was taken. */
		paidThrough: string | null;
		/** When access was taken: when the dispute opened. */
		takenAt: string | null;
		amount?: number | null;
		raw?: unknown;
		now?: Date;
	},
): Promise<PaymentSubscriptionRow | null> {
	if (sub.auto_renews === false) return null;
	const restored = await reportSubscription(supabase, {
		provider: sub.provider,
		id: sub.id,
		userId: sub.user_id,
		productId: sub.product_id,
		status: "active",
		currentPeriodEnd: restoredAccessEnd({ paidThrough: input.paidThrough, takenAt: input.takenAt, now: input.now ?? new Date() }),
		cancelledAt: null,
		autoRenews: false,
		raw: input.raw,
	});
	await reportSubscriptionPayment(supabase, restored, { kind: "paid", opening: false, amount: input.amount ?? null });
	return restored;
}

/**
 * A dispute over a one-time purchase ended in our favour: the order a dispute
 * reversed is paid again. An order that was refunded, or never reversed, is
 * left as it is. Returns whether it was given back.
 */
export async function reportDisputeWonOnOrder(supabase: SupabaseClient, order: PaymentOrderRow): Promise<boolean> {
	if (!order.reversed_at || order.reversal !== "dispute") return false;
	await reportOrder(supabase, {
		provider: order.provider,
		id: order.id,
		userId: order.user_id,
		productId: order.product_id,
		status: normalizeOrderStatus(order.status),
		reversedAt: null,
		reversal: null,
	});
	return true;
}

// ── One-time orders ───────────────────────────────────────────────────────────

/** An order as a payment method sees it. Fields left out keep what is stored. */
export interface OrderReport {
	provider: string;
	id: string;
	userId: string;
	productId: string;
	status: OrderStatus;
	amount?: string | number | null;
	currency?: string | null;
	/** The provider's id for the money: PayPal capture id, on-chain transaction. */
	paymentRef?: string | null;
	paidAt?: string | null;
	reversedAt?: string | null;
	reversal?: "refund" | "dispute" | null;
	raw?: unknown;
}

/**
 * Pure: the lifetime licence status an order gives. Paid and not reversed is
 * active; refunded, reversed or voided is deactivated; anything else (not paid
 * yet) is inactive.
 */
export function lifetimeOrderStatus(order: {
	status: string;
	reversedAt: string | null;
}): "active" | "inactive" | "deactivated" {
	if (order.reversedAt) return "deactivated";
	const status = normalizeOrderStatus(order.status);
	if (status === "paid") return "active";
	if (status === "voided") return "deactivated";
	return "inactive";
}

/**
 * Store an order as its method describes it, apply what it does (a lifetime
 * licence; the `paid` announcement the first time it is paid) and resync the
 * account. Throws when the row or licence cannot be stored, so a webhook is
 * delivered again. Returns the row as it was before, if any.
 */
export async function reportOrder(
	supabase: SupabaseClient,
	report: OrderReport,
): Promise<{ previous: PaymentOrderRow | null }> {
	const existing = await readOrder(supabase, report.id);
	const row: Record<string, unknown> = {
		id: report.id,
		provider: report.provider,
		user_id: report.userId,
		product_id: report.productId,
		status: report.status,
		updated_at: new Date().toISOString(),
	};
	if (report.amount !== undefined) row.amount = report.amount === null ? null : Number(report.amount);
	if (report.currency !== undefined) row.currency = report.currency;
	if (report.paymentRef !== undefined) row.payment_ref = report.paymentRef ?? existing?.payment_ref ?? null;
	if (report.paidAt !== undefined) row.paid_at = report.paidAt ?? existing?.paid_at ?? null;
	if (report.reversedAt !== undefined) row.reversed_at = report.reversedAt;
	if (report.reversal !== undefined) row.reversal = report.reversal;
	if (report.raw !== undefined) row.raw = report.raw;
	const { error } = await supabase.from("payment_orders").upsert(row, { onConflict: "id" });
	if (error) throw new Error(`payment_orders write failed: ${error.message}`);

	if (isLifetimePlanId(report.productId)) {
		const status = lifetimeOrderStatus({
			status: report.status,
			reversedAt: report.reversedAt !== undefined ? report.reversedAt : (existing?.reversed_at ?? null),
		});
		const wasActive = existing
			? lifetimeOrderStatus({ status: existing.status, reversedAt: existing.reversed_at }) === "active"
			: false;
		const license = await recordLifetimeLicense(supabase, {
			source: report.provider,
			externalKey: report.id,
			status,
			plan: report.productId,
			userId: report.userId,
			lastEvent: status === "active" ? "paid" : status === "deactivated" ? "reversed" : "created",
		});
		if (!license) throw new Error("The lifetime licence for this order could not be stored");
		if (status === "active" && !wasActive) await applyLifetimePlanStorage(supabase, report.userId, report.productId);
	}

	const nowPaid = report.status === "paid" && !str(report.reversedAt ?? null);
	const wasPaid = existing ? normalizeOrderStatus(existing.status) === "paid" : false;
	if (nowPaid && !wasPaid) await announceBought(supabase, report);
	// An affiliate's share of a paid access purchase (lib/affiliates). Once per
	// order, and on every delivery so a missed one is made up; never throws.
	if (nowPaid) {
		await recordReferralForOrder({
			id: report.id,
			user_id: report.userId,
			product_id: report.productId,
			amount: report.amount ?? existing?.amount ?? null,
			currency: report.currency ?? existing?.currency ?? null,
		});
	}
	// Search storage the product adds (lib/store-billing/orders.ts): once per order, tried on every delivery; never throws.
	const reversedNow = Boolean(str(report.reversedAt !== undefined ? report.reversedAt : (existing?.reversed_at ?? null)));
	await applyStorageOrder(supabase, {
		id: report.id,
		userId: report.userId,
		productId: report.productId,
		paid: report.status === "paid" && !reversedNow,
		reversed: report.status === "paid" && reversedNow,
	});
	await resyncUser(supabase, report.userId);
	return { previous: existing };
}
