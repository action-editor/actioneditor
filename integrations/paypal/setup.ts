/**
 * One-time PayPal setup, safe to run again: the catalog products and monthly
 * plans behind `PUBLIC_PAYPAL_PLAN_*`, and the webhook that feeds
 * app/api/paypal/webhook (integrations/paypal/routes/webhook.ts). Everything is matched by name or URL first, so a
 * second run creates nothing new.
 */

import { CATALOG, type CatalogEntry } from "@/lib/payments/catalog";
import { publicSetting } from "@/lib/settings/public";
import { getPayPalAccessToken, PayPalApiError, paypalBase, paypalFetch } from "./api";
import type { PayPalPlanKey } from "./plans";

interface CatalogProduct {
	id: string;
	name: string;
}

interface BillingPlan {
	id: string;
	product_id?: string;
	name: string;
	status?: string;
}

interface Page {
	total_items?: number;
	total_pages?: number;
	links?: Array<{ href: string; rel: string }>;
}

type ProductsPage = Page & { products?: CatalogProduct[] };
type PlansPage = Page & { plans?: BillingPlan[] };

const PAGE_SIZE = 20;
const MAX_PAGES = 25;

async function listProducts(): Promise<CatalogProduct[]> {
	const out: CatalogProduct[] = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		const res = await paypalFetch<ProductsPage>(
			`/v1/catalogs/products?page_size=${PAGE_SIZE}&page=${page}&total_required=true`,
		);
		out.push(...(res.products ?? []));
		if ((res.products?.length ?? 0) < PAGE_SIZE || (res.total_pages ?? page) <= page) break;
	}
	return out;
}

async function listPlans(productId: string): Promise<BillingPlan[]> {
	const out: BillingPlan[] = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		const res = await paypalFetch<PlansPage>(
			`/v1/billing/plans?product_id=${encodeURIComponent(productId)}&page_size=${PAGE_SIZE}&page=${page}&total_required=true`,
		);
		out.push(...(res.plans ?? []));
		if ((res.plans?.length ?? 0) < PAGE_SIZE || (res.total_pages ?? page) <= page) break;
	}
	return out;
}

async function ensureProduct(entry: CatalogEntry, existing: CatalogProduct[]): Promise<string> {
	const found = existing.find((p) => p.name === entry.name);
	if (found) return found.id;
	const created = await paypalFetch<CatalogProduct>(
		"/v1/catalogs/products",
		{
			method: "POST",
			body: {
				name: entry.name,
				description: `${entry.name} (Action Editor)`,
				type: "SERVICE",
				category: "SOFTWARE",
			},
		},
		{ requestId: `ec-product-${entry.key}` },
	);
	return created.id;
}

/** A PayPal plan that bills an entry's price every month until it is cancelled. */
export function monthlyPlanBody(entry: Pick<CatalogEntry, "name" | "amount" | "currency">, paypalProductId: string) {
	return {
		product_id: paypalProductId,
		name: entry.name,
		description: `${entry.name}, billed monthly`,
		status: "ACTIVE",
		billing_cycles: [
			{
				frequency: { interval_unit: "MONTH", interval_count: 1 },
				tenure_type: "REGULAR",
				sequence: 1,
				total_cycles: 0,
				pricing_scheme: {
					fixed_price: { value: entry.amount, currency_code: entry.currency },
				},
			},
		],
		payment_preferences: {
			auto_bill_outstanding: true,
			setup_fee_failure_action: "CONTINUE",
			payment_failure_threshold: 3,
		},
	};
}

async function ensurePlan(entry: CatalogEntry, paypalProductId: string): Promise<string> {
	const plans = await listPlans(paypalProductId);
	const found = plans.find((p) => p.name === entry.name && (p.status ?? "ACTIVE") === "ACTIVE");
	if (found) return found.id;
	const created = await paypalFetch<BillingPlan>(
		"/v1/billing/plans",
		{
			method: "POST",
			body: monthlyPlanBody(entry, paypalProductId),
		},
		{ requestId: `ec-plan-${entry.key}-${entry.amount.replace(".", "_")}` },
	);
	return created.id;
}

export type PayPalCatalogResult = Partial<Record<PayPalPlanKey, { productId: string; planId: string }>>;

/**
 * The PayPal product and ACTIVE monthly plan for each subscription we sell.
 * Put each `planId` in `PUBLIC_PAYPAL_PLAN_<key>`.
 */
export async function ensurePayPalCatalog(): Promise<PayPalCatalogResult> {
	const existing = await listProducts();
	const result: PayPalCatalogResult = {};
	for (const entry of Object.values(CATALOG)) {
		if (entry.kind !== "subscription") continue;
		const productId = await ensureProduct(entry, existing);
		const planId = await ensurePlan(entry, productId);
		result[entry.key as PayPalPlanKey] = { productId, planId };
	}
	return result;
}

