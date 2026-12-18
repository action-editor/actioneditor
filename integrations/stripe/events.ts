/**
 * What a Stripe webhook event or checkout reports to core payments
 * (lib/payments). This file reads Stripe's objects and maps them onto core's
 * reports; what a payment does to the account (the plan, lifetime licences,
 * the `paid` announcement) is core's.
 *
 * Stripe's words → core's: subscription `active` / `trialing` → active (or
 * cancelled, when it is set to end with the paid period), `past_due` /
 * `unpaid` → past_due, `canceled` → cancelled, `incomplete` → pending,
 * `incomplete_expired` / `paused` → expired. A one-time purchase is a paid
 * Checkout Session (the order's id is the session's, its payment reference
 * the PaymentIntent), reversed by a full refund or a dispute.
 *
 * Money taken back:
 *   - A full refund of the month that is running ends access and cancels the
 *     subscription in Stripe, so it is not billed again.
 *   - A dispute does the same when the buyer's bank opens it. If we win it,
 *     the buyer was billed and we kept the money, so they get back the days
 *     they had paid for and lost, plus two weeks (core's rule, lib/payments).
 *     Billing stays off: the row becomes a prepaid period that simply ends
 *     (core reminds them before it does, lib/payments/prepaid-reminder.ts),
 *     and they subscribe again to go on.
 *
 * An event only says which object changed. The object is read again through
 * api.ts before it is used: a webhook payload follows the endpoint's API
 * version, which may not be the one this code reads.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	type PaymentSubscriptionRow,
	readOrder,
	readOrderByPaymentRef,
	readSubscription,
	reportDisputeWonOnOrder,
	reportDisputeWonOnSubscription,
	reportOrder,
	reportSubscription,
	reportSubscriptionPayment,
} from "@/lib/payments";
import { catalogEntry } from "@/lib/payments/catalog";
import { getPlanTier } from "@/lib/plan/tiers";
import { normalizeOrderStatus, type SubscriptionStatus } from "@/lib/payments/status";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	cancelSubscriptionNow,
	findCheckoutSessionByPaymentIntent,
	getCharge,
	getCheckoutSession,
	getDispute,
	getInvoice,
	getSubscription,
	type StripeCheckoutSession,
	type StripeInvoice,
	type StripeSubscription,
	stripeId,
} from "./api";

/** The `provider` Stripe's rows carry. */
export const STRIPE = "stripe";

export interface StripeWebhookEvent {
	id: string;
	type: string;
	created?: number;
	data?: { object?: Record<string, unknown> };
}

export type StripeEventKind = "session" | "subscription" | "invoice" | "refund" | "dispute" | "dispute_closed" | "other";

/** Pure: which object family an event type belongs to. */
export function stripeEventKind(eventType: string | null | undefined): StripeEventKind {
	const type = (eventType ?? "").toLowerCase();
	if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") return "session";
	if (type.startsWith("customer.subscription.")) return "subscription";
	if (type === "invoice.paid" || type === "invoice.payment_failed") return "invoice";
	if (type === "charge.refunded") return "refund";
	if (type === "charge.dispute.created") return "dispute";
	if (type === "charge.dispute.closed") return "dispute_closed";
	return "other";
}

/** Pure: core's status for a Stripe subscription. */
export function stripeSubscriptionStatus(sub: Pick<StripeSubscription, "status" | "cancel_at_period_end">): SubscriptionStatus {
	switch ((sub.status ?? "").toLowerCase()) {
		case "active":
		case "trialing":
			// Set to end with the paid period: core's "cancelled" keeps access until then.
			return sub.cancel_at_period_end ? "cancelled" : "active";
		case "past_due":
		case "unpaid":
			return "past_due";
		case "canceled":
			return "cancelled";
		case "incomplete_expired":
		case "paused":
			return "expired";
		default:
			return "pending";
	}
}

const iso = (unixSeconds: number | null | undefined): string | null =>
	typeof unixSeconds === "number" && Number.isFinite(unixSeconds) && unixSeconds > 0
		? new Date(unixSeconds * 1000).toISOString()
		: null;

/** Pure: when the period a subscription is paid through ends. */
export function stripePeriodEnd(sub: StripeSubscription): string | null {
	return iso(sub.current_period_end) ?? iso(sub.items?.data?.[0]?.current_period_end);
}

