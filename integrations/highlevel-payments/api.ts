/**
 * HighLevel's invoice and contact API, called with the operator's own Private
 * Integration token (./config.ts). Server only. Plain `fetch`.
 *
 * What the stage 0 test found:
 *   - Text2Pay needs `Version: v3`; with `2021-07-28` it hangs until a 524.
 *     Even with v3 it took 9–24 s and once timed out having made nothing, so
 *     a timeout means "unknown": look for the invoice by name before making
 *     another, or the buyer gets two.
 *   - A draft cannot be paid. `send` with `send_manually` marks it sent
 *     without emailing anyone, and then its page takes payment.
 *   - The page is `https://link.fastpaydirect.com/invoice/<id>`; Text2Pay also
 *     answers a short link to it.
 */

import type { HighLevelPaymentsConfig } from "./config";

const BASE = "https://services.leadconnectorhq.com";
const TIMEOUT_MS = 20_000;
/** Text2Pay is slow (above); HighLevel's own gateway gives up at about 120 s. */
const TEXT2PAY_TIMEOUT_MS = 100_000;

export class HighLevelApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** True when no answer came: the call may or may not have happened. */
		readonly unknown = false,
	) {
		super(message);
		this.name = "HighLevelApiError";
	}
}

async function hlFetch<T>(
	config: HighLevelPaymentsConfig,
	path: string,
	init: { method?: string; body?: unknown; version?: string; timeoutMs?: number } = {},
): Promise<T> {
	let res: Response;
	try {
		res = await fetch(`${BASE}${path}`, {
			method: init.method ?? "GET",
			headers: {
				Authorization: `Bearer ${config.token}`,
				Version: init.version ?? "2021-07-28",
				Accept: "application/json",
				...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
			signal: AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS),
			cache: "no-store",
		});
	} catch (err) {
		const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
		throw new HighLevelApiError(timedOut ? "HighLevel did not answer in time" : "HighLevel could not be reached", 0, true);
	}
	const text = await res.text();
	if (!res.ok) {
		// 502–504 and Cloudflare's 52x: the request may still have been carried out.
		const unknown = res.status >= 502;
		let message = `HighLevel answered ${res.status}`;
		try {
			const body = JSON.parse(text) as { message?: unknown };
			const m = Array.isArray(body.message) ? body.message.join("; ") : body.message;
			if (typeof m === "string" && m) message = `${message}: ${m.slice(0, 300)}`;
		} catch {
			// Not JSON (a gateway page).
		}
		throw new HighLevelApiError(message, res.status, unknown);
	}
	return (text ? JSON.parse(text) : {}) as T;
}

// ── Objects (the fields this integration reads) ───────────────────────────────

export interface HighLevelInvoice {
	_id: string;
	altId?: string;
	name?: string;
	/** draft, sent, payment_processing, partially_paid, paid, void, refunded, … */
	status?: string;
	currency?: string;
	total?: number;
	amountPaid?: number;
	amountDue?: number;
	liveMode?: boolean;
	lastPaidAt?: string | null;
	updatedAt?: string;
	createdAt?: string;
}

/** Pure: the page where the buyer pays an invoice. */
export function invoicePageUrl(invoiceId: string): string {
	return `https://link.fastpaydirect.com/invoice/${encodeURIComponent(invoiceId)}`;
}

// ── Calls ─────────────────────────────────────────────────────────────────────

const loc = (config: HighLevelPaymentsConfig) =>
	`altId=${encodeURIComponent(config.locationId)}&altType=location`;

export async function getInvoice(config: HighLevelPaymentsConfig, invoiceId: string): Promise<HighLevelInvoice | null> {
	try {
		const body = await hlFetch<{ invoice?: HighLevelInvoice } & Partial<HighLevelInvoice>>(
			config,
			`/invoices/${encodeURIComponent(invoiceId)}?${loc(config)}`,
		);
		return body.invoice ?? (body._id ? (body as HighLevelInvoice) : null);
	} catch (err) {
		// A deleted invoice.
		if (err instanceof HighLevelApiError && (err.status === 404 || err.status === 400)) return null;
		throw err;
	}
}

/** The newest invoices of the location (HighLevel lists newest first), up to `limit`. */
export async function listRecentInvoices(config: HighLevelPaymentsConfig, limit = 100): Promise<HighLevelInvoice[]> {
	const body = await hlFetch<{ invoices?: HighLevelInvoice[] }>(
		config,
		`/invoices/?${loc(config)}&limit=${Math.min(Math.max(limit, 1), 100)}&offset=0`,
	);
	return body.invoices ?? [];
}

/** The HighLevel user invoices are made as: the operator's choice, else the location's first admin. */
const userIdCache = new Map<string, string>();

