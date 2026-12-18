import { getCookieUserId } from "@/lib/auth/user-cookie";
import type { BillingOrderView, BillingSubscriptionView } from "@/lib/payments/checkout";
import { getPaymentMethod } from "@/lib/payments/methods";
import {
	ORDER_COLUMNS,
	orderAccessStatus,
	type PaymentOrderRow,
	normalizeSubscriptionStatus,
	type PaymentSubscriptionRow,
	SUBSCRIPTION_COLUMNS,
	subscriptionAccessStatus,
} from "@/lib/payments/status";
import { getPlanTier } from "@/lib/plan/tiers";
import { getServiceSupabase } from "@/lib/supabase/service";
import { applyStoredSettings } from "@/lib/settings/store";

/** GET /api/payments/billing — this account's subscriptions, prepaid periods and one-time purchases, by any method. */
export async function GET(): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	const [subs, orders] = await Promise.all([
		supabase
			.from("payment_subscriptions")
			.select(SUBSCRIPTION_COLUMNS)
			.eq("user_id", userId)
			.order("created_at", { ascending: false }),
		supabase.from("payment_orders").select(ORDER_COLUMNS).eq("user_id", userId).order("created_at", { ascending: false }),
	]);
	if (subs.error || orders.error) {
		console.error("[payments/billing] read failed", subs.error ?? orders.error);
		return Response.json({ error: "Could not read your billing" }, { status: 500 });
	}
	const subscriptions: BillingSubscriptionView[] = ((subs.data ?? []) as PaymentSubscriptionRow[]).map((r) => {
		const method = getPaymentMethod(r.provider);
		const accessStatus = subscriptionAccessStatus(r);
		return {
			id: r.id,
			provider: r.provider,
			providerLabel: method?.label ?? r.provider,
			productId: r.product_id,
			name: getPlanTier(r.product_id)?.name ?? r.product_id,
			status: r.status,
			accessStatus,
			autoRenews: r.auto_renews,
			canCancel:
				Boolean(method?.cancelSubscription) &&
				r.auto_renews &&
				["active", "past_due"].includes(normalizeSubscriptionStatus(r.status)),
			manageUrl: method?.manageUrl?.() ?? null,
			currentPeriodEnd: r.current_period_end,
			startedAt: r.started_at,
			cancelledAt: r.cancelled_at,
		};
	});
	const orderViews: BillingOrderView[] = ((orders.data ?? []) as PaymentOrderRow[]).map((r) => ({
		id: r.id,
		provider: r.provider,
		providerLabel: getPaymentMethod(r.provider)?.label ?? r.provider,
		productId: r.product_id,
		name: getPlanTier(r.product_id)?.name ?? r.product_id,
		status: r.status,
		accessStatus: orderAccessStatus(r),
		amount: r.amount === null ? null : Number(r.amount),
		currency: r.currency,
		paidAt: r.paid_at,
		reversedAt: r.reversed_at,
	}));
	return Response.json({ subscriptions, orders: orderViews });
}
