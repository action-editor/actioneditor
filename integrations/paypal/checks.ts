/**
 * What a PayPal payment must match before it grants anything. Pure.
 *
 * The client id is public, and PayPal's browser SDK can create, change and
 * capture an order (or start and revise a subscription) with nothing else. So
 * an order or subscription that names our product and a buyer proves nothing
 * by itself: it grants only when our server started it (a stored row) and what
 * PayPal says was paid is what the server asked for then: the same product,
 * buyer, amount, currency and receiving account.
 *
 * Money is compared in cents, from decimal strings, never as floats.
 */

import type { PayPalMoney, PayPalOrder } from "./api";

/** The `provider` PayPal's rows carry. */
export const PAYPAL = "paypal";

/** A stored or reported amount in cents: "97.00", "97.5", 97. Null when it is not a plain amount of at most two places. */
export function moneyCents(value: unknown): number | null {
	if (typeof value === "number") {
		if (!Number.isFinite(value) || value < 0) return null;
		const cents = Math.round(value * 100);
		return Math.abs(value * 100 - cents) < 1e-6 ? cents : null;
	}
	if (typeof value !== "string") return null;
	const match = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(value.trim());
	if (!match) return null;
	return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

export interface Price {
	/** Decimal string or a stored number. */
	amount: unknown;
	currency: string | null | undefined;
}

/** Whether two prices are the same money: equal cents, same currency. Unknown on either side is not the same. */
export function samePrice(a: Price, b: Price): boolean {
	const ac = moneyCents(a.amount);
	const bc = moneyCents(b.amount);
	const acur = (a.currency ?? "").trim().toUpperCase();
	const bcur = (b.currency ?? "").trim().toUpperCase();
	return ac !== null && ac === bc && acur !== "" && acur === bcur;
}

const show = (p: Price): string => `${p.amount ?? "?"} ${p.currency ?? "?"}`;

/** What the server asked PayPal for when it started an order. */
export interface ExpectedOrder {
	userId: string;
	productId: string;
	amount: unknown;
	currency: string | null;
	/** The account the money goes to, as PayPal named it when the order was made. Null when it did not say. */
	payeeMerchantId: string | null;
}

export interface SeenCapture {
	amount?: PayPalMoney;
	custom_id?: string;
}

/**
 * Why an order (as PayPal shows it now) or its capture is not the order the
 * server started, or null when it is. Either may be left out; what is given
 * is checked in full.
 */
export function orderMismatch(
	expected: ExpectedOrder,
	seen: { order?: PayPalOrder | null; capture?: SeenCapture | null },
): string | null {
	const price: Price = { amount: expected.amount, currency: expected.currency };
	if (seen.order) {
		const units = seen.order.purchase_units ?? [];
		if (units.length !== 1) return `units: the order has ${units.length} purchase units, ours has one`;
		const unit = units[0];
		if (unit.reference_id !== expected.productId) return `product: the order names ${unit.reference_id ?? "nothing"}`;
		if (unit.custom_id !== undefined && unit.custom_id !== expected.userId) return "buyer: the order names another account";
		const asked: Price = { amount: unit.amount?.value, currency: unit.amount?.currency_code };
		if (!samePrice(asked, price)) return `amount: the order is for ${show(asked)}, the price was ${show(price)}`;
		const payee = unit.payee?.merchant_id;
		if (expected.payeeMerchantId && payee && payee !== expected.payeeMerchantId) {
			return `payee: the money goes to ${payee}, not ${expected.payeeMerchantId}`;
		}
	}
	if (seen.capture) {
		const paid: Price = { amount: seen.capture.amount?.value, currency: seen.capture.amount?.currency_code };
		if (!samePrice(paid, price)) return `amount: ${show(paid)} was paid, the price was ${show(price)}`;
		if (seen.capture.custom_id !== undefined && seen.capture.custom_id !== expected.userId) {
			return "buyer: the payment names another account";
		}
	}
	return null;
}

/** A subscription's plan as `GET …/subscriptions/{id}?fields=plan` shows it, with any price the subscription overrides. */
export interface SeenPlan {
	billing_cycles?: Array<{
		tenure_type?: string;
		pricing_scheme?: { fixed_price?: PayPalMoney };
	}>;
	payment_preferences?: { setup_fee?: PayPalMoney };
}

/** What a subscription was sold at. */
export interface SubscriptionPrice extends Price {
	/** Paid once with the first month. */
	setupFee?: string;
}

/**
 * Whether what PayPal shows of a subscription says it bills `expected`:
 * `true`, `false`, or null when nothing shown says what it bills.
 *
 * In order: a payment just made (a sale event's amount), the subscription's
 * own billing cycles (every cycle must bill the price, so a cheap or free
 * first cycle fails), then its last payment.
 *
 * With a setup fee PayPal may take the fee with the first month or on its own, so a payment is the
 * month, the fee or both together; the cycles must bill the month and the fee shown must be ours.
 * Where PayPal shows no fee, only a payment that has it in proves it.
 */
export function subscriptionBills(
	expected: SubscriptionPrice,
	seen: { payment?: Price | null; plan?: SeenPlan | null; lastPayment?: PayPalMoney | null },
): boolean | null {
	const { setupFee, ...month } = expected;
	const cycles = seen.plan?.billing_cycles ?? [];
	if (setupFee) {
		const fee = moneyCents(setupFee) ?? 0;
		const starts: Price[] = [fee, fee + (moneyCents(month.amount) ?? 0)].map((cents) => ({ amount: cents / 100, currency: month.currency }));
		if (seen.payment && ![month, ...starts].some((p) => samePrice(seen.payment as Price, p))) return false;
		if (cycles.length > 0 && !subscriptionBills(month, { plan: seen.plan })) return false;
		const shown = seen.plan?.payment_preferences?.setup_fee;
		if (cycles.length > 0 && shown) return samePrice({ amount: shown.value, currency: shown.currency_code }, starts[0]);
		const paid = seen.payment ?? (seen.lastPayment ? { amount: seen.lastPayment.value, currency: seen.lastPayment.currency_code } : null);
		return paid && starts.some((p) => samePrice(paid, p)) ? true : null;
	}
	if (seen.payment) return samePrice(seen.payment, expected);
	if (cycles.length > 0) {
		return (
			cycles.some((c) => (c.tenure_type ?? "REGULAR").toUpperCase() === "REGULAR") &&
			cycles.every((c) =>
				samePrice({ amount: c.pricing_scheme?.fixed_price?.value, currency: c.pricing_scheme?.fixed_price?.currency_code }, expected),
			)
		);
	}
	if (seen.lastPayment?.value !== undefined) {
		return samePrice({ amount: seen.lastPayment.value, currency: seen.lastPayment.currency_code }, expected);
	}
	return null;
}

/** The price the server asked for, kept in a subscription row's `raw` under this key. */
export const EXPECTED_PRICE_KEY = "ae_expected_price";
/** What the server asked for, kept in a pending order row's `raw` under this key. */
export const ORDER_STARTED_KEY = "ae_started";

/** The price stored with a subscription row our server started, or null (a row from before, or not ours). */
export function expectedPriceFromRaw(raw: unknown): { amount: string; currency: string; setupFee?: string } | null {
	const kept = (raw as Record<string, unknown> | null | undefined)?.[EXPECTED_PRICE_KEY] as
		| { amount?: unknown; currency?: unknown; setupFee?: unknown }
		| undefined;
	if (!kept || typeof kept.amount !== "string" || typeof kept.currency !== "string") return null;
	if (moneyCents(kept.amount) === null) return null;
	return { amount: kept.amount, currency: kept.currency, ...(typeof kept.setupFee === "string" ? { setupFee: kept.setupFee } : {}) };
}

/** The receiving account stored with a pending order row, or null. */
export function payeeFromRaw(raw: unknown): string | null {
	const kept = (raw as Record<string, unknown> | null | undefined)?.[ORDER_STARTED_KEY] as { payee_merchant_id?: unknown } | undefined;
	return typeof kept?.payee_merchant_id === "string" && kept.payee_merchant_id ? kept.payee_merchant_id : null;
}
