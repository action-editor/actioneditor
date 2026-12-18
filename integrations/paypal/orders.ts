/**
 * A one-time PayPal purchase from start to paid. Server only.
 *
 * 1. `startPayPalOrder`: PayPal makes the order at our price, and a pending
 *    `payment_orders` row keeps what was asked for (buyer, product, amount,
 *    currency, and the account PayPal says the money goes to).
 * 2. `capturePayPalOrder`: only an order with such a row is captured, and only
 *    while PayPal still shows it as it was started; it is paid only when the
 *    capture is for that same money (./checks.ts). An order made, changed or
 *    captured from a browser with our public client id fails one of these and
 *    grants nothing. Nothing is refunded here: a refusal is recorded for the
 *    owner (core's `recordRefusedPayment`).
 *
 * The webhook's capture events (./events.ts) apply the same checks.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { saleEntry } from "@/lib/access/store";
import { type PaymentOrderRow, readOrder, readStoredRaw, recordRefusedPayment, reportOrder } from "@/lib/payments";
import type { CatalogEntry } from "@/lib/payments/catalog";
import { captureOrder, createOrder, getOrder, type PayPalCapture, type PayPalOrder, PayPalApiError } from "./api";
import { type ExpectedOrder, ORDER_STARTED_KEY, orderMismatch, PAYPAL, payeeFromRaw } from "./checks";

/** Make the PayPal order for `entry` and keep what was asked for. Throws when PayPal or the row fails: no id is handed out without its row. */
export async function startPayPalOrder(
	supabase: SupabaseClient,
	input: { userId: string; entry: CatalogEntry },
): Promise<PayPalOrder> {
	const { userId, entry } = input;
	const order = await createOrder({
		productId: entry.productId,
		customId: userId,
		amount: entry.amount,
		currency: entry.currency,
		description: entry.key === "ACCESS" ? entry.name : `${entry.name} (Content Rewards AI)`,
	});
	await reportOrder(supabase, {
		provider: PAYPAL,
		id: order.id,
		userId,
		productId: entry.productId,
		status: "pending",
		amount: entry.amount,
		currency: entry.currency,
		raw: {
			[ORDER_STARTED_KEY]: {
				amount: entry.amount,
				currency: entry.currency,
				payee_merchant_id: order.purchase_units?.[0]?.payee?.merchant_id ?? null,
				at: new Date().toISOString(),
			},
		},
	});
	return order;
}

/** What the server asked for when it started the order `row` is for. */
export async function expectedPayPalOrder(supabase: SupabaseClient, row: PaymentOrderRow): Promise<ExpectedOrder> {
	return {
		userId: row.user_id,
		productId: row.product_id,
		amount: row.amount,
		currency: row.currency,
		payeeMerchantId: payeeFromRaw(await readStoredRaw(supabase, "payment_orders", row.id)),
	};
}

export type CaptureResult =
	| { ok: true; order: PayPalOrder }
	| { ok: false; status: number; error: string; paypalStatus?: string };

/**
 * Capture `orderId` for `userId` and report it paid. Refuses, without
 * capturing, an order the server did not start for this account or that no
 * longer matches what was started; refuses, without granting, a capture for
 * other money.
 */
export async function capturePayPalOrder(
	supabase: SupabaseClient,
	input: { userId: string; orderId: string },
): Promise<CaptureResult> {
	const { userId, orderId } = input;
	let row: PaymentOrderRow | null;
	try {
		row = await readOrder(supabase, orderId);
	} catch (err) {
		console.error("[paypal/orders/capture] order row read failed", err);
		return { ok: false, status: 500, error: "Could not read the order" };
	}
	if (!row || row.provider !== PAYPAL) {
		await recordRefusedPayment(supabase, {
			provider: PAYPAL,
			kind: "order",
			id: orderId,
			reason: "not_started_here: no order of ours has this id; not captured",
			detail: { askedBy: userId },
		});
		return { ok: false, status: 400, error: "This order was not started here. Start the purchase again." };
	}
	if (row.user_id !== userId) return { ok: false, status: 403, error: "This order belongs to another account" };
	// Approved already: an access product taken off sale since still completes.
	if (!(await saleEntry(row.product_id, { evenOffSale: true, supabase }))) {
		return { ok: false, status: 400, error: "Order is not for a product we sell" };
	}
	let expected: ExpectedOrder;
	try {
		expected = await expectedPayPalOrder(supabase, row);
	} catch (err) {
		console.error("[paypal/orders/capture] order row read failed", err);
		return { ok: false, status: 500, error: "Could not read the order" };
	}
	const refuse = async (reason: string, order: PayPalOrder, error: string): Promise<CaptureResult> => {
		await recordRefusedPayment(supabase, { provider: PAYPAL, kind: "order", id: orderId, reason, detail: { expected, order } });
		return { ok: false, status: 400, error };
	};

	let order: PayPalOrder;
	try {
		order = await getOrder(orderId);
	} catch (err) {
		console.error("[paypal/orders/capture] read failed", err);
		return { ok: false, status: 502, error: "Could not read the PayPal order" };
	}
	// Before any money moves: the order must still be what the server started.
	const before = orderMismatch(expected, { order });
	if (before) return refuse(`${before}; not captured`, order, "This order does not match what was started. Start the purchase again.");

	if (order.status !== "COMPLETED") {
		try {
			const captured = await captureOrder(orderId);
			// A short answer leaves the amount and product out: read the order for them.
			order = captured.purchase_units?.[0]?.amount && captured.purchase_units[0].reference_id ? captured : await getOrder(orderId);
		} catch (err) {
			// ORDER_ALREADY_CAPTURED (422): read it instead, so a double click still unlocks.
			if (err instanceof PayPalApiError && err.status === 422 && err.body.includes("ORDER_ALREADY_CAPTURED")) {
				try {
					order = await getOrder(orderId);
				} catch (readErr) {
					console.error("[paypal/orders/capture] read failed", readErr);
					return { ok: false, status: 502, error: "Could not read the PayPal order" };
				}
			} else {
				console.error("[paypal/orders/capture] capture failed", err);
				return { ok: false, status: 502, error: "PayPal could not capture the payment" };
			}
		}
	}

	const unit = order.purchase_units?.[0];
	const capture: PayPalCapture | undefined =
		unit?.payments?.captures?.find((c) => c.status === "COMPLETED") ?? unit?.payments?.captures?.[0];
	if (order.status !== "COMPLETED" || !capture || capture.status !== "COMPLETED") {
		return { ok: false, status: 402, error: "Payment not completed", paypalStatus: order.status };
	}
	// The money that moved must be the price, to the same account: the order could have been changed in between.
	const after = orderMismatch(expected, { order, capture });
	if (after) return refuse(`${after}; captured, nothing granted`, order, "The payment does not match the price. Contact support; nothing was unlocked.");

	try {
		await reportOrder(supabase, {
			provider: PAYPAL,
			id: orderId,
			userId,
			productId: row.product_id,
			status: "paid",
			amount: capture.amount?.value ?? null,
			currency: capture.amount?.currency_code ?? null,
			paymentRef: capture.id,
			paidAt: capture.create_time ?? capture.update_time ?? new Date().toISOString(),
			raw: order,
		});
	} catch (err) {
		console.error("[paypal/orders/capture] write failed", err);
		return { ok: false, status: 500, error: "Could not record the order" };
	}
	return { ok: true, order };
}
