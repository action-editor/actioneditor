/**
 * Affiliates: codes, who
 * referred a buyer, the ledger, earnings and payouts. Server only. The rules
 * are in ./types.ts.
 *
 * Nothing here may stop a payment: the checkout and payment hooks log a
 * failure and go on, and a database without these tables yet reads as empty.
 */

import { ACCESS_PRODUCT_PREFIX } from "@/lib/access/types";
import { normalizeOrderStatus, type PaymentOrderRow } from "@/lib/payments/status";
import { siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";
import { tableMissing } from "@/lib/training/types";
import {
	commissionFor,
	newRefCode,
	normalizeRefCode,
	parsePayoutEmail,
	payableFrom,
	REF_COOKIE,
	type ReferralStatus,
	referralStatus,
	type ReferralTotals,
	totalsOf,
} from "./types";

export class AffiliateInputError extends Error {
	status = 400;
}

/** Whether this site runs an affiliate program. */
export function affiliatesOn(): boolean {
	return siteSettings().affiliatePercent > 0;
}

/** Pure: the referral code in a Cookie header, or null. */
export function refCodeFromCookieHeader(header: string | null): string | null {
	if (!header) return null;
	for (const part of header.split(";")) {
		const i = part.indexOf("=");
		if (i < 0) continue;
		if (part.slice(0, i).trim() === REF_COOKIE) return normalizeRefCode(decodeURIComponent(part.slice(i + 1).trim()));
	}
	return null;
}

/** The person's code, made the first time it is asked for. Null before the database is updated. */
export async function codeForUser(userId: string): Promise<{ code: string; payoutEmail: string | null } | null> {
	const sb = getServiceSupabase();
	const read = async () => {
		const { data, error } = await sb.from("referral_codes").select("code, payout_email").eq("user_id", userId).maybeSingle();
		if (error) {
			if (tableMissing(error)) return undefined;
			throw new Error(error.message);
		}
		return data as { code: string; payout_email: string | null } | null;
	};
	let row = await read();
	if (row === undefined) return null;
	for (let i = 0; !row && i < 5; i++) {
		const { error } = await sb.from("referral_codes").insert({ user_id: userId, code: newRefCode() });
		// 23505: the code is taken (try another) or this person got one meanwhile (read it).
		if (error && error.code !== "23505") throw new Error(error.message);
		row = await read();
	}
	if (!row) throw new Error("A referral code could not be made.");
	return { code: row.code, payoutEmail: row.payout_email ?? null };
}

/** Save where to pay this person (their PayPal email). */
export async function setPayoutEmail(userId: string, raw: unknown): Promise<string | null> {
	const email = parsePayoutEmail(raw);
	if (email === undefined) throw new AffiliateInputError("That is not an email address.");
	await codeForUser(userId);
	const { error } = await getServiceSupabase()
		.from("referral_codes")
		.update({ payout_email: email, updated_at: new Date().toISOString() })
		.eq("user_id", userId);
	if (error) throw new Error(error.message);
	return email;
}

/**
 * When a sign-in makes a new account (lib/auth/app.ts), and at the start of an
 * access checkout: remember who referred this person, from the referral
 * cookie, unless someone already did (first touch) or the code is their own.
 * Never throws.
 */
export async function rememberReferrer(buyerId: string, cookieHeader: string | null): Promise<void> {
	try {
		if (!affiliatesOn()) return;
		const code = refCodeFromCookieHeader(cookieHeader);
		if (!code) return;
		const sb = getServiceSupabase();
		const { data: owner, error } = await sb.from("referral_codes").select("user_id").eq("code", code).maybeSingle();
		if (error) {
			if (!tableMissing(error)) console.warn("[affiliates] code read failed:", error.message);
			return;
		}
		const referrerId = (owner as { user_id: string } | null)?.user_id;
		if (!referrerId || referrerId === buyerId) return;
		const { error: insertError } = await sb
			.from("referral_buyers")
			.upsert({ user_id: buyerId, referrer_id: referrerId, code }, { onConflict: "user_id", ignoreDuplicates: true });
		if (insertError) console.warn("[affiliates] referrer not saved:", insertError.message);
	} catch (e) {
		console.warn("[affiliates] referrer not saved:", e);
	}
}

/**
 * When an access order is paid: a ledger row for its buyer's referrer, with
 * the commission at today's percent. Once per order. Never throws.
 */
export async function recordReferralForOrder(order: Pick<PaymentOrderRow, "id" | "user_id" | "product_id" | "amount" | "currency">): Promise<void> {
	try {
		if (!order.product_id.startsWith(ACCESS_PRODUCT_PREFIX)) return;
		const percent = siteSettings().affiliatePercent;
		if (percent <= 0) return;
		const sb = getServiceSupabase();
		const { data, error } = await sb.from("referral_buyers").select("referrer_id, code").eq("user_id", order.user_id).maybeSingle();
		if (error) {
			if (!tableMissing(error)) console.warn("[affiliates] buyer read failed:", error.message);
			return;
		}
		const ref = data as { referrer_id: string; code: string } | null;
		if (!ref || ref.referrer_id === order.user_id) return;
		const amount = Number(order.amount);
		if (!Number.isFinite(amount) || amount <= 0) return;
		const { error: insertError } = await sb.from("referrals").upsert(
			{
				order_id: order.id,
				buyer_id: order.user_id,
				referrer_id: ref.referrer_id,
				code: ref.code,
				product_id: order.product_id,
				amount,
				currency: order.currency ?? "USD",
				percent,
				commission: commissionFor(amount, percent),
			},
			{ onConflict: "order_id", ignoreDuplicates: true },
		);
		if (insertError) console.warn("[affiliates] referral not recorded:", insertError.message);
	} catch (e) {
		console.warn("[affiliates] referral not recorded:", e);
	}
}

interface LedgerRow {
	order_id: string;
	buyer_id: string | null;
	referrer_id: string;
	product_id: string;
	amount: number;
	commission: number;
	percent: number;
	created_at: string;
	paid_out_at: string | null;
	payout_note: string | null;
}

export interface Referral {
	orderId: string;
	referrerId: string;
	productId: string;
	amount: number;
	percent: number;
	commission: number;
	createdAt: string;
	status: ReferralStatus;
	payableFrom: string | null;
	paidOutAt: string | null;
	payoutNote: string | null;
}

const LEDGER_COLS = "order_id, buyer_id, referrer_id, product_id, amount, commission, percent, created_at, paid_out_at, payout_note";

async function withStatus(rows: LedgerRow[], now: Date): Promise<Referral[]> {
	const holdDays = siteSettings().affiliateHoldDays;
	const ids = rows.map((r) => r.order_id);
	const orders = new Map<string, { status: string; paid_at: string | null; reversed_at: string | null }>();
	for (let i = 0; i < ids.length; i += 200) {
		const { data, error } = await getServiceSupabase()
			.from("payment_orders")
			.select("id, status, paid_at, reversed_at")
			.in("id", ids.slice(i, i + 200));
		if (error) throw new Error(error.message);
		for (const o of (data ?? []) as Array<{ id: string; status: string; paid_at: string | null; reversed_at: string | null }>) {
			orders.set(o.id, { ...o, status: normalizeOrderStatus(o.status) });
		}
	}
	return rows.map((r) => {
		const order = orders.get(r.order_id) ?? null;
		return {
			orderId: r.order_id,
			referrerId: r.referrer_id,
			productId: r.product_id,
			amount: Number(r.amount),
			percent: Number(r.percent),
			commission: Number(r.commission),
			createdAt: r.created_at,
			status: referralStatus(r, order, holdDays, now),
			payableFrom: payableFrom(order?.paid_at ?? null, holdDays),
			paidOutAt: r.paid_out_at,
			payoutNote: r.payout_note,
		};
	});
}

export interface Earnings {
	on: boolean;
	percent: number;
	holdDays: number;
	code: string | null;
	payoutEmail: string | null;
	totals: ReferralTotals;
	referred: number;
	referrals: Referral[];
	tablesMissing?: boolean;
}

/** Settings → Earnings: this person's code, totals and ledger. */
export async function earningsFor(userId: string, now: Date = new Date()): Promise<Earnings> {
	const s = siteSettings();
	const base = { on: s.affiliatePercent > 0, percent: s.affiliatePercent, holdDays: s.affiliateHoldDays };
	const empty: Earnings = { ...base, code: null, payoutEmail: null, totals: totalsOf([]), referred: 0, referrals: [] };
	const mine = await codeForUser(userId);
	if (!mine) return { ...empty, tablesMissing: true };
	const sb = getServiceSupabase();
	const [ledger, buyers] = await Promise.all([
		sb.from("referrals").select(LEDGER_COLS).eq("referrer_id", userId).order("created_at", { ascending: false }).limit(500),
		sb.from("referral_buyers").select("user_id", { count: "exact", head: true }).eq("referrer_id", userId),
	]);
	if (ledger.error) throw new Error(ledger.error.message);
	const referrals = await withStatus((ledger.data ?? []) as LedgerRow[], now);
	return {
		...base,
		code: mine.code,
		payoutEmail: mine.payoutEmail,
		totals: totalsOf(referrals),
		referred: buyers.count ?? 0,
		referrals,
	};
}

export interface AffiliateSummary {
	userId: string;
	name: string | null;
	email: string | null;
	code: string;
	payoutEmail: string | null;
	referred: number;
	totals: ReferralTotals;
}

/** /admin → Affiliates: everyone with referrals or referred buyers, payable first. */
export async function adminAffiliates(now: Date = new Date()): Promise<{ affiliates: AffiliateSummary[]; tablesMissing?: boolean }> {
	const sb = getServiceSupabase();
	const [ledger, buyers] = await Promise.all([
		sb.from("referrals").select(LEDGER_COLS).order("created_at", { ascending: false }).limit(5000),
		sb.from("referral_buyers").select("referrer_id").limit(20000),
	]);
	if (ledger.error) {
		if (tableMissing(ledger.error)) return { affiliates: [], tablesMissing: true };
		throw new Error(ledger.error.message);
	}
	const referrals = await withStatus((ledger.data ?? []) as LedgerRow[], now);
	const referredBy = new Map<string, number>();
	for (const b of (buyers.data ?? []) as Array<{ referrer_id: string }>) referredBy.set(b.referrer_id, (referredBy.get(b.referrer_id) ?? 0) + 1);
	const ids = [...new Set([...referredBy.keys(), ...referrals.map((r) => r.referrerId)])];
	if (!ids.length) return { affiliates: [] };
	const [users, codes] = await Promise.all([
		sb.from("users").select("id, name, email").in("id", ids),
		sb.from("referral_codes").select("user_id, code, payout_email").in("user_id", ids),
	]);
	const userById = new Map(((users.data ?? []) as Array<{ id: string; name: string | null; email: string | null }>).map((u) => [u.id, u]));
	const codeById = new Map(
		((codes.data ?? []) as Array<{ user_id: string; code: string; payout_email: string | null }>).map((c) => [c.user_id, c]),
	);
	const affiliates = ids.map((id) => ({
		userId: id,
		name: userById.get(id)?.name ?? null,
		email: userById.get(id)?.email ?? null,
		code: codeById.get(id)?.code ?? "",
		payoutEmail: codeById.get(id)?.payout_email ?? null,
		referred: referredBy.get(id) ?? 0,
		totals: totalsOf(referrals.filter((r) => r.referrerId === id)),
	}));
	affiliates.sort((a, b) => b.totals.payable - a.totals.payable || b.totals.pending - a.totals.pending || b.referred - a.referred);
	return { affiliates };
}

/**
 * The owner paid this affiliate (by PayPal, outside the app): every row that
 * is payable now is marked paid with the note. Returns the amount marked.
 */
export async function markPaid(referrerId: unknown, note: unknown, now: Date = new Date()): Promise<{ count: number; amount: number }> {
	if (typeof referrerId !== "string" || !/^[0-9a-f-]{36}$/i.test(referrerId)) throw new AffiliateInputError("Pick an affiliate.");
	const text = typeof note === "string" ? note.trim().slice(0, 200) : "";
	const sb = getServiceSupabase();
	const { data, error } = await sb.from("referrals").select(LEDGER_COLS).eq("referrer_id", referrerId).is("paid_out_at", null);
	if (error) throw new Error(error.message);
	const payable = (await withStatus((data ?? []) as LedgerRow[], now)).filter((r) => r.status === "payable");
	if (!payable.length) throw new AffiliateInputError("Nothing is payable to them yet.");
	const { error: updateError } = await sb
		.from("referrals")
		.update({ paid_out_at: now.toISOString(), payout_note: text || null })
		.in(
			"order_id",
			payable.map((r) => r.orderId),
		)
		.is("paid_out_at", null);
	if (updateError) throw new Error(updateError.message);
	return { count: payable.length, amount: totalsOf(payable).payable };
}
