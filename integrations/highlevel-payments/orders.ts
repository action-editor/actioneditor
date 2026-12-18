/**
 * A HighLevel payment from start to paid. Server only.
 *
 * 1. `startHighLevelOrder`: a pending `payment_orders` row first (so nothing
 *    HighLevel makes is ever untracked), then the buyer's contact, a draft
 *    invoice at the catalog's price, marked sent so its page takes payment.
 * 2. `reconcileHighLevelOrder`: read the invoice back from HighLevel and
 *    report what it says to core (lib/payments). The checkout sheet asks for
 *    this while the buyer pays; the sweep and the notify route ask for every
 *    pending order. A Private Integration gets no app webhooks, so reading
 *    back is how the install learns of a payment.
 *
 * Every call uses the operator's own token and location (./config.ts).
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { logPaymentEvent, reportOrder } from "@/lib/payments";
import type { CatalogEntry } from "@/lib/payments/catalog";
import { normalizeOrderStatus } from "@/lib/payments/status";
import {
	contactForEmail,
	createDraftInvoice,
	getInvoice,
	type HighLevelInvoice,
	HighLevelApiError,
	invoicePageUrl,
	listRecentInvoices,
	markInvoiceSent,
} from "./api";
import { HIGHLEVEL_PAYMENTS, type HighLevelPaymentsConfig } from "./config";
import { type HighLevelOrderRaw, invoiceIsForOrder, invoiceNameFor, invoiceOutcome } from "./events";

/** A pending order whose invoice never appeared after this long was never made: void it. */
const LOST_AFTER_MS = 60 * 60_000;
/** A buyer who opens checkout again within this time gets the same invoice. */
const REUSE_WITHIN_MS = 24 * 60 * 60_000;
/** The sweep looks at pending orders this recent. */
const SWEEP_WINDOW_MS = 30 * 24 * 60 * 60_000;

export interface HighLevelOrderRow {
	id: string;
	user_id: string;
	product_id: string;
	status: string;
	amount: number | string | null;
	currency: string | null;
	payment_ref: string | null;
	paid_at: string | null;
	reversed_at: string | null;
	raw: unknown;
	created_at: string;
}

const ROW_COLUMNS = "id, user_id, product_id, status, amount, currency, payment_ref, paid_at, reversed_at, raw, created_at";

function rawOf(row: Pick<HighLevelOrderRow, "raw">): HighLevelOrderRaw | null {
	const raw = row.raw as Partial<HighLevelOrderRaw> | null;
	if (!raw || typeof raw !== "object" || typeof raw.invoiceName !== "string" || typeof raw.locationId !== "string") return null;
	return {
		invoiceName: raw.invoiceName,
		invoiceId: typeof raw.invoiceId === "string" ? raw.invoiceId : null,
		invoiceUrl: typeof raw.invoiceUrl === "string" ? raw.invoiceUrl : null,
		locationId: raw.locationId,
		liveMode: raw.liveMode === true,
		invoiceStatus: typeof raw.invoiceStatus === "string" ? raw.invoiceStatus : null,
	};
}

export async function readHighLevelOrder(supabase: SupabaseClient, orderId: string): Promise<HighLevelOrderRow | null> {
	const { data, error } = await supabase
		.from("payment_orders")
		.select(ROW_COLUMNS)
		.eq("provider", HIGHLEVEL_PAYMENTS)
		.eq("id", orderId)
		.maybeSingle();
	if (error) throw new Error(`payment_orders read failed: ${error.message}`);
	return (data as HighLevelOrderRow | null) ?? null;
}

async function savePending(supabase: SupabaseClient, row: Pick<HighLevelOrderRow, "id" | "user_id" | "product_id">, raw: HighLevelOrderRaw, entry?: CatalogEntry) {
	await reportOrder(supabase, {
		provider: HIGHLEVEL_PAYMENTS,
		id: row.id,
		userId: row.user_id,
		productId: row.product_id,
		status: "pending",
		...(entry ? { amount: entry.amount, currency: entry.currency } : {}),
		paymentRef: raw.invoiceId,
		raw,
	});
}

export interface StartedOrder {
	orderId: string;
	/** Where the buyer pays; null while HighLevel is still making the invoice. */
	invoiceUrl: string | null;
}

/**
 * Start a purchase of `entry` for `userId`, billed to `email`. Reuses the
 * buyer's pending invoice for the same product from the last day.
 */
