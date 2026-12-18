/**
 * What a HighLevel invoice means for our order. Pure.
 *
 * HighLevel's words → core's: `paid` → paid, `void` → voided, `refunded` →
 * paid and reversed (a refund). Everything else (`draft`, `sent`,
 * `payment_processing`, `partially_paid`, …) leaves the order pending.
 *
 * An invoice only counts when it is the one we made: in the configured
 * location, for the order's amount and currency, in the mode the install is
 * in. Invoices carry no metadata, so the invoice id saved on the order is the
 * match; the order id in the invoice's name is for people reading HighLevel,
 * and for finding an invoice whose creation timed out.
 */

import type { HighLevelInvoice } from "./api";

/** What we keep on the order (`payment_orders.raw`). */
export interface HighLevelOrderRaw {
	invoiceName: string;
	invoiceId: string | null;
	invoiceUrl: string | null;
	locationId: string;
	liveMode: boolean;
	/** HighLevel's last word on the invoice, for support. */
	invoiceStatus?: string | null;
}

export type InvoiceOutcome =
	| { kind: "pending" }
	| { kind: "paid"; paidAt: string }
	| { kind: "refunded"; paidAt: string; reversedAt: string }
	| { kind: "voided" }
	/** Not the invoice this order made: wrong location, amount, currency or mode. Never grants anything. */
	| { kind: "mismatch"; reason: string };

/** Pure: the invoice's name, which carries our order id. */
export function invoiceNameFor(orderId: string, productName: string): string {
	const product = productName.trim().slice(0, 120) || "Purchase";
	return `${product} · order ${orderId}`;
}

/** Pure: whether an invoice's name is this order's. */
export function invoiceIsForOrder(invoice: Pick<HighLevelInvoice, "name">, orderId: string): boolean {
	return typeof invoice.name === "string" && invoice.name.endsWith(`· order ${orderId}`);
}

const CENT = 0.005;

/** Pure: what the invoice says about the order. */
export function invoiceOutcome(
	invoice: HighLevelInvoice,
	expected: { locationId: string; amount: number; currency: string; liveMode: boolean },
	now: Date = new Date(),
): InvoiceOutcome {
	if (invoice.altId && invoice.altId !== expected.locationId) return { kind: "mismatch", reason: "another location" };
	if ((invoice.currency ?? "").toUpperCase() !== expected.currency.toUpperCase()) return { kind: "mismatch", reason: "another currency" };
	if (typeof invoice.total !== "number" || Math.abs(invoice.total - expected.amount) > CENT) {
		return { kind: "mismatch", reason: "another amount" };
	}
	if (typeof invoice.liveMode === "boolean" && invoice.liveMode !== expected.liveMode) {
		return { kind: "mismatch", reason: invoice.liveMode ? "a live invoice while the install is in test mode" : "a test invoice while the install is in live mode" };
	}
	const status = (invoice.status ?? "").toLowerCase();
	const paidAt = invoice.lastPaidAt || invoice.updatedAt || now.toISOString();
	if (status === "paid") {
		const paid = typeof invoice.amountPaid === "number" ? invoice.amountPaid : invoice.total;
		if (paid + CENT < expected.amount) return { kind: "pending" };
		return { kind: "paid", paidAt };
	}
	if (status === "refunded") return { kind: "refunded", paidAt, reversedAt: invoice.updatedAt || now.toISOString() };
	if (status === "void" || status === "voided") return { kind: "voided" };
	return { kind: "pending" };
}
