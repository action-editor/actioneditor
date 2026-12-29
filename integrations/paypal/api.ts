/**
 * The PayPal REST client (server only). One OAuth token cached per process
 * until it expires; every call goes through {@link paypalFetch}, which throws
 * a {@link PayPalApiError} carrying PayPal's status and body on a non-2xx.
 *
 * Env: `PUBLIC_PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_ENV`
 * (`sandbox` | `live`, default sandbox), `PAYPAL_WEBHOOK_ID`.
 * Each may be an environment variable or a value the setup page stored
 * (lib/settings/store.ts); the client id, being public, is read through
 * `publicSetting`.
 */

import { publicSetting } from "@/lib/settings/public";

const SANDBOX_BASE = "https://api-m.sandbox.paypal.com";
const LIVE_BASE = "https://api-m.paypal.com";

export function paypalBase(): string {
	return (process.env.PAYPAL_ENV ?? "").trim() === "live" ? LIVE_BASE : SANDBOX_BASE;
}

export class PayPalApiError extends Error {
	readonly status: number;
	readonly body: string;
	readonly path: string;

	constructor(path: string, status: number, body: string) {
		super(`PayPal ${path} failed: ${status} ${body.slice(0, 600)}`);
		this.name = "PayPalApiError";
		this.status = status;
		this.body = body;
		this.path = path;
	}
}

function credentials(): { clientId: string; secret: string } {
	const clientId = publicSetting("PUBLIC_PAYPAL_CLIENT_ID", process.env.PUBLIC_PAYPAL_CLIENT_ID);
	const secret = process.env.PAYPAL_CLIENT_SECRET?.trim() ?? "";
	if (!clientId || !secret) {
		throw new Error("PayPal is not configured (PUBLIC_PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET)");
	}
	return { clientId, secret };
}

/** `for` names the host and the credentials the token was made with: other keys (changed on the setup page) get their own. */
let tokenCache: { for: string; token: string; expiresAt: number } | null = null;