export async function startHighLevelOrder(
	supabase: SupabaseClient,
	config: HighLevelPaymentsConfig,
	opts: { userId: string; entry: CatalogEntry; itemName: string; email: string },
): Promise<StartedOrder> {
	const since = new Date(Date.now() - REUSE_WITHIN_MS).toISOString();
	const { data: open } = await supabase
		.from("payment_orders")
		.select(ROW_COLUMNS)
		.eq("provider", HIGHLEVEL_PAYMENTS)
		.eq("user_id", opts.userId)
		.eq("product_id", opts.entry.productId)
		.eq("status", "pending")
		.gte("created_at", since)
		.order("created_at", { ascending: false })
		.limit(1);
	const previous = (open as HighLevelOrderRow[] | null)?.[0];
	const previousRaw = previous ? rawOf(previous) : null;
	if (
		previous &&
		previousRaw?.invoiceUrl &&
		previousRaw.locationId === config.locationId &&
		previousRaw.liveMode === config.liveMode &&
		Number(previous.amount) === Number(opts.entry.amount)
	) {
		return { orderId: previous.id, invoiceUrl: previousRaw.invoiceUrl };
	}

	const orderId = `hlp_${randomUUID()}`;
	const row = { id: orderId, user_id: opts.userId, product_id: opts.entry.productId };
	const raw: HighLevelOrderRaw = {
		invoiceName: invoiceNameFor(orderId, opts.itemName),
		invoiceId: null,
		invoiceUrl: null,
		locationId: config.locationId,
		liveMode: config.liveMode,
	};
	await savePending(supabase, row, raw, opts.entry);

	let made: { id: string; url: string | null };
	try {
		const contact = await contactForEmail(config, opts.email);
		made = await createDraftInvoice(config, {
			name: raw.invoiceName,
			itemName: opts.itemName,
			amount: opts.entry.amount,
			currency: opts.entry.currency,
			contact,
		});
	} catch (err) {
		// No answer: the invoice may exist. The order stays pending and the
		// status route looks for it by name.
		if (err instanceof HighLevelApiError && err.unknown) return { orderId, invoiceUrl: null };
		await reportOrder(supabase, { provider: HIGHLEVEL_PAYMENTS, ...withIds(row), status: "voided", raw });
		throw err;
	}
	raw.invoiceId = made.id;
	raw.invoiceUrl = made.url ?? invoicePageUrl(made.id);
	raw.invoiceStatus = "draft";
	await savePending(supabase, row, raw);
	try {
		await markInvoiceSent(config, made.id);
		raw.invoiceStatus = "sent";
		await savePending(supabase, row, raw);
	} catch (err) {
		// The status route sends a draft it finds; until then the page refuses payment.
		console.warn("[highlevel-payments] could not mark the invoice sent; will retry", { orderId, err: err instanceof Error ? err.message : err });
		return { orderId, invoiceUrl: null };
	}
	return { orderId, invoiceUrl: raw.invoiceUrl };
}

function withIds(row: Pick<HighLevelOrderRow, "id" | "user_id" | "product_id">) {
	return { id: row.id, userId: row.user_id, productId: row.product_id };
}

export type ReconcileResult = "pending" | "paid" | "refunded" | "voided" | "mismatch" | "skipped";

/**
 * Read the order's invoice from HighLevel and report what it says. Safe to
 * repeat: it writes only when the order's state changes. `recent` is a list of
 * the location's newest invoices, shared across a sweep.
 */