export async function invoiceUserId(config: HighLevelPaymentsConfig): Promise<string> {
	if (config.userId) return config.userId;
	const cached = userIdCache.get(config.locationId);
	if (cached) return cached;
	const body = await hlFetch<{ users?: { id?: string; roles?: { role?: string } }[] }>(
		config,
		`/users/?locationId=${encodeURIComponent(config.locationId)}`,
	);
	const users = (body.users ?? []).filter((u) => typeof u.id === "string" && u.id);
	const chosen = users.find((u) => u.roles?.role === "admin") ?? users[0];
	if (!chosen?.id) throw new HighLevelApiError("The sub-account has no user to make invoices as", 0);
	userIdCache.set(config.locationId, chosen.id);
	return chosen.id;
}

/** The buyer's contact in the operator's location, made when there is none. */
export async function contactForEmail(
	config: HighLevelPaymentsConfig,
	email: string,
): Promise<{ id: string; name: string; email: string }> {
	const found = await hlFetch<{ contacts?: { id?: string; email?: string | null; contactName?: string | null }[] }>(
		config,
		`/contacts/?locationId=${encodeURIComponent(config.locationId)}&query=${encodeURIComponent(email)}&limit=5`,
	);
	const match = (found.contacts ?? []).find((c) => c.id && c.email?.trim().toLowerCase() === email);
	if (match?.id) return { id: match.id, name: match.contactName?.trim() || email, email };
	const made = await hlFetch<{ contact?: { id?: string } }>(config, "/contacts/", {
		method: "POST",
		body: { locationId: config.locationId, email, source: "Action Editor checkout" },
	});
	if (!made.contact?.id) throw new HighLevelApiError("HighLevel made no contact", 0);
	return { id: made.contact.id, name: email, email };
}

export interface NewInvoice {
	/** Also how a lost answer is found again (listRecentInvoices). */
	name: string;
	itemName: string;
	/** Decimal string from the catalog: "20.00". */
	amount: string;
	currency: string;
	contact: { id: string; name: string; email: string };
}

function ymd(d: Date): string {
	return d.toISOString().slice(0, 10);
}

/**
 * Make the invoice as a draft (Text2Pay). Throws a `HighLevelApiError` with
 * `unknown` when no answer came, in which case it may exist.
 */
export async function createDraftInvoice(
	config: HighLevelPaymentsConfig,
	invoice: NewInvoice,
	now: Date = new Date(),
): Promise<{ id: string; url: string | null }> {
	const userId = await invoiceUserId(config);
	const due = new Date(now.getTime() + 7 * 86_400_000);
	const body = await hlFetch<{ invoice?: { _id?: string }; invoiceUrl?: string }>(config, "/invoices/text2pay", {
		method: "POST",
		version: "v3",
		timeoutMs: TEXT2PAY_TIMEOUT_MS,
		body: {
			altId: config.locationId,
			altType: "location",
			name: invoice.name,
			title: "INVOICE",
			currency: invoice.currency,
			items: [{ name: invoice.itemName, currency: invoice.currency, amount: Number(invoice.amount), qty: 1, type: "one_time" }],
			contactDetails: invoice.contact,
			issueDate: ymd(now),
			dueDate: ymd(due),
			sentTo: { email: [invoice.contact.email] },
			liveMode: config.liveMode,
			action: "draft",
			userId,
		},
	});
	const id = body.invoice?._id;
	if (!id) throw new HighLevelApiError("HighLevel made no invoice", 0);
	return { id, url: typeof body.invoiceUrl === "string" && body.invoiceUrl ? body.invoiceUrl : null };
}

/** Mark a draft sent without emailing anyone, so its page takes payment. */
export async function markInvoiceSent(config: HighLevelPaymentsConfig, invoiceId: string): Promise<void> {
	const userId = await invoiceUserId(config);
	await hlFetch(config, `/invoices/${encodeURIComponent(invoiceId)}/send`, {
		method: "POST",
		body: { altId: config.locationId, altType: "location", userId, action: "send_manually", liveMode: config.liveMode },
	});
}

/** The setup page's Test button: read one invoice of the location, which needs the token, the location and the invoice scope. */
export async function checkHighLevelPaymentsSetup(
	config: HighLevelPaymentsConfig | null,
): Promise<{ ok: boolean; detail: string }> {
	if (!config) return { ok: false, detail: "The token or the location id is not set." };
	try {
		await listRecentInvoices(config, 1);
	} catch (err) {
		if (err instanceof HighLevelApiError && (err.status === 401 || err.status === 403)) {
			return { ok: false, detail: `HighLevel refused the token for this location (${err.status}). Check the location id and that the token has invoices.readonly.` };
		}
		return { ok: false, detail: err instanceof Error ? err.message : "HighLevel could not be reached." };
	}
	try {
		await invoiceUserId(config);
	} catch (err) {
		return {
			ok: false,
			detail: `The token reads invoices, but no HighLevel user to make them as was found (${err instanceof Error ? err.message : "error"}). Add users.readonly or set HIGHLEVEL_PAYMENTS_USER_ID.`,
		};
	}
	return {
		ok: true,
		detail: `HighLevel accepted the token for this location (${config.liveMode ? "live" : "test"} mode). Making an invoice is tried at the first checkout.`,
	};
}