/** A client-credentials token, reused until a minute before PayPal expires it. */
export async function getPayPalAccessToken(): Promise<string> {
	const base = paypalBase();
	const { clientId, secret } = credentials();
	const madeFor = `${base}|${clientId}|${secret}`;
	if (tokenCache && tokenCache.for === madeFor && tokenCache.expiresAt > Date.now()) {
		return tokenCache.token;
	}
	const res = await fetch(`${base}/v1/oauth2/token`, {
		method: "POST",
		headers: {
			Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: "grant_type=client_credentials",
		cache: "no-store",
	});
	const text = await res.text();
	if (!res.ok) throw new PayPalApiError("/v1/oauth2/token", res.status, text);
	const body = JSON.parse(text) as { access_token?: string; expires_in?: number };
	if (!body.access_token) throw new PayPalApiError("/v1/oauth2/token", res.status, text);
	const ttlMs = Math.max(60, Number(body.expires_in ?? 0) - 60) * 1000;
	tokenCache = { for: madeFor, token: body.access_token, expiresAt: Date.now() + ttlMs };
	return body.access_token;
}

export interface PayPalFetchOptions {
	/** Sent as `PayPal-Request-Id`, so a retried create returns the first result. */
	requestId?: string;
}

/**
 * An authenticated call against the PayPal API. `init.body` may be an object
 * (JSON-encoded here) or a string. A 204 resolves to `undefined`. A stale
 * token (401) is refreshed and the call retried once.
 */
export async function paypalFetch<T>(
	path: string,
	init: Omit<RequestInit, "body"> & { body?: unknown } = {},
	opts: PayPalFetchOptions = {},
): Promise<T> {
	const run = async (retry: boolean): Promise<T> => {
		const token = await getPayPalAccessToken();
		const headers = new Headers(init.headers ?? {});
		headers.set("Authorization", `Bearer ${token}`);
		headers.set("Accept", "application/json");
		if (init.body !== undefined && !headers.has("Content-Type")) {
			headers.set("Content-Type", "application/json");
		}
		if (opts.requestId) headers.set("PayPal-Request-Id", opts.requestId);
		const res = await fetch(`${paypalBase()}${path}`, {
			...init,
			headers,
			body:
				init.body === undefined
					? undefined
					: typeof init.body === "string"
						? init.body
						: JSON.stringify(init.body),
			cache: "no-store",
		});
		if (res.status === 401 && retry) {
			tokenCache = null;
			return run(false);
		}
		const text = await res.text();
		if (!res.ok) throw new PayPalApiError(path, res.status, text);
		if (res.status === 204 || !text) return undefined as T;
		return JSON.parse(text) as T;
	};
	return run(true);
}

// ── Subscriptions ─────────────────────────────────────────────────────────────

export type PayPalSubscriptionStatus =
	| "APPROVAL_PENDING"
	| "APPROVED"
	| "ACTIVE"
	| "SUSPENDED"
	| "CANCELLED"
	| "EXPIRED";

export interface PayPalMoney {
	currency_code?: string;
	value?: string;
}

export interface PayPalSubscription {
	id: string;
	status: PayPalSubscriptionStatus | string;
	plan_id?: string;
	custom_id?: string;
	start_time?: string;
	status_update_time?: string;
	create_time?: string;
	billing_info?: {
		next_billing_time?: string;
		last_payment?: { time?: string; amount?: PayPalMoney };
		failed_payments_count?: number;
	};
	subscriber?: {
		email_address?: string;
		payer_id?: string;
		name?: { given_name?: string; surname?: string };
	};
	/** Only with `?fields=plan`: the plan's billing cycles, with any price this subscription overrides. */
	plan?: {
		billing_cycles?: Array<{
			tenure_type?: string;
			sequence?: number;
			pricing_scheme?: { fixed_price?: PayPalMoney };
		}>;
		payment_preferences?: { setup_fee?: PayPalMoney };
	};
	links?: Array<{ href: string; rel: string; method?: string }>;
}

/**
 * `price` is what each month is billed, in place of the plan's own price: the
 * plan in PayPal is only the default, so a price changed in our catalog needs
 * no new plan (and no new plan id in the environment).
 */
export async function createSubscription(input: {
	planId: string;
	customId: string;
	returnUrl: string;
	cancelUrl: string;
	price?: { value: string; currency: string };
	/** Charged once at the start, in the price's currency. The subscription ends when it cannot be charged. */
	setupFee?: string;
	requestId?: string;
}): Promise<PayPalSubscription> {
	return paypalFetch<PayPalSubscription>(
		"/v1/billing/subscriptions",
		{
			method: "POST",
			body: {
				plan_id: input.planId,
				...(input.price
					? {
							plan: {
								billing_cycles: [
									{
										sequence: 1,
										pricing_scheme: {
											fixed_price: { value: input.price.value, currency_code: input.price.currency },
										},
									},
								],
								...(input.setupFee
									? { payment_preferences: { setup_fee: { value: input.setupFee, currency_code: input.price.currency }, setup_fee_failure_action: "CANCEL" } }
									: {}),
							},
						}
					: {}),
				custom_id: input.customId,
				application_context: {
					user_action: "SUBSCRIBE_NOW",
					return_url: input.returnUrl,
					cancel_url: input.cancelUrl,
				},
			},
		},
		{ requestId: input.requestId },
	);
}

export async function getSubscription(id: string): Promise<PayPalSubscription> {
	return paypalFetch<PayPalSubscription>(`/v1/billing/subscriptions/${encodeURIComponent(id)}`);
}

/** The subscription with what it bills (`fields=plan`): its plan's cycles, with this subscription's own prices. */
export async function getSubscriptionWithPlan(id: string): Promise<PayPalSubscription> {
	return paypalFetch<PayPalSubscription>(`/v1/billing/subscriptions/${encodeURIComponent(id)}?fields=plan`);
}

/** 204 from PayPal; resolves when the subscription is cancelled. */
export async function cancelSubscription(id: string, reason: string): Promise<void> {
	await paypalFetch<undefined>(`/v1/billing/subscriptions/${encodeURIComponent(id)}/cancel`, {
		method: "POST",
		body: { reason: reason.slice(0, 128) || "Cancelled from the app" },
	});
}

// ── Orders (one-time) ─────────────────────────────────────────────────────────

export interface PayPalCapture {
	id: string;
	status: string;
	amount?: PayPalMoney;
	custom_id?: string;
	create_time?: string;
	update_time?: string;
}

export interface PayPalPurchaseUnit {
	reference_id?: string;
	custom_id?: string;
	description?: string;
	amount?: PayPalMoney;
	/** The account the money goes to. */
	payee?: { merchant_id?: string; email_address?: string };
	payments?: { captures?: PayPalCapture[] };
}

export interface PayPalOrder {
	id: string;
	status: string;
	intent?: string;
	purchase_units?: PayPalPurchaseUnit[];
	payer?: { email_address?: string; payer_id?: string };
	create_time?: string;
	update_time?: string;
	links?: Array<{ href: string; rel: string; method?: string }>;
}

export async function createOrder(input: {
	productId: string;
	customId: string;
	amount: string;
	currency: string;
	description: string;
	requestId?: string;
}): Promise<PayPalOrder> {
	return paypalFetch<PayPalOrder>(
		"/v2/checkout/orders",
		{
			method: "POST",
			// The whole order back, so the caller can keep who the money goes to.
			headers: { Prefer: "return=representation" },
			body: {
				intent: "CAPTURE",
				purchase_units: [
					{
						reference_id: input.productId,
						custom_id: input.customId,
						description: input.description.slice(0, 127),
						amount: { currency_code: input.currency, value: input.amount },
					},
				],
			},
		},
		{ requestId: input.requestId },
	);
}

export async function captureOrder(id: string): Promise<PayPalOrder> {
	return paypalFetch<PayPalOrder>(
		`/v2/checkout/orders/${encodeURIComponent(id)}/capture`,
		// The whole order back (amount, product, payee), to check against what was started.
		{ method: "POST", headers: { Prefer: "return=representation" }, body: {} },
		{ requestId: `capture-${id}` },
	);
}

export async function getOrder(id: string): Promise<PayPalOrder> {
	return paypalFetch<PayPalOrder>(`/v2/checkout/orders/${encodeURIComponent(id)}`);
}

export interface PayPalCaptureDetail {
	id: string;
	/** `COMPLETED`, `PARTIALLY_REFUNDED`, `REFUNDED`, … */
	status?: string;
	supplementary_data?: { related_ids?: { order_id?: string } };
}

export async function getCapture(id: string): Promise<PayPalCaptureDetail> {
	return paypalFetch<PayPalCaptureDetail>(`/v2/payments/captures/${encodeURIComponent(id)}`);
}

/** A v1 sale, the charge a subscription makes; refund events only name it. */
export interface PayPalSale {
	id: string;
	/** `completed`, `partially_refunded`, `refunded`, … */
	state?: string;
	billing_agreement_id?: string;
	create_time?: string;
	amount?: { total?: string; currency?: string };
}

export async function getSale(id: string): Promise<PayPalSale> {
	return paypalFetch<PayPalSale>(`/v1/payments/sale/${encodeURIComponent(id)}`);
}

// ── Disputes ──────────────────────────────────────────────────────────────────

/** A dispute a buyer opened over a payment (Disputes v1), the fields read here. */
export interface PayPalDispute {
	dispute_id?: string;
	create_time?: string;
	status?: string;
	disputed_transactions?: { seller_transaction_id?: string; buyer_transaction_id?: string }[];
	/** Set once it is resolved: `RESOLVED_SELLER_FAVOUR`, `RESOLVED_BUYER_FAVOUR`, `CANCELED_BY_BUYER`, … */
	dispute_outcome?: { outcome_code?: string };
}

/** Needs the REST app's Disputes permission; a caller falls back on the webhook's own copy. */
export async function getDispute(id: string): Promise<PayPalDispute> {
	return paypalFetch<PayPalDispute>(`/v1/customer/disputes/${encodeURIComponent(id)}`);
}

// ── Webhooks ──────────────────────────────────────────────────────────────────

interface HeaderReader {
	get(name: string): string | null;
}

/**
 * Ask PayPal whether a delivery was signed for our webhook. False when
 * `PAYPAL_WEBHOOK_ID` is unset, when a header is missing, or when PayPal says
 * FAILURE; the route decides what an unverified delivery is worth.
 */
export async function verifyWebhookSignature(input: {
	headers: HeaderReader;
	rawBody: string;
}): Promise<boolean> {
	const webhookId = process.env.PAYPAL_WEBHOOK_ID?.trim();
	if (!webhookId) return false;
	const h = input.headers;
	const authAlgo = h.get("paypal-auth-algo");
	const certUrl = h.get("paypal-cert-url");
	const transmissionId = h.get("paypal-transmission-id");
	const transmissionSig = h.get("paypal-transmission-sig");
	const transmissionTime = h.get("paypal-transmission-time");
	if (!authAlgo || !certUrl || !transmissionId || !transmissionSig || !transmissionTime) return false;
	let event: unknown;
	try {
		event = JSON.parse(input.rawBody);
	} catch {
		return false;
	}
	try {
		const res = await paypalFetch<{ verification_status?: string }>(
			"/v1/notifications/verify-webhook-signature",
			{
				method: "POST",
				body: {
					auth_algo: authAlgo,
					cert_url: certUrl,
					transmission_id: transmissionId,
					transmission_sig: transmissionSig,
					transmission_time: transmissionTime,
					webhook_id: webhookId,
					webhook_event: event,
				},
			},
		);
		return res?.verification_status === "SUCCESS";
	} catch (err) {
		console.warn("[paypal] webhook signature verification failed:", err instanceof Error ? err.message : err);
		return false;
	}
}