export async function reconcileHighLevelOrder(
	supabase: SupabaseClient,
	config: HighLevelPaymentsConfig,
	row: HighLevelOrderRow,
	opts: { recent?: () => Promise<HighLevelInvoice[]>; now?: Date } = {},
): Promise<{ result: ReconcileResult; invoiceUrl: string | null }> {
	const now = opts.now ?? new Date();
	const raw = rawOf(row);
	if (!raw) return { result: "skipped", invoiceUrl: null };
	if (raw.locationId !== config.locationId) {
		// Made under another location: this token cannot read it.
		return { result: "skipped", invoiceUrl: raw.invoiceUrl };
	}
	const status = normalizeOrderStatus(row.status);
	const amount = Number(row.amount);
	const currency = row.currency ?? "USD";

	let invoice: HighLevelInvoice | null = null;
	if (raw.invoiceId) {
		invoice = await getInvoice(config, raw.invoiceId);
	} else {
		// Its creation got no answer: look for it by name.
		const recent = await (opts.recent ?? (() => listRecentInvoices(config)))();
		invoice = recent.find((inv) => invoiceIsForOrder(inv, row.id)) ?? null;
		if (!invoice) {
			if (status === "pending" && now.getTime() - Date.parse(row.created_at) > LOST_AFTER_MS) {
				await reportOrder(supabase, { provider: HIGHLEVEL_PAYMENTS, ...withIds(row), status: "voided" });
				return { result: "voided", invoiceUrl: null };
			}
			return { result: "pending", invoiceUrl: null };
		}
		raw.invoiceId = invoice._id;
		raw.invoiceUrl = invoicePageUrl(invoice._id);
		raw.invoiceStatus = invoice.status ?? null;
		await savePending(supabase, row, raw);
	}

	if (!invoice) {
		// Deleted in HighLevel.
		if (status === "pending") await reportOrder(supabase, { provider: HIGHLEVEL_PAYMENTS, ...withIds(row), status: "voided", raw });
		return { result: status === "paid" ? "paid" : "voided", invoiceUrl: null };
	}

	if ((invoice.status ?? "").toLowerCase() === "draft" && status === "pending") {
		await markInvoiceSent(config, invoice._id);
		return { result: "pending", invoiceUrl: raw.invoiceUrl };
	}

	const outcome = invoiceOutcome(invoice, { locationId: config.locationId, amount, currency, liveMode: raw.liveMode }, now);
	if (outcome.kind === "mismatch") {
		console.warn("[highlevel-payments] invoice does not match its order; nothing granted", { orderId: row.id, invoiceId: invoice._id, reason: outcome.reason });
		return { result: "mismatch", invoiceUrl: raw.invoiceUrl };
	}
	if (outcome.kind === "pending") return { result: "pending", invoiceUrl: raw.invoiceUrl };

	const already =
		(outcome.kind === "paid" && status === "paid" && !row.reversed_at) ||
		(outcome.kind === "refunded" && Boolean(row.reversed_at)) ||
		(outcome.kind === "voided" && status === "voided");
	if (already) return { result: outcome.kind, invoiceUrl: raw.invoiceUrl };
	// Voiding a paid order is a refund's job, not a void's: HighLevel voids only unpaid invoices.
	if (outcome.kind === "voided" && status === "paid") return { result: "paid", invoiceUrl: raw.invoiceUrl };

	await logPaymentEvent(supabase, {
		provider: HIGHLEVEL_PAYMENTS,
		eventId: `${invoice._id}:${invoice.updatedAt ?? now.toISOString()}`,
		eventType: `invoice.${(invoice.status ?? "unknown").toLowerCase()}`,
		resourceType: "invoice",
		resourceId: invoice._id,
		// Read back from HighLevel with the operator's token, not delivered to us.
		signatureValid: true,
		payload: invoice,
	});
	raw.invoiceStatus = invoice.status ?? null;
	const base = { provider: HIGHLEVEL_PAYMENTS, ...withIds(row), amount: invoice.total ?? amount, currency: invoice.currency?.toUpperCase() ?? currency, paymentRef: invoice._id, raw };
	if (outcome.kind === "paid") {
		await reportOrder(supabase, { ...base, status: "paid", paidAt: row.paid_at ?? outcome.paidAt });
	} else if (outcome.kind === "refunded") {
		await reportOrder(supabase, { ...base, status: "paid", paidAt: row.paid_at ?? outcome.paidAt, reversedAt: outcome.reversedAt, reversal: "refund" });
	} else {
		await reportOrder(supabase, { ...base, status: "voided" });
	}
	return { result: outcome.kind, invoiceUrl: raw.invoiceUrl };
}

/**
 * Read back every pending HighLevel order of the last 30 days, newest first,
 * within `budgetMs`. Never throws for one order.
 */
export async function sweepHighLevelOrders(
	supabase: SupabaseClient,
	config: HighLevelPaymentsConfig,
	opts: { budgetMs: number; limit?: number },
): Promise<{ checked: number; changed: number; failed: number }> {
	const started = Date.now();
	const since = new Date(started - SWEEP_WINDOW_MS).toISOString();
	const { data, error } = await supabase
		.from("payment_orders")
		.select(ROW_COLUMNS)
		.eq("provider", HIGHLEVEL_PAYMENTS)
		.eq("status", "pending")
		.gte("created_at", since)
		.order("created_at", { ascending: false })
		.limit(opts.limit ?? 100);
	if (error) throw new Error(`payment_orders read failed: ${error.message}`);
	let recentList: Promise<HighLevelInvoice[]> | null = null;
	const recent = () => (recentList ??= listRecentInvoices(config));
	let checked = 0;
	let changed = 0;
	let failed = 0;
	for (const row of (data as HighLevelOrderRow[] | null) ?? []) {
		if (Date.now() - started > opts.budgetMs) break;
		checked++;
		try {
			const { result } = await reconcileHighLevelOrder(supabase, config, row, { recent });
			if (result !== "pending" && result !== "skipped" && result !== "mismatch") changed++;
		} catch (err) {
			failed++;
			console.warn("[highlevel-payments] read-back failed", { orderId: row.id, err: err instanceof Error ? err.message : err });
		}
	}
	return { checked, changed, failed };
}
