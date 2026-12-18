/**
 * Affiliates: the pure rules.
 *
 * A person shares `?ref=<code>`. The first such link a visitor opens sets a
 * 60-day cookie (proxy.ts); when they make an account, or start a checkout for
 * an access product, the code's owner is remembered as their referrer, once.
 * An existing account is never tied to one by signing in. Each paid access
 * order of a referred buyer adds a ledger row with the commission fixed at
 * that moment. A row is pending through the site's hold days (the refund
 * window), then payable, until the owner marks it paid. A refunded or
 * disputed order takes its row out of the totals.
 */

export const REF_COOKIE = "ae_ref";
export const REF_COOKIE_MAX_AGE = 60 * 24 * 60 * 60;
export const REF_PARAM = "ref";

const CODE = /^[a-z0-9][a-z0-9-]{2,31}$/;

/** Pure: a referral code as written in a link or a cookie, lower-cased, or null. */
export function normalizeRefCode(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const v = raw.trim().toLowerCase();
	return CODE.test(v) ? v : null;
}

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** Pure: a new random code (8 letters and digits, none that look alike). */
export function newRefCode(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
	const bytes = random(8);
	let out = "";
	for (const b of bytes) out += ALPHABET[b % ALPHABET.length];
	return out;
}

/**
 * Pure: the Set-Cookie value for a visit carrying `?ref=`, or null. First
 * touch: an existing cookie is kept, and only a page read (GET) sets one.
 */
export function refCookieForVisit(input: {
	method: string;
	ref: string | null;
	existing: string | undefined;
	secure: boolean;
}): string | null {
	if (input.method !== "GET") return null;
	if (normalizeRefCode(input.existing)) return null;
	const code = normalizeRefCode(input.ref);
	if (!code) return null;
	return `${REF_COOKIE}=${code}; Path=/; Max-Age=${REF_COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${input.secure ? "; Secure" : ""}`;
}

/** Pure: the commission on an amount at a percent, to the cent. */
export function commissionFor(amount: number, percent: number): number {
	if (!Number.isFinite(amount) || !Number.isFinite(percent) || amount <= 0 || percent <= 0) return 0;
	return Math.round(amount * percent) / 100;
}

export type ReferralStatus = "pending" | "payable" | "paid" | "reversed";

/** Pure: where one ledger row stands. */
export function referralStatus(
	row: { paid_out_at: string | null },
	order: { status: string; paid_at: string | null; reversed_at: string | null } | null,
	holdDays: number,
	now: Date = new Date(),
): ReferralStatus {
	if (row.paid_out_at) return "paid";
	if (!order || order.reversed_at || String(order.status).toLowerCase() !== "paid") return "reversed";
	const paidAt = order.paid_at ? Date.parse(order.paid_at) : Number.NaN;
	if (!Number.isFinite(paidAt)) return "pending";
	return now.getTime() >= paidAt + holdDays * 86_400_000 ? "payable" : "pending";
}

/** Pure: the date a pending row becomes payable. */
export function payableFrom(paidAt: string | null, holdDays: number): string | null {
	const t = paidAt ? Date.parse(paidAt) : Number.NaN;
	return Number.isFinite(t) ? new Date(t + holdDays * 86_400_000).toISOString() : null;
}

export interface ReferralTotals {
	pending: number;
	payable: number;
	paid: number;
	count: number;
}

/** Pure: totals by status, to the cent. Reversed rows count for nothing. */
export function totalsOf(rows: readonly { status: ReferralStatus; commission: number }[]): ReferralTotals {
	const t: ReferralTotals = { pending: 0, payable: 0, paid: 0, count: 0 };
	for (const r of rows) {
		if (r.status === "reversed") continue;
		t[r.status] += r.commission;
		t.count += 1;
	}
	const cents = (n: number) => Math.round(n * 100) / 100;
	return { pending: cents(t.pending), payable: cents(t.payable), paid: cents(t.paid), count: t.count };
}

/** Pure: a payout email as typed, or null when empty; undefined when invalid. */
export function parsePayoutEmail(raw: unknown): string | null | undefined {
	if (raw === null || raw === "") return null;
	if (typeof raw !== "string") return undefined;
	const v = raw.trim();
	if (!v) return null;
	return v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : undefined;
}

/** Pure: the link a person shares, on this site. */
export function referralLink(origin: string, code: string): string {
	return `${origin.replace(/\/+$/, "")}/?${REF_PARAM}=${encodeURIComponent(code)}`;
}

/** Pure: the link to one product's checkout page (lib/access buyPath) with a person's code on it. */
export function productReferralLink(origin: string, path: string, code: string): string {
	return `${origin.replace(/\/+$/, "")}${path}?${REF_PARAM}=${encodeURIComponent(code)}`;
}