interface Webhook {
	id: string;
	url: string;
	event_types?: Array<{ name: string }>;
}

/**
 * The webhook PayPal posts to `url`, reused when one already points there.
 * Put the returned `id` in `PAYPAL_WEBHOOK_ID`. An existing webhook's event
 * list is not changed; delete it in the PayPal dashboard to re-create it.
 */
export async function ensurePayPalWebhook(
	url: string,
	eventNames: readonly string[],
): Promise<{ id: string; created: boolean }> {
	const res = await paypalFetch<{ webhooks?: Webhook[] }>("/v1/notifications/webhooks");
	const found = (res.webhooks ?? []).find((w) => w.url === url);
	if (found) return { id: found.id, created: false };
	const created = await paypalFetch<Webhook>(
		"/v1/notifications/webhooks",
		{
			method: "POST",
			body: { url, event_types: eventNames.map((name) => ({ name })) },
		},
		{ requestId: `ec-webhook-${url}` },
	);
	return { id: created.id, created: true };
}

/** Every event app/api/paypal/webhook handles (integrations/paypal/events.ts). */
export const PAYPAL_WEBHOOK_EVENTS: readonly string[] = [
	"BILLING.SUBSCRIPTION.ACTIVATED",
	"BILLING.SUBSCRIPTION.UPDATED",
	"BILLING.SUBSCRIPTION.CANCELLED",
	"BILLING.SUBSCRIPTION.SUSPENDED",
	"BILLING.SUBSCRIPTION.EXPIRED",
	"BILLING.SUBSCRIPTION.PAYMENT.FAILED",
	"PAYMENT.SALE.COMPLETED",
	"PAYMENT.SALE.REFUNDED",
	"PAYMENT.SALE.REVERSED",
	"PAYMENT.CAPTURE.COMPLETED",
	"PAYMENT.CAPTURE.REFUNDED",
	"PAYMENT.CAPTURE.REVERSED",
	"PAYMENT.CAPTURE.DECLINED",
	"CUSTOMER.DISPUTE.CREATED",
	"CUSTOMER.DISPUTE.RESOLVED",
];

/**
 * Read-only: does the configured client id + secret authenticate, and at
 * which host? Creates nothing. Only lengths and a short id prefix are
 * reported, never the values.
 */
export async function probePayPalCredentials(): Promise<{
	clientIdPrefix: string;
	clientIdLength: number;
	secretLength: number;
	sandbox: string;
	live: string;
}> {
	const clientId = publicSetting("PUBLIC_PAYPAL_CLIENT_ID", process.env.PUBLIC_PAYPAL_CLIENT_ID);
	const secret = process.env.PAYPAL_CLIENT_SECRET?.trim() ?? "";
	const tryHost = async (base: string): Promise<string> => {
		try {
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
			if (res.ok) return "ok";
			const text = await res.text();
			let code = "";
			try {
				code = String((JSON.parse(text) as { error?: string }).error ?? "");
			} catch {
				code = text.slice(0, 80);
			}
			return `${res.status} ${code}`.trim();
		} catch (err) {
			return `fetch failed: ${err instanceof Error ? err.message : String(err)}`;
		}
	};
	const [sandbox, live] = await Promise.all([
		tryHost("https://api-m.sandbox.paypal.com"),
		tryHost("https://api-m.paypal.com"),
	]);
	return {
		clientIdPrefix: clientId.slice(0, 4),
		clientIdLength: clientId.length,
		secretLength: secret.length,
		sandbox,
		live,
	};
}

/**
 * The setup page's test: do the client id and secret sign in at the host
 * `PAYPAL_ENV` names? Creates nothing. The detail never holds a key.
 */
export async function checkPayPalSetup(): Promise<{ ok: boolean; detail: string; code?: string; values?: Record<string, string | number> }> {
	const host = paypalBase().includes("sandbox") ? "sandbox" : "live";
	try {
		await getPayPalAccessToken();
		return { ok: true, code: "paypalAccepted", values: { host }, detail: `PayPal accepted the client id and secret (${host}).` };
	} catch (err) {
		if (err instanceof PayPalApiError) {
			return {
				ok: false,
				code: "paypalRefused",
				values: { host, status: err.status },
				detail: `PayPal refused the client id and secret at its ${host} host (${err.status}). Keys from the other host need PAYPAL_ENV and PUBLIC_PAYPAL_ENV changed to match.`,
			};
		}
		return { ok: false, detail: err instanceof Error ? err.message : "PayPal could not be reached.", ...(err instanceof Error ? {} : { code: "paypalUnreachable" }) };
	}
}
