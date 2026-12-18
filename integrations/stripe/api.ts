/**
 * The Stripe REST client (server only). Plain `fetch`, no SDK: every call goes
 * through {@link stripeFetch}, which throws a {@link StripeApiError} carrying
 * Stripe's status and body on a non-2xx.
 *
 * Every request names one API version ({@link STRIPE_API_VERSION}), so the
 * shapes read here stay the same whatever the Stripe account's default is. A
 * webhook's payload follows the endpoint's version, not this one, which is why
 * events.ts reads each object again through this client before using it.
 *
 * Env: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

const STRIPE_BASE = "https://api.stripe.com";

/** The version whose shapes this file's types describe (`current_period_end` on the subscription, `subscription` on the invoice). */
export const STRIPE_API_VERSION = "2024-06-20";

export class StripeApiError extends Error {
	readonly status: number;
	readonly body: string;
	readonly path: string;

	constructor(path: string, status: number, body: string) {
		super(`Stripe ${path} failed: ${status} ${body.slice(0, 600)}`);
		this.name = "StripeApiError";
		this.status = status;
		this.body = body;
		this.path = path;
	}
}

function secretKey(): string {
	const key = process.env.STRIPE_SECRET_KEY?.trim() ?? "";
	if (!key) throw new Error("Stripe is not configured (STRIPE_SECRET_KEY)");
	return key;
}

export type StripeFormValue = string | number | boolean | null | undefined | StripeFormValue[] | { [key: string]: StripeFormValue };

/**
 * Pure: an object as Stripe's form encoding, nested keys in brackets
 * (`line_items[0][price_data][currency]=usd`). Null and undefined are left out.
 */
export function stripeForm(params: Record<string, StripeFormValue>): string {
	const out: string[] = [];
	const add = (key: string, value: StripeFormValue): void => {
		if (value === null || value === undefined) return;
		if (Array.isArray(value)) {
			for (const [i, item] of value.entries()) add(`${key}[${i}]`, item);
		} else if (typeof value === "object") {
			for (const [k, v] of Object.entries(value)) add(`${key}[${k}]`, v);
		} else {
			out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
		}
	};
	for (const [key, value] of Object.entries(params)) add(key, value);
	return out.join("&");
}

