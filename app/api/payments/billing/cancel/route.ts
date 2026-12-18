import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { readSubscription, resyncUser } from "@/lib/payments";
import { getPaymentMethod } from "@/lib/payments/methods";
import { normalizeSubscriptionStatus } from "@/lib/payments/status";
import { getServiceSupabase } from "@/lib/supabase/service";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * POST /api/payments/billing/cancel — `{ subscriptionId, reason? }` →
 * `{ ok, accessUntil }`. Stops a subscription renewing through its payment
 * method; access runs to the end of the period already paid for.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let subscriptionId = "";
	let reason = "";
	try {
		const body = (await request.json()) as { subscriptionId?: unknown; reason?: unknown };
		subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
		reason = typeof body.reason === "string" ? body.reason.trim() : "";
	} catch {
		// Handled below.
	}
	if (!subscriptionId) return Response.json({ error: "subscriptionId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const row = await readSubscription(supabase, subscriptionId).catch(() => null);
	if (!row || row.user_id !== userId) {
		return Response.json({ error: "Subscription not found" }, { status: 404 });
	}
	const method = getPaymentMethod(row.provider);
	if (!row.auto_renews || !method?.cancelSubscription) {
		return Response.json({ error: "This plan does not renew; it ends on its own" }, { status: 400 });
	}

	if (normalizeSubscriptionStatus(row.status) !== "cancelled") {
		try {
			await method.cancelSubscription(row, reason || "Cancelled from the app");
		} catch (err) {
			console.error("[payments/billing/cancel] failed", row.provider, err);
			return Response.json({ error: `${method.label} could not cancel the subscription` }, { status: 502 });
		}
	}

	const now = new Date().toISOString();
	const { error } = await supabase
		.from("payment_subscriptions")
		.update({ status: "cancelled", cancelled_at: row.cancelled_at ?? now, updated_at: now })
		.eq("id", subscriptionId);
	if (error) {
		console.error("[payments/billing/cancel] write failed", error);
		return Response.json({ error: "Could not record the cancellation" }, { status: 500 });
	}
	await resyncUser(supabase, userId);
	return Response.json({ ok: true, accessUntil: row.current_period_end });
}
