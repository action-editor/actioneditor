/**
 * What a PayPal webhook event or checkout reports to core payments
 * (lib/payments). This file reads PayPal's resources and maps them onto core's
 * reports; what a payment does to the account (the plan, lifetime licences,
 * the `paid` announcement) is core's.
 *
 * PayPal's words → core's: subscription ACTIVE → active, SUSPENDED →
 * past_due, CANCELLED → cancelled, EXPIRED → expired, APPROVAL_PENDING /
 * APPROVED → pending; an order is paid once its capture COMPLETED, voided when
 * DECLINED, and reversed by a REFUNDED or REVERSED capture.
 *
 * Money taken back (core's rules, lib/payments):
 *   - A full refund of the month that is running ends access and cancels the
 *     PayPal subscription, so it is not billed again. A partial refund, or a
 *     refund of a month already over, changes nothing.
 *   - A dispute (CUSTOMER.DISPUTE.CREATED, or PayPal reversing the payment)
 *     does the same when it opens. Resolved in our favour, or withdrawn by the
 *     buyer, the buyer gets back the days they lost plus two weeks as a
 *     prepaid period with billing left off; a disputed one-time purchase is
 *     theirs again.
 *
 * What grants (./checks.ts): only an order or subscription our server started
 * (it has a stored row), for the product, buyer and money asked for then. A
 * payment that fails this grants nothing and is recorded for the owner
 * (core's `recordRefusedPayment`); nothing is refunded from here.
 *
 * The pure helpers (`paypalEventKind`, `subscriptionIdFromEvent`,
 * `orderIdFromCapture`, `isOpeningPayment`, `paypalSubscriptionStatus`) are
 * exported for tests.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { saleEntry } from "@/lib/access/store";
import {
	type PaymentSubscriptionRow,
	readOrder,
	readOrderByPaymentRef,
	readStoredRaw,
	readSubscription,
	recordRefusedPayment,
	reportDisputeWonOnOrder,
	reportDisputeWonOnSubscription,
	reportOrder,
	reportSubscription,
	reportSubscriptionPayment,
} from "@/lib/payments";
import {
	normalizeOrderStatus,
	normalizeSubscriptionStatus,
	periodEndAfterPayment,
	type SubscriptionStatus,
} from "@/lib/payments/status";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	cancelSubscription,
	getCapture,
	getDispute,
	getOrder,
	getSale,
	getSubscription,
	getSubscriptionWithPlan,
	PayPalApiError,
	type PayPalDispute,
	type PayPalSale,
	type PayPalSubscription,
} from "./api";
import { EXPECTED_PRICE_KEY, expectedPriceFromRaw, orderMismatch, PAYPAL, type Price, subscriptionBills } from "./checks";
import { expectedPayPalOrder } from "./orders";

export { PAYPAL };

export interface PayPalWebhookEvent {
	id: string;
	event_type: string;
	resource_type?: string;
	resource_version?: string;
	create_time?: string;
	summary?: string;
	resource?: Record<string, unknown>;
}

export type PayPalEventKind = "subscription" | "sale" | "capture" | "dispute" | "other";

/** Which resource family an event type belongs to. */
export function paypalEventKind(eventType: string | null | undefined): PayPalEventKind {
	const type = (eventType ?? "").toUpperCase();
	if (type.startsWith("BILLING.SUBSCRIPTION.")) return "subscription";
	if (type.startsWith("PAYMENT.SALE.")) return "sale";
	if (type.startsWith("PAYMENT.CAPTURE.")) return "capture";
	if (type.startsWith("CUSTOMER.DISPUTE.")) return "dispute";
	return "other";
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The subscription an event is about: the resource itself for subscription
 * events, `billing_agreement_id` for a sale under one. Null for anything else.
 */
export function subscriptionIdFromEvent(event: Pick<PayPalWebhookEvent, "event_type" | "resource">): string | null {
	const resource = event.resource ?? {};
	switch (paypalEventKind(event.event_type)) {
		case "subscription":
			return str(resource.id);
		case "sale":
			return str(resource.billing_agreement_id);
		default:
			return null;
	}
}

function upLink(resource: Record<string, unknown> | null | undefined, pathPattern: RegExp): string | null {
	const links = Array.isArray(resource?.links) ? (resource.links as { rel?: unknown; href?: unknown }[]) : [];
	for (const link of links) {
		if (link?.rel !== "up" || typeof link.href !== "string") continue;
		const match = pathPattern.exec(link.href);
		if (match) return decodeURIComponent(match[1]);
	}
	return null;
}

/**
 * Pure: the order a capture belongs to, from `supplementary_data.related_ids`
 * or the capture's `up` link. Null for a refund, whose `up` is the capture.
 */
export function orderIdFromCapture(resource: Record<string, unknown> | null | undefined): string | null {
	const supplementary = resource?.supplementary_data as { related_ids?: { order_id?: unknown } } | undefined;
	return str(supplementary?.related_ids?.order_id) ?? upLink(resource, /\/v2\/checkout\/orders\/([^/?#]+)/);
}

/** Pure: the capture a refund or reversal resource points back at through its `up` link. */
export function captureIdFromRefund(resource: Record<string, unknown> | null | undefined): string | null {
	return upLink(resource, /\/v2\/payments\/captures\/([^/?#]+)/);
}

/** Pure: the sale a v1 refund or reversal resource is about. */
export function saleIdFromRefund(resource: Record<string, unknown> | null | undefined): string | null {
	return str(resource?.sale_id);
}

/** Two days: the first charge lands with activation, renewals a month later. */
const OPENING_PAYMENT_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * Whether a sale is the payment that opened its subscription (within two
 * days of the subscription's start) rather than a renewal. Unknown when
 * either time is missing: never treat a renewal refund as the opening one.
 */
export function isOpeningPayment(
	saleTime: string | Date | null | undefined,
	subscriptionStartTime: string | Date | null | undefined,
): boolean {
	if (!saleTime || !subscriptionStartTime) return false;
	const sale = saleTime instanceof Date ? saleTime.getTime() : Date.parse(saleTime);
	const start =
		subscriptionStartTime instanceof Date ? subscriptionStartTime.getTime() : Date.parse(subscriptionStartTime);
	if (!Number.isFinite(sale) || !Number.isFinite(start)) return false;
	return Math.abs(sale - start) <= OPENING_PAYMENT_WINDOW_MS;
}

/**
 * Pure: whether a refunded sale's month is over, so the refund takes nothing
 * back (the month that is running was paid for separately). Unknown when the
 * sale's time is: then the refund counts.
 */
export function saleMonthIsOver(saleTime: string | Date | null | undefined, now: Date = new Date()): boolean {
	if (!saleTime) return false;
	const end = periodEndAfterPayment(saleTime, 0);
	return end !== null && end.getTime() <= now.getTime();
}

/**
 * Pure: whether a resolved dispute left the money with us: decided for the
 * seller, or withdrawn by the buyer. A payout to the buyer, or a decision for
 * them, is not a win.
 */
export function paypalDisputeWon(dispute: Pick<PayPalDispute, "dispute_outcome"> | null | undefined): boolean {
	const code = (dispute?.dispute_outcome?.outcome_code ?? "").toUpperCase();
	return code === "RESOLVED_SELLER_FAVOUR" || code === "RESOLVED_SELLER_FAVOR" || code === "CANCELED_BY_BUYER" || code === "DENIED";
}

/** Pure: the payment a dispute is about: a capture id (an order) or a sale id (a subscription payment). */
export function disputedTransactionId(dispute: Pick<PayPalDispute, "disputed_transactions"> | null | undefined): string | null {
	for (const tx of dispute?.disputed_transactions ?? []) {
		if (typeof tx?.seller_transaction_id === "string" && tx.seller_transaction_id) return tx.seller_transaction_id;
	}
	return null;
}

/** Stop PayPal billing a subscription. One PayPal has already cancelled answers 422, which is the same end. */
async function stopPayPalBilling(subscriptionId: string, reason: string): Promise<void> {
	try {
		await cancelSubscription(subscriptionId, reason);
	} catch (err) {
		if (!(err instanceof PayPalApiError && err.status === 422)) throw err;
	}
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function userIdFromCustomId(customId: unknown): string | null {
	const id = str(customId);
	return id && UUID_RE.test(id) ? id : null;
}

// ── Mapping ───────────────────────────────────────────────────────────────────

/** Pure: core's status for a PayPal subscription status. */
export function paypalSubscriptionStatus(status: string | null | undefined): SubscriptionStatus {
	switch ((status ?? "").toUpperCase()) {
		case "ACTIVE":
			return "active";
		case "SUSPENDED":
			return "past_due";
		case "CANCELLED":
			return "cancelled";
		case "EXPIRED":
			return "expired";
		default:
			return "pending";
	}
}

/**
 * Keep a subscription the server just made with PayPal: a pending row with
 * the buyer, the product, the plan and the price asked for. Only a
 * subscription with such a row is ever reported ({@link reportPayPalSubscription}).
 */
export async function rememberStartedSubscription(
	supabase: SupabaseClient,
	input: { id: string; userId: string; productId: string; planId: string; amount: string; currency: string; setupFee?: string },
): Promise<void> {
	await reportSubscription(supabase, {
		provider: PAYPAL,
		id: input.id,
		userId: input.userId,
		productId: input.productId,
		providerPlanId: input.planId,
		status: "pending",
		autoRenews: true,
		raw: { [EXPECTED_PRICE_KEY]: { amount: input.amount, currency: input.currency, ...(input.setupFee ? { setupFee: input.setupFee } : {}) }, started_at: new Date().toISOString() },
	});
}

/**
 * Report a subscription as PayPal describes it, when it is one of ours.
 *
 * Ours means a stored row: the server makes one when it starts a subscription
 * ({@link rememberStartedSubscription}), and every subscription from before
 * has one. The buyer, the product and the plan are the row's, never PayPal's
 * word: a subscription made in a browser with the public client id, or from
 * PayPal's own plan link, has no row and is refused, and one revised onto
 * another plan keeps the product it was sold as.
 *
 * A row still pending leaves that state only once PayPal shows the
 * subscription bills the price the server asked for (./checks.ts
 * `subscriptionBills`): from `payment` (a sale just made), its billing cycles,
 * or its last payment. Until something shows the price it stays pending.
 *
 * Returns null, without writing, for a refusal. With `opened`, the plan was
 * just bought (core announces it).
 */
export async function reportPayPalSubscription(
	supabase: SupabaseClient,
	resource: Record<string, unknown>,
	opts: { opened?: boolean; payment?: Price | null } = {},
): Promise<PaymentSubscriptionRow | null> {
	const sub = resource as unknown as PayPalSubscription;
	const id = str(sub.id);
	if (!id) return null;
	const existing = await readSubscription(supabase, id);
	const refuse = async (reason: string, detail?: unknown): Promise<null> => {
		await recordRefusedPayment(supabase, { provider: PAYPAL, kind: "subscription", id, reason, detail: detail ?? { subscription: resource } });
		return null;
	};
	if (!existing || existing.provider !== PAYPAL) {
		return refuse("not_started_here: no subscription of ours has this id");
	}
	// Turned into a prepaid period after a won dispute: PayPal's view of the
	// subscription (cancelled) no longer says what the account holds.
	if (existing.auto_renews === false) return existing;

	const userId = existing.user_id;
	const productId = existing.product_id;
	const fromCustom = userIdFromCustomId(sub.custom_id);
	if (fromCustom && fromCustom !== userId) {
		return refuse("buyer: the subscription names another account");
	}
	const planId = existing.provider_plan_id ?? str(sub.plan_id);
	if (!planId) {
		console.warn("[paypal-payment] subscription for an unknown plan; ignoring", { id });
		return null;
	}
	const seenPlan = str(sub.plan_id);
	if (seenPlan && seenPlan !== planId) {
		// Revised onto another plan from outside: it stays the product it was sold as.
		await refuse(`plan: now on ${seenPlan}, sold as ${planId}; the product is unchanged`);
	}

	const expected = expectedPriceFromRaw(await readStoredRaw(supabase, "payment_subscriptions", id));
	let status = str(sub.status) ? paypalSubscriptionStatus(sub.status) : ((existing.status as SubscriptionStatus | undefined) ?? "pending");
	const unproven = normalizeSubscriptionStatus(existing.status) === "pending";
	if (unproven && status !== "pending") {
		if (!expected) return refuse("not_started_here: a pending subscription with no price of ours");
		if (seenPlan && seenPlan !== planId) return null;
		let plan = sub.plan ?? null;
		let lastPayment = sub.billing_info?.last_payment?.amount ?? null;
		// With a setup fee one payment does not say what every month bills.
		if ((!opts.payment || expected.setupFee) && !plan?.billing_cycles?.length) {
			try {
				const shown = await getSubscriptionWithPlan(id);
				plan = shown.plan ?? null;
				lastPayment = shown.billing_info?.last_payment?.amount ?? lastPayment;
			} catch (err) {
				console.warn("[paypal-payment] subscription price read failed:", err instanceof Error ? err.message : err);
			}
		}
		const bills = subscriptionBills(expected, { payment: opts.payment, plan, lastPayment });
		if (bills === false) {
			return refuse(`amount: it does not bill ${expected.amount} ${expected.currency}`, {
				expected,
				payment: opts.payment ?? null,
				plan,
				lastPayment,
				subscription: resource,
			});
		}
		if (bills === null) {
			// Nothing says what it bills yet: its first payment (a sale event) will.
			console.info("[paypal-payment] subscription price not shown yet; left pending", { id });
			status = "pending";
		}
	} else if (expected && opts.payment && subscriptionBills(expected, { payment: opts.payment }) === false) {
		// A running subscription billed another amount (revised from outside): for the owner to see.
		await refuse(`renewal_amount: billed ${opts.payment.amount} ${opts.payment.currency}, sold at ${expected.amount} ${expected.currency}; access unchanged`);
	}

	const lastPayment = str(sub.billing_info?.last_payment?.time);
	let periodEnd =
		str(sub.billing_info?.next_billing_time) ??
		(lastPayment ? periodEndAfterPayment(lastPayment)?.toISOString() : null) ??
		existing.current_period_end ??
		null;
	// A subscription already recorded as cancelled never gains time by PayPal
	// saying "cancelled" again: after a refund or a dispute its access ended on
	// the spot, and the last payment's month must not bring it back.
	if (
		status === "cancelled" &&
		existing.current_period_end &&
		normalizeSubscriptionStatus(existing.status) === "cancelled" &&
		(!periodEnd || Date.parse(existing.current_period_end) < Date.parse(periodEnd))
	) {
		periodEnd = existing.current_period_end;
	}
	return reportSubscription(
		supabase,
		{
			provider: PAYPAL,
			id,
			userId,
			productId,
			providerPlanId: planId,
			status,
			currentPeriodEnd: periodEnd,
			startedAt: str(sub.start_time) ?? existing.started_at ?? undefined,
			cancelledAt: status === "cancelled" ? (existing.cancelled_at ?? str(sub.status_update_time)) : undefined,
			autoRenews: true,
			// The price asked for stays with the row, whatever PayPal sends.
			raw: expected ? { ...resource, [EXPECTED_PRICE_KEY]: expected } : resource,
		},
		{ opened: opts.opened && status !== "pending" },
	);
}

// ── Events ────────────────────────────────────────────────────────────────────

async function handleSubscriptionEvent(supabase: SupabaseClient, event: PayPalWebhookEvent): Promise<void> {
	await reportPayPalSubscription(supabase, event.resource ?? {}, {
		opened: event.event_type.toUpperCase() === "BILLING.SUBSCRIPTION.ACTIVATED",
	});
}

async function handleSaleEvent(supabase: SupabaseClient, event: PayPalWebhookEvent): Promise<void> {
	const resource = event.resource ?? {};
	const type = event.event_type.toUpperCase();
	const refund = type === "PAYMENT.SALE.REFUNDED" || type === "PAYMENT.SALE.REVERSED";
	let subscriptionId = subscriptionIdFromEvent(event);
	// For a refund the resource is the refund, not the sale: it names the sale,
	// and only the sale knows its subscription and when it was paid.
	let saleTime: string | null = refund ? null : (str(resource.create_time) ?? event.create_time ?? null);
	let saleState: string | null = null;
	const saleId = refund ? saleIdFromRefund(resource) : null;
	if (saleId) {
		try {
			const sale = await getSale(saleId);
			subscriptionId = str(sale.billing_agreement_id) ?? subscriptionId;
			saleTime = sale.create_time ?? null;
			saleState = str(sale.state);
		} catch (err) {
			console.warn("[paypal-payment] sale read failed:", err instanceof Error ? err.message : err);
		}
	}
	if (!subscriptionId) {
		console.info("[paypal-payment] sale outside a subscription; ignoring", { eventId: event.id });
		return;
	}
	// The sale carries little; PayPal's current view of the subscription has
	// the next billing time and start time this needs.
	let sub: PayPalSubscription | null = null;
	try {
		sub = await getSubscription(subscriptionId);
	} catch (err) {
		console.warn("[paypal-payment] subscription read failed; using stored row", err instanceof Error ? err.message : err);
	}
	// A payment just made says what the subscription bills (./checks.ts).
	const saleAmount = resource.amount as { total?: unknown; currency?: unknown } | undefined;
	const payment: Price | null =
		type === "PAYMENT.SALE.COMPLETED" && saleAmount ? { amount: saleAmount.total, currency: str(saleAmount.currency) } : null;
	const row = sub
		? await reportPayPalSubscription(supabase, sub as unknown as Record<string, unknown>, { payment })
		: await readSubscription(supabase, subscriptionId);
	if (!row) return;
	// Not shown to bill our price: nothing to extend or announce.
	if (!refund && normalizeSubscriptionStatus(row.status) === "pending") return;

	// Other sale events (pending, denied) only refresh the subscription above.
	if (!refund && type !== "PAYMENT.SALE.COMPLETED") return;
	if (type === "PAYMENT.SALE.REFUNDED") {
		// Part of the money went back, or the month it paid for is over: the buyer keeps what they have.
		if (saleState?.toLowerCase() === "partially_refunded" || saleMonthIsOver(saleTime)) {
			console.info("[paypal-payment] refund that takes nothing back", { eventId: event.id, saleState });
			return;
		}
	}
	// A refund or a reversal ends the plan: PayPal must not bill it again. (A
	// prepaid period, a won dispute's, has no billing left to stop.)
	if (refund && row.auto_renews !== false) {
		await stopPayPalBilling(subscriptionId, type === "PAYMENT.SALE.REFUNDED" ? "Payment refunded" : "Payment reversed");
	}
	const startTime = sub?.start_time ?? row.started_at;
	const total = Number((resource.amount as { total?: unknown } | undefined)?.total ?? 0);
	await reportSubscriptionPayment(supabase, row, {
		kind: refund ? "refunded" : "paid",
		opening: isOpeningPayment(saleTime, startTime),
		amount: total,
		// With a fresh read the subscription row already has PayPal's next
		// billing time; without one, extend access from the payment itself.
		paidAt: !refund && !sub ? saleTime : null,
	});
}

async function handleCaptureEvent(supabase: SupabaseClient, event: PayPalWebhookEvent): Promise<void> {
	const resource = event.resource ?? {};
	let orderId = orderIdFromCapture(resource);
	let existing = orderId ? await readOrder(supabase, orderId) : null;
	if (!orderId) {
		// A refund or reversal is its own resource; its `up` link names the capture.
		const captureId = captureIdFromRefund(resource);
		if (captureId) {
			existing = await readOrderByPaymentRef(supabase, PAYPAL, captureId);
			orderId = existing?.id ?? null;
			if (!orderId) {
				try {
					orderId = orderIdFromCapture((await getCapture(captureId)) as unknown as Record<string, unknown>);
				} catch (err) {
					console.warn("[paypal-payment] capture read failed:", err instanceof Error ? err.message : err);
				}
				if (orderId) existing = await readOrder(supabase, orderId);
			}
		}
	}
	if (!orderId) {
		console.info("[paypal-payment] capture without an order id; ignoring", { eventId: event.id });
		return;
	}
	const type = event.event_type.toUpperCase();
	// Only an order our server started has a row (./orders.ts). One made in a
	// browser with the public client id names any product and buyer it likes.
	if (!existing || existing.provider !== PAYPAL) {
		if (type === "PAYMENT.CAPTURE.COMPLETED") {
			await recordRefusedPayment(supabase, {
				provider: PAYPAL,
				kind: "order",
				id: orderId,
				reason: "not_started_here: a payment for an order that is not ours; nothing granted",
				detail: { capture: resource },
			});
		} else {
			console.info("[paypal-payment] capture event for an order we do not hold; ignoring", { eventId: event.id, orderId });
		}
		return;
	}
	const userId = existing.user_id;
	const productId = existing.product_id;

	if (type === "PAYMENT.CAPTURE.REFUNDED") {
		// Part of the money went back: the buyer keeps what they bought.
		const captureId = captureIdFromRefund(resource) ?? existing?.payment_ref ?? null;
		if (captureId) {
			try {
				if (((await getCapture(captureId)).status ?? "").toUpperCase() === "PARTIALLY_REFUNDED") {
					console.info("[paypal-payment] partial refund; nothing to take back", { eventId: event.id, orderId });
					return;
				}
			} catch (err) {
				console.warn("[paypal-payment] capture read failed:", err instanceof Error ? err.message : err);
			}
		}
	}
	const amount = resource.amount as { value?: string; currency_code?: string } | undefined;
	const base = { provider: PAYPAL, id: orderId, userId, productId, raw: resource };
	if (type === "PAYMENT.CAPTURE.COMPLETED") {
		// Paid already by this same capture (the capture route checked it): only a repeat.
		const repeat = normalizeOrderStatus(existing.status) === "paid" && !!existing.payment_ref && existing.payment_ref === str(resource.id);
		if (!repeat) {
			const refuse = (reason: string, detail: Record<string, unknown>) =>
				recordRefusedPayment(supabase, { provider: PAYPAL, kind: "order", id: orderId, reason, detail: { ...detail, capture: resource } });
			if (!(await saleEntry(productId, { evenOffSale: true, supabase }))) {
				await refuse("product: not a product we sell; nothing granted", { productId });
				return;
			}
			// Thrown when PayPal cannot be read: the event is delivered again.
			const order = await getOrder(orderId);
			const expected = await expectedPayPalOrder(supabase, existing);
			const mismatch = orderMismatch(expected, { order, capture: resource as { amount?: { value?: string; currency_code?: string }; custom_id?: string } });
			if (mismatch) {
				await refuse(`${mismatch}; captured, nothing granted`, { expected, order });
				return;
			}
		}
		await reportOrder(supabase, {
			...base,
			status: "paid",
			amount: amount?.value ?? null,
			currency: amount?.currency_code ?? null,
			paymentRef: str(resource.id),
			paidAt: str(resource.create_time) ?? event.create_time ?? new Date().toISOString(),
		});
	} else if (type === "PAYMENT.CAPTURE.REFUNDED" || type === "PAYMENT.CAPTURE.REVERSED") {
		await reportOrder(supabase, {
			...base,
			status: existing ? normalizeOrderStatus(existing.status) : "paid",
			reversedAt: new Date().toISOString(),
			reversal: type === "PAYMENT.CAPTURE.REFUNDED" ? "refund" : "dispute",
		});
	} else if (type === "PAYMENT.CAPTURE.DECLINED") {
		await reportOrder(supabase, { ...base, status: "voided" });
	}
}

/**
 * A dispute opened (CUSTOMER.DISPUTE.CREATED) or closed (…RESOLVED). Opened:
 * what the disputed payment bought is taken back, and a subscription's billing
 * stops. Closed in our favour: it is given back (a subscription as a prepaid
 * period, core's `reportDisputeWonOnSubscription`). Closed any other way, what
 * was taken stays taken. Updates in between change nothing.
 */
async function handleDisputeEvent(supabase: SupabaseClient, event: PayPalWebhookEvent): Promise<void> {
	const type = event.event_type.toUpperCase();
	const opened = type === "CUSTOMER.DISPUTE.CREATED";
	if (!opened && type !== "CUSTOMER.DISPUTE.RESOLVED") return;

	let dispute = (event.resource ?? {}) as PayPalDispute;
	const disputeId = str(dispute.dispute_id);
	if (disputeId) {
		// PayPal's current view, when the app may read disputes; else the event's own copy.
		try {
			dispute = await getDispute(disputeId);
		} catch (err) {
			console.warn("[paypal-payment] dispute read failed; using the event's copy", err instanceof Error ? err.message : err);
		}
	}
	const transactionId = disputedTransactionId(dispute);
	if (!transactionId) {
		console.info("[paypal-payment] dispute with no payment to match; ignoring", { eventId: event.id });
		return;
	}
	const won = !opened && paypalDisputeWon(dispute);
	if (!opened && !won) {
		console.info("[paypal-payment] dispute closed, not in our favour; nothing to give back", { eventId: event.id });
		return;
	}

	// A one-time purchase: the disputed payment is its capture.
	const order = await readOrderByPaymentRef(supabase, PAYPAL, transactionId);
	if (order) {
		if (won) {
			await reportDisputeWonOnOrder(supabase, order);
		} else if (!order.reversed_at) {
			await reportOrder(supabase, {
				provider: PAYPAL,
				id: order.id,
				userId: order.user_id,
				productId: order.product_id,
				status: normalizeOrderStatus(order.status),
				reversedAt: new Date().toISOString(),
				reversal: "dispute",
			});
		}
		return;
	}

	// A subscription payment: the disputed payment is a sale under it.
	let sale: PayPalSale;
	try {
		sale = await getSale(transactionId);
	} catch (err) {
		if (err instanceof PayPalApiError && err.status === 404) {
			console.info("[paypal-payment] dispute over a payment we do not hold; ignoring", { eventId: event.id });
			return;
		}
		throw err;
	}
	const subscriptionId = str(sale.billing_agreement_id);
	const row = subscriptionId ? await readSubscription(supabase, subscriptionId) : null;
	if (!subscriptionId || !row) {
		console.info("[paypal-payment] dispute over a payment outside our subscriptions; ignoring", { eventId: event.id });
		return;
	}
	// Given back already, or a prepaid period: PayPal has nothing left to bill.
	if (row.auto_renews !== false) await stopPayPalBilling(subscriptionId, "Payment disputed");

	if (opened) {
		await reportSubscriptionPayment(supabase, row, {
			kind: "refunded",
			opening: isOpeningPayment(sale.create_time, row.started_at),
		});
		return;
	}

	// Won. What the buyer had paid through: a month from the disputed payment,
	// or from a later one PayPal still shows as the last.
	let lastPayment: string | null = null;
	try {
		lastPayment = str((await getSubscription(subscriptionId)).billing_info?.last_payment?.time);
	} catch (err) {
		console.warn("[paypal-payment] subscription read failed:", err instanceof Error ? err.message : err);
	}
	const paidThrough =
		[sale.create_time, lastPayment]
			.map((time) => (time ? (periodEndAfterPayment(time, 0)?.toISOString() ?? null) : null))
			.filter((v): v is string => !!v)
			.sort()
			.pop() ?? null;
	const total = Number(sale.amount?.total ?? 0);
	await reportDisputeWonOnSubscription(supabase, row, {
		paidThrough,
		takenAt: str(dispute.create_time),
		amount: Number.isFinite(total) ? total : null,
		raw: { restored_after_dispute: disputeId, sale },
	});
}

/** Apply one event against `supabase`. Throws when it could not be applied. */
export async function applyPayPalEvent(supabase: SupabaseClient, event: PayPalWebhookEvent): Promise<void> {
	switch (paypalEventKind(event.event_type)) {
		case "subscription":
			await handleSubscriptionEvent(supabase, event);
			return;
		case "sale":
			await handleSaleEvent(supabase, event);
			return;
		case "capture":
			await handleCaptureEvent(supabase, event);
			return;
		case "dispute":
			await handleDisputeEvent(supabase, event);
			return;
		default:
			console.info("[paypal-payment] unhandled event type", { type: event.event_type, id: event.id });
	}
}

/**
 * Apply one PayPal webhook event. Unknown types are logged and skipped. False
 * when the event could not be applied, so the route can let PayPal deliver it
 * again.
 */
export async function handlePayPalEvent(event: PayPalWebhookEvent): Promise<boolean> {
	if (!event?.event_type) return true;
	try {
		await applyPayPalEvent(getServiceSupabase(), event);
		return true;
	} catch (err) {
		console.error("[paypal-payment] event handling failed", { type: event.event_type, id: event.id }, err);
		return false;
	}
}