/** An authenticated call against the Stripe API. `body` is form-encoded here. */
export async function stripeFetch<T>(
	path: string,
	init: { method?: "GET" | "POST" | "DELETE"; body?: Record<string, StripeFormValue>; idempotencyKey?: string } = {},
): Promise<T> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${secretKey()}`,
		"Stripe-Version": STRIPE_API_VERSION,
		Accept: "application/json",
	};
	if (init.body) headers["Content-Type"] = "application/x-www-form-urlencoded";
	if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
	const res = await fetch(`${STRIPE_BASE}${path}`, {
		method: init.method ?? (init.body ? "POST" : "GET"),
		headers,
		body: init.body ? stripeForm(init.body) : undefined,
		cache: "no-store",
	});
	const text = await res.text();
	if (!res.ok) throw new StripeApiError(path, res.status, text);
	return JSON.parse(text) as T;
}

/**
 * The setup page's test: does Stripe accept the secret key? Reads the
 * account's balance, which every key that can take a payment may read; a
 * restricted key without that permission still proves the key is real.
 * Creates nothing. The detail never holds a key.
 */
export async function checkStripeSetup(): Promise<{ ok: boolean; detail: string; code?: string; values?: Record<string, string | number> }> {
	try {
		const balance = await stripeFetch<{ livemode?: boolean }>("/v1/balance");
		const mode = balance.livemode ? "live" : "test";
		return { ok: true, code: "stripeAccepted", values: { mode }, detail: `Stripe accepted the secret key (${balance.livemode ? "live" : "test"} mode).` };
	} catch (err) {
		if (err instanceof StripeApiError) {
			if (err.status === 403) return { ok: true, code: "stripeRestricted", detail: "Stripe accepted the secret key (a restricted key; its permissions were not checked)." };
			return { ok: false, code: "stripeRefused", values: { status: err.status }, detail: `Stripe refused the secret key (${err.status}).` };
		}
		return { ok: false, detail: err instanceof Error ? err.message : "Stripe could not be reached.", ...(err instanceof Error ? {} : { code: "stripeUnreachable" }) };
	}
}

// ── Objects (the fields this integration reads) ───────────────────────────────

type Expandable<T> = string | T | null;

/** Pure: the id of a field Stripe gives as an id or as the object itself. */
export function stripeId(value: Expandable<{ id?: string }> | undefined): string | null {
	if (typeof value === "string") return value || null;
	return typeof value?.id === "string" && value.id ? value.id : null;
}

export interface StripeCheckoutSession {
	id: string;
	mode?: "payment" | "subscription" | "setup" | string;
	/** `open`, `complete` or `expired`. */
	status?: string | null;
	/** `paid`, `unpaid` or `no_payment_required`. */
	payment_status?: string | null;
	client_secret?: string | null;
	client_reference_id?: string | null;
	metadata?: Record<string, string> | null;
	subscription?: Expandable<{ id?: string }>;
	payment_intent?: Expandable<{ id?: string }>;
	/** In the currency's smallest unit (cents). */
	amount_total?: number | null;
	currency?: string | null;
	created?: number;
}

export interface StripeSubscription {
	id: string;
	/** `incomplete`, `incomplete_expired`, `trialing`, `active`, `past_due`, `canceled`, `unpaid`, `paused`. */
	status?: string;
	metadata?: Record<string, string> | null;
	cancel_at_period_end?: boolean;
	canceled_at?: number | null;
	/** When it stopped for good: set once `status` is `canceled`. */
	ended_at?: number | null;
	current_period_end?: number | null;
	start_date?: number | null;
	created?: number;
	/** Later API versions keep the period on each item; read as a fallback. */
	items?: { data?: { current_period_end?: number | null }[] };
}

export interface StripeInvoice {
	id: string;
	subscription?: Expandable<{ id?: string }>;
	/** `subscription_create` for the payment that opens a subscription, `subscription_cycle` for a renewal. */
	billing_reason?: string | null;
	amount_paid?: number | null;
	status_transitions?: { paid_at?: number | null };
	/** What it billed for: a subscription invoice's line carries the period it paid. */
	lines?: { data?: { period?: { start?: number | null; end?: number | null } }[] };
}

export interface StripeCharge {
	id: string;
	/** True once the whole charge has been refunded. */
	refunded?: boolean;
	invoice?: Expandable<{ id?: string }>;
	payment_intent?: Expandable<{ id?: string }>;
}

export interface StripeDispute {
	id: string;
	/** `needs_response`, `under_review`, `won`, `lost`, `warning_*`. */
	status?: string;
	charge?: Expandable<{ id?: string }>;
	/** When the buyer's bank opened it. */
	created?: number;
}

// ── Calls ─────────────────────────────────────────────────────────────────────

/** Pure: a decimal amount ("20.00") in the currency's smallest unit (2000). */
export function minorUnits(amount: string): number {
	return Math.round(Number(amount) * 100);
}

export interface CheckoutSessionInput {
	userId: string;
	productId: string;
	/** What the buyer sees on the payment form. */
	name: string;
	/** Decimal string from the catalog: "20.00". */
	amount: string;
	currency: string;
	/** A monthly plan, or a single payment. */
	recurring: boolean;
	/** Prefills the form; left out when the account has no real address. */
	email?: string | null;
}

/**
 * Pure: the Checkout Session for one catalog entry, embedded in our own
 * checkout sheet. The price is the catalog's, sent inline, so Stripe needs no
 * products or prices set up. The account and product ride on the session and
 * on the subscription or payment it makes, which is how a webhook finds whose
 * it is. `redirect_on_completion: never` keeps the buyer on the page (and
 * leaves out payment methods that must redirect).
 */
export function checkoutSessionParams(input: CheckoutSessionInput): Record<string, StripeFormValue> {
	const metadata = { user_id: input.userId, product_id: input.productId };
	return {
		ui_mode: "embedded",
		redirect_on_completion: "never",
		mode: input.recurring ? "subscription" : "payment",
		client_reference_id: input.userId,
		customer_email: input.email || undefined,
		metadata,
		line_items: [
			{
				quantity: 1,
				price_data: {
					currency: input.currency.toLowerCase(),
					unit_amount: minorUnits(input.amount),
					product_data: { name: input.name },
					recurring: input.recurring ? { interval: "month" } : undefined,
				},
			},
		],
		subscription_data: input.recurring ? { metadata } : undefined,
		payment_intent_data: input.recurring ? undefined : { metadata },
	};
}

export function createCheckoutSession(input: CheckoutSessionInput): Promise<StripeCheckoutSession> {
	return stripeFetch<StripeCheckoutSession>("/v1/checkout/sessions", { body: checkoutSessionParams(input) });
}

export function getCheckoutSession(id: string): Promise<StripeCheckoutSession> {
	return stripeFetch<StripeCheckoutSession>(`/v1/checkout/sessions/${encodeURIComponent(id)}`);
}

/** The Checkout Session a payment was made through, or null. */
export async function findCheckoutSessionByPaymentIntent(paymentIntentId: string): Promise<StripeCheckoutSession | null> {
	const list = await stripeFetch<{ data?: StripeCheckoutSession[] }>(
		`/v1/checkout/sessions?limit=1&payment_intent=${encodeURIComponent(paymentIntentId)}`,
	);
	return list.data?.[0] ?? null;
}

export function getSubscription(id: string): Promise<StripeSubscription> {
	return stripeFetch<StripeSubscription>(`/v1/subscriptions/${encodeURIComponent(id)}`);
}

/** Stop a subscription renewing; it stays active to the end of the paid period. */
export function cancelSubscriptionAtPeriodEnd(id: string): Promise<StripeSubscription> {
	return stripeFetch<StripeSubscription>(`/v1/subscriptions/${encodeURIComponent(id)}`, {
		body: { cancel_at_period_end: true },
	});
}

/**
 * End a subscription now: no further payment is taken. Answers false when
 * Stripe no longer has it running (already cancelled), which is the same end.
 */
export async function cancelSubscriptionNow(id: string): Promise<boolean> {
	try {
		await stripeFetch<StripeSubscription>(`/v1/subscriptions/${encodeURIComponent(id)}`, { method: "DELETE" });
		return true;
	} catch (err) {
		if (err instanceof StripeApiError && (err.status === 404 || err.status === 400)) return false;
		throw err;
	}
}

export function getDispute(id: string): Promise<StripeDispute> {
	return stripeFetch<StripeDispute>(`/v1/disputes/${encodeURIComponent(id)}`);
}

export function getInvoice(id: string): Promise<StripeInvoice> {
	return stripeFetch<StripeInvoice>(`/v1/invoices/${encodeURIComponent(id)}`);
}

export function getCharge(id: string): Promise<StripeCharge> {
	return stripeFetch<StripeCharge>(`/v1/charges/${encodeURIComponent(id)}`);
}

// ── Webhook signature ─────────────────────────────────────────────────────────

/** Five minutes: older deliveries are refused, so a captured one cannot be replayed later. */
const SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * Pure: whether a `Stripe-Signature` header vouches for this exact body.
 * The header is `t=<unix seconds>,v1=<hex>[,v1=<hex>…]`; a `v1` is the
 * HMAC-SHA256 of `<t>.<body>` under the endpoint's signing secret (`whsec_…`).
 */
export function verifyStripeSignature(opts: {
	rawBody: string;
	header: string | null | undefined;
	secret: string;
	now?: number;
}): boolean {
	if (!opts.header || !opts.secret) return false;
	let timestamp = "";
	const signatures: string[] = [];
	for (const part of opts.header.split(",")) {
		const at = part.indexOf("=");
		if (at < 0) continue;
		const name = part.slice(0, at).trim();
		const value = part.slice(at + 1).trim();
		if (name === "t") timestamp = value;
		else if (name === "v1") signatures.push(value);
	}
	const seconds = Number(timestamp);
	if (!timestamp || !Number.isFinite(seconds) || signatures.length === 0) return false;
	if (Math.abs((opts.now ?? Date.now()) - seconds * 1000) > SIGNATURE_TOLERANCE_MS) return false;
	const expected = createHmac("sha256", opts.secret).update(`${timestamp}.${opts.rawBody}`, "utf8").digest();
	return signatures.some((hex) => {
		if (!/^[0-9a-f]+$/i.test(hex)) return false;
		const given = Buffer.from(hex, "hex");
		return given.length === expected.length && timingSafeEqual(given, expected);
	});
}
