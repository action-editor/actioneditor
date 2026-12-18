/**
 * Payment rows as the plan sync understands them.
 * Pure and browser-safe: no provider client, no Supabase.
 *
 * Core keeps its own status words in `payment_subscriptions.status` and
 * `payment_orders.status`; each payment method maps its provider's words onto
 * them when it reports. `statusGrantsPlanAccess` (lib/plan/tiers.ts) accepts
 * `active`, `trialing`, `past_due` and `completed`: everything here lands on
 * one of those or on a word that grants nothing.
 */

/** A subscription as core stores it. */
export type SubscriptionStatus = "pending" | "active" | "past_due" | "cancelled" | "expired";

/** A one-time order as core stores it. */
export type OrderStatus = "pending" | "paid" | "voided";

/** Membership id prefixes for rows from payment_subscriptions / payment_orders. */
export const PAYMENT_SUBSCRIPTION_MEMBERSHIP = "payment_sub:";
export const PAYMENT_ORDER_MEMBERSHIP = "payment_order:";

export function isPaymentMembershipId(id: string | null | undefined): boolean {
	return (
		typeof id === "string" &&
		(id.startsWith(PAYMENT_SUBSCRIPTION_MEMBERSHIP) || id.startsWith(PAYMENT_ORDER_MEMBERSHIP))
	);
}

/**
 * Core's word for a stored subscription status. Rows the PayPal code wrote
 * before the move hold PayPal's upper-case words; they read the same.
 */
export function normalizeSubscriptionStatus(status: string | null | undefined): SubscriptionStatus | "unknown" {
	switch ((status ?? "").trim().toLowerCase()) {
		case "active":
			return "active";
		case "past_due":
		case "suspended":
			return "past_due";
		case "cancelled":
		case "canceled":
			return "cancelled";
		case "expired":
			return "expired";
		case "pending":
		case "approval_pending":
		case "approved":
			return "pending";
		default:
			return "unknown";
	}
}

/** Core's word for a stored order status (`COMPLETED` from before the move reads as paid). */
export function normalizeOrderStatus(status: string | null | undefined): OrderStatus {
	switch ((status ?? "").trim().toLowerCase()) {
		case "paid":
		case "completed":
			return "paid";
		case "voided":
			return "voided";
		default:
			return "pending";
	}
}

function stillInPeriod(currentPeriodEnd: string | Date | null | undefined, now: Date): boolean {
	if (!currentPeriodEnd) return false;
	const end = currentPeriodEnd instanceof Date ? currentPeriodEnd : new Date(currentPeriodEnd);
	return Number.isFinite(end.getTime()) && end.getTime() > now.getTime();
}

/**
 * What a subscription row grants right now. An active subscription that
 * renews itself grants until the provider says otherwise; a prepaid period
 * (`auto_renews` false) only until it ends. A cancelled one keeps access to
 * the end of the period already paid for; a past-due one is past due while in
 * period.
 */
export function subscriptionAccessStatus(
	row: { status?: string | null; current_period_end?: string | Date | null; auto_renews?: boolean | null },
	now: Date = new Date(),
): string {
	const end = row.current_period_end ?? null;
	switch (normalizeSubscriptionStatus(row.status)) {
		case "active":
			if (row.auto_renews === false && !stillInPeriod(end, now)) return "expired";
			return "active";
		case "past_due":
			return stillInPeriod(end, now) ? "past_due" : "expired";
		case "cancelled":
			return stillInPeriod(end, now) ? "active" : "canceled";
		case "expired":
			return "expired";
		case "pending":
			return "pending";
		default:
			return "unknown";
	}
}

/** What a one-time order row grants: paid and not reversed. */
export function orderAccessStatus(
	row: { status?: string | null; reversed_at?: string | null } | null | undefined,
): string {
	if (!row) return "unknown";
	if (normalizeOrderStatus(row.status) !== "paid") return "pending";
	return row.reversed_at ? "refunded" : "completed";
}

/**
 * When a month paid at `paidAt` ends: a month on, plus `graceDays` (three for
 * a renewing plan, so a late retry does not drop the account; none for a
 * prepaid period).
 */
export function periodEndAfterPayment(paidAt: string | Date, graceDays = 3): Date | null {
	const start = paidAt instanceof Date ? new Date(paidAt.getTime()) : new Date(paidAt);
	if (!Number.isFinite(start.getTime())) return null;
	const end = new Date(start.getTime());
	end.setUTCMonth(end.getUTCMonth() + 1);
	end.setUTCDate(end.getUTCDate() + graceDays);
	return end;
}

/** The free days a buyer gets on top of what they lost, when a dispute over their payment ends in our favour. */
export const DISPUTE_WON_BONUS_DAYS = 14;

/**
 * Until when access runs once a dispute is won: the days the buyer had paid
 * for and lost (from when access was taken to the end of the paid period)
 * start again from `now`, plus {@link DISPUTE_WON_BONUS_DAYS}.
 */
export function restoredAccessEnd(opts: {
	paidThrough: string | Date | null | undefined;
	takenAt: string | Date | null | undefined;
	now: Date;
}): string {
	const time = (v: string | Date | null | undefined) => (v ? (v instanceof Date ? v.getTime() : Date.parse(v)) : Number.NaN);
	const paidThrough = time(opts.paidThrough);
	const takenAt = time(opts.takenAt);
	const lost = Number.isFinite(paidThrough) && Number.isFinite(takenAt) ? Math.max(0, paidThrough - takenAt) : 0;
	return new Date(opts.now.getTime() + lost + DISPUTE_WON_BONUS_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

/** A `payment_subscriptions` row. */
export interface PaymentSubscriptionRow {
	id: string;
	provider: string;
	user_id: string;
	product_id: string;
	provider_plan_id: string | null;
	status: string;
	current_period_end: string | null;
	started_at: string | null;
	cancelled_at: string | null;
	auto_renews: boolean;
}

/** A `payment_orders` row. */
export interface PaymentOrderRow {
	id: string;
	provider: string;
	user_id: string;
	product_id: string;
	status: string;
	amount: number | string | null;
	currency: string | null;
	payment_ref: string | null;
	paid_at: string | null;
	reversed_at: string | null;
	reversal: string | null;
}

export const SUBSCRIPTION_COLUMNS =
	"id, provider, user_id, product_id, provider_plan_id, status, current_period_end, started_at, cancelled_at, auto_renews";
export const ORDER_COLUMNS =
	"id, provider, user_id, product_id, status, amount, currency, payment_ref, paid_at, reversed_at, reversal";