/**
 * Pure: until when a subscription grants access. The paid period's end,
 * unless Stripe has ended the subscription before that (cancelled at once,
 * after a refund or a dispute): then it grants nothing past the moment it ended.
 */
export function stripeAccessEnd(sub: StripeSubscription): string | null {
	const periodEnd = stripePeriodEnd(sub);
	if ((sub.status ?? "").toLowerCase() !== "canceled") return periodEnd;
	const ended = iso(sub.ended_at) ?? iso(sub.canceled_at);
	if (!ended) return periodEnd;
	return periodEnd && periodEnd < ended ? periodEnd : ended;
}

export { DISPUTE_WON_BONUS_DAYS, restoredAccessEnd } from "@/lib/payments/status";

/** Pure: the end of the period an invoice paid for, or null when it does not say. */
export function invoicePeriodEnd(invoice: Pick<StripeInvoice, "lines">): string | null {
	let latest: number | null = null;
	for (const line of invoice.lines?.data ?? []) {
		const end = line.period?.end;
		if (typeof end === "number" && (latest === null || end > latest)) latest = end;
	}
	return iso(latest);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: unknown): string | null {
	return typeof value === "string" && UUID_RE.test(value) ? value : null;
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

async function userExists(supabase: SupabaseClient, userId: string): Promise<boolean> {
	const { data, error } = await supabase.from("users").select("id").eq("id", userId).maybeSingle();
	if (error) {
		console.warn("[stripe-payment] users lookup failed:", error.message);
		return false;
	}
	return !!data;
}

/**
 * Report a subscription as Stripe describes it. The user and product come
 * from its metadata (set when checkout made it), else the row already stored.
 * Returns null, without writing, when either is unknown.
 */
export async function reportStripeSubscription(
	supabase: SupabaseClient,
	sub: StripeSubscription,
	opts: { userIdHint?: string | null } = {},
): Promise<PaymentSubscriptionRow | null> {
	const id = str(sub.id);
	if (!id) return null;
	const existing = await readSubscription(supabase, id);
	// Turned into a prepaid period after a won dispute: Stripe's view of the
	// subscription (cancelled) no longer says what the account holds.
	if (existing && existing.auto_renews === false) return existing;

	const productId = str(sub.metadata?.product_id) ?? existing?.product_id ?? null;
	if (!productId) {
		console.warn("[stripe-payment] subscription for an unknown product; ignoring", { id });
		return null;
	}

	let userId: string | null = null;
	const fromMetadata = uuid(sub.metadata?.user_id);
	if (fromMetadata && (existing?.user_id === fromMetadata || (await userExists(supabase, fromMetadata)))) {
		userId = fromMetadata;
	}
	userId ??= existing?.user_id ?? null;
	if (!userId && opts.userIdHint && (await userExists(supabase, opts.userIdHint))) userId = opts.userIdHint;
	if (!userId) {
		console.warn("[stripe-payment] subscription with no matching user; ignoring", { id });
		return null;
	}

	const status = stripeSubscriptionStatus(sub);
	return reportSubscription(supabase, {
		provider: STRIPE,
		id,
		userId,
		productId,
		providerPlanId: null,
		status,
		currentPeriodEnd: stripeAccessEnd(sub) ?? existing?.current_period_end ?? null,
		startedAt: iso(sub.start_date) ?? iso(sub.created) ?? existing?.started_at ?? undefined,
		cancelledAt: status === "cancelled" ? (existing?.cancelled_at ?? iso(sub.canceled_at)) : null,
		autoRenews: true,
		raw: sub,
	});
}

export type StripeSessionOutcome = "subscription" | "order" | "not_complete" | "unknown";

/**
 * Report what a completed Checkout Session bought: its subscription, or a
 * one-time order once paid. `not_complete` while the buyer has not finished
 * (or the payment has not settled); `unknown` when the account or product
 * cannot be told.
 */
export async function reportStripeSession(
	supabase: SupabaseClient,
	session: StripeCheckoutSession,
	opts: { userIdHint?: string | null } = {},
): Promise<StripeSessionOutcome> {
	if (session.status !== "complete") return "not_complete";

	if (session.mode === "subscription") {
		const subscriptionId = stripeId(session.subscription);
		if (!subscriptionId) return "unknown";
		const row = await reportStripeSubscription(supabase, await getSubscription(subscriptionId), {
			userIdHint: opts.userIdHint ?? uuid(session.client_reference_id),
		});
		return row ? "subscription" : "unknown";
	}

	if (session.mode !== "payment") return "unknown";
	if (session.payment_status !== "paid") return "not_complete";
	const existing = await readOrder(supabase, session.id);
	const productId = str(session.metadata?.product_id) ?? existing?.product_id ?? null;
	let userId = existing?.user_id ?? null;
	if (!userId) {
		const named = uuid(session.metadata?.user_id) ?? uuid(session.client_reference_id) ?? opts.userIdHint ?? null;
		if (named && (await userExists(supabase, named))) userId = named;
	}
	// A monthly plan is never a one-time order, on sale or retired (Action Editor and Team, 2026-12-11).
	if (!userId || !productId || catalogEntry(productId)?.kind === "subscription" || getPlanTier(productId)?.billingKind === "monthly") {
		console.warn("[stripe-payment] paid session with no matching user or product; ignoring", { id: session.id });
		return "unknown";
	}
	await reportOrder(supabase, {
		provider: STRIPE,
		id: session.id,
		userId,
		productId,
		status: "paid",
		amount: typeof session.amount_total === "number" ? session.amount_total / 100 : null,
		currency: session.currency ? session.currency.toUpperCase() : null,
		paymentRef: stripeId(session.payment_intent),
		paidAt: existing?.paid_at ?? iso(session.created) ?? new Date().toISOString(),
		raw: session,
	});
	return "order";
}

// ── Events ────────────────────────────────────────────────────────────────────

async function handleInvoiceEvent(supabase: SupabaseClient, event: StripeWebhookEvent, invoiceId: string): Promise<void> {
	const invoice = await getInvoice(invoiceId);
	const subscriptionId = stripeId(invoice.subscription);
	if (!subscriptionId) {
		console.info("[stripe-payment] invoice outside a subscription; ignoring", { eventId: event.id });
		return;
	}
	// The subscription as it stands now: its status and the period it is paid through.
	const row = await reportStripeSubscription(supabase, await getSubscription(subscriptionId));
	// A failed payment only refreshes the subscription above (Stripe marks it past due).
	if (!row || event.type !== "invoice.paid") return;
	await reportSubscriptionPayment(supabase, row, {
		kind: "paid",
		opening: invoice.billing_reason === "subscription_create",
		amount: typeof invoice.amount_paid === "number" ? invoice.amount_paid / 100 : null,
	});
}

/** A charge taken back: a full refund, or a dispute the buyer opened with their bank. */
async function handleReversal(
	supabase: SupabaseClient,
	event: StripeWebhookEvent,
	chargeId: string,
	reversal: "refund" | "dispute",
): Promise<void> {
	const charge = await getCharge(chargeId);
	if (reversal === "refund" && !charge.refunded) {
		// Part of the money went back; the buyer keeps what they bought.
		console.info("[stripe-payment] partial refund; nothing to take back", { eventId: event.id, chargeId });
		return;
	}

	const invoiceId = stripeId(charge.invoice);
	if (invoiceId) {
		const invoice = await getInvoice(invoiceId);
		const subscriptionId = stripeId(invoice.subscription);
		const row = subscriptionId ? await readSubscription(supabase, subscriptionId) : null;
		if (!subscriptionId || !row) {
			console.warn("[stripe-payment] reversal for a subscription we do not hold; ignoring", { eventId: event.id });
			return;
		}
		// A refund for a month already used up takes nothing back: the month that
		// is running was paid for separately.
		const paidFor = invoicePeriodEnd(invoice);
		if (reversal === "refund" && paidFor && Date.parse(paidFor) <= Date.now()) {
			console.info("[stripe-payment] refund of a month already over; nothing to take back", { eventId: event.id });
			return;
		}
		// A prepaid period (a won dispute's) has no billing left to stop.
		if (row.auto_renews !== false) await cancelSubscriptionNow(subscriptionId);
		await reportSubscriptionPayment(supabase, row, {
			kind: "refunded",
			opening: invoice.billing_reason === "subscription_create",
		});
		return;
	}

	const paymentIntentId = stripeId(charge.payment_intent);
	if (!paymentIntentId) {
		console.info("[stripe-payment] reversal with no payment to match; ignoring", { eventId: event.id });
		return;
	}
	let existing = await readOrderByPaymentRef(supabase, STRIPE, paymentIntentId);
	if (!existing) {
		// The order was never stored (its webhook was missed): store it from its session first.
		const session = await findCheckoutSessionByPaymentIntent(paymentIntentId);
		if (session && (await reportStripeSession(supabase, session)) === "order") existing = await readOrder(supabase, session.id);
	}
	if (!existing) {
		console.warn("[stripe-payment] reversal for an order we do not hold; ignoring", { eventId: event.id });
		return;
	}
	await reportOrder(supabase, {
		provider: STRIPE,
		id: existing.id,
		userId: existing.user_id,
		productId: existing.product_id,
		status: normalizeOrderStatus(existing.status),
		reversedAt: new Date().toISOString(),
		reversal,
	});
}

/**
 * A dispute that closed. Lost (or anything but won): what it took stays
 * taken. Won: we kept the money, so the buyer gets it back. A subscription
 * comes back as a prepaid period (core's `reportDisputeWonOnSubscription`) with billing
 * left off; a one-time purchase is simply theirs again.
 */
async function handleDisputeClosed(supabase: SupabaseClient, event: StripeWebhookEvent, disputeId: string): Promise<void> {
	const dispute = await getDispute(disputeId);
	if ((dispute.status ?? "").toLowerCase() !== "won") {
		console.info("[stripe-payment] dispute closed, not won; nothing to give back", { eventId: event.id, status: dispute.status });
		return;
	}
	const chargeId = stripeId(dispute.charge);
	if (!chargeId) return;
	const charge = await getCharge(chargeId);

	const invoiceId = stripeId(charge.invoice);
	if (invoiceId) {
		const invoice = await getInvoice(invoiceId);
		const subscriptionId = stripeId(invoice.subscription);
		const row = subscriptionId ? await readSubscription(supabase, subscriptionId) : null;
		if (!subscriptionId || !row) {
			console.warn("[stripe-payment] won dispute for a subscription we do not hold; ignoring", { eventId: event.id });
			return;
		}
		// Given back already (this event came twice).
		if (row.auto_renews === false) return;
		// Billing stays off even if the dispute's opening was never delivered.
		await cancelSubscriptionNow(subscriptionId);
		const sub = await getSubscription(subscriptionId);
		const paidThrough = [stripePeriodEnd(sub), invoicePeriodEnd(invoice)].filter((v): v is string => !!v).sort().pop() ?? null;
		await reportDisputeWonOnSubscription(supabase, row, {
			paidThrough,
			takenAt: iso(dispute.created),
			amount: typeof invoice.amount_paid === "number" ? invoice.amount_paid / 100 : null,
			raw: { restored_after_dispute: dispute.id, subscription: sub },
		});
		return;
	}

	const paymentIntentId = stripeId(charge.payment_intent);
	const order = paymentIntentId ? await readOrderByPaymentRef(supabase, STRIPE, paymentIntentId) : null;
	if (order) await reportDisputeWonOnOrder(supabase, order);
}

/** Apply one event against `supabase`. Throws when it could not be applied. */
export async function applyStripeEvent(supabase: SupabaseClient, event: StripeWebhookEvent): Promise<void> {
	const object = event.data?.object ?? {};
	const objectId = str(object.id);
	const kind = stripeEventKind(event.type);
	if (kind === "other" || !objectId) {
		console.info("[stripe-payment] unhandled event type", { type: event.type, id: event.id });
		return;
	}
	switch (kind) {
		case "session":
			await reportStripeSession(supabase, await getCheckoutSession(objectId));
			return;
		case "subscription":
			await reportStripeSubscription(supabase, await getSubscription(objectId));
			return;
		case "invoice":
			await handleInvoiceEvent(supabase, event, objectId);
			return;
		case "refund":
			await handleReversal(supabase, event, objectId, "refund");
			return;
		case "dispute": {
			// The object is the dispute; it names the charge.
			const chargeId = stripeId(object.charge as string | { id?: string } | null);
			if (chargeId) await handleReversal(supabase, event, chargeId, "dispute");
			return;
		}
		case "dispute_closed":
			await handleDisputeClosed(supabase, event, objectId);
			return;
	}
}

/**
 * Apply one Stripe webhook event. Unknown types are logged and skipped. False
 * when the event could not be applied, so the route can let Stripe deliver it
 * again.
 */
export async function handleStripeEvent(event: StripeWebhookEvent): Promise<boolean> {
	if (!event?.type) return true;
	try {
		await applyStripeEvent(getServiceSupabase(), event);
		return true;
	} catch (err) {
		console.error("[stripe-payment] event handling failed", { type: event.type, id: event.id }, err);
		return false;
	}
}
