import type { AppRequest } from "@/src/web/http";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { getSubscription, type PayPalSubscription } from "../api";
import { readSubscription, recordRefusedPayment } from "@/lib/payments";
import { PAYPAL, reportPayPalSubscription } from "../events";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { applyStoredSettings } from "@/lib/settings/store";


const POLL_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 1000;
const PENDING = new Set(["APPROVAL_PENDING", "APPROVED"]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * POST /api/paypal/subscriptions/confirm — `{ subscriptionId }` →
 * `{ features, status }`.
 *
 * Called from the PayPal button's `onApprove`. PayPal activates the
 * subscription a moment after approval, so this polls a few times before
 * storing what it sees; the webhook finishes the job if it is still pending.
 * The plan is granted only for a subscription the create route started for
 * this account, once PayPal shows it bills the price asked for then.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let subscriptionId = "";
	try {
		const body = (await request.json()) as { subscriptionId?: unknown };
		subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";
	} catch {
		// Handled below.
	}
	if (!subscriptionId) return Response.json({ error: "subscriptionId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	// Only a subscription our server started for this account (a stored row,
	// ../events.ts): its `custom_id` is whatever its maker wrote.
	let existing: Awaited<ReturnType<typeof readSubscription>>;
	try {
		existing = await readSubscription(supabase, subscriptionId);
	} catch (err) {
		console.error("[paypal/subscriptions/confirm] row read failed", err);
		return Response.json({ error: "Could not read the subscription" }, { status: 500 });
	}
	if (!existing || existing.provider !== PAYPAL) {
		await recordRefusedPayment(supabase, {
			provider: PAYPAL,
			kind: "subscription",
			id: subscriptionId,
			reason: "not_started_here: no subscription of ours has this id",
			detail: { askedBy: userId },
		});
		return Response.json({ error: "This subscription was not started here. Start again from the plan page." }, { status: 400 });
	}
	if (existing.user_id !== userId) {
		return Response.json({ error: "This subscription belongs to another account" }, { status: 403 });
	}

	let sub: PayPalSubscription;
	try {
		sub = await getSubscription(subscriptionId);
		for (let i = 1; i < POLL_ATTEMPTS && PENDING.has((sub.status ?? "").toUpperCase()); i++) {
			await sleep(POLL_INTERVAL_MS);
			sub = await getSubscription(subscriptionId);
		}
	} catch (err) {
		console.error("[paypal/subscriptions/confirm] read failed", err);
		return Response.json({ error: "Could not read the PayPal subscription" }, { status: 502 });
	}

	try {
		await reportPayPalSubscription(supabase, sub as unknown as Record<string, unknown>);
	} catch (err) {
		console.error("[paypal/subscriptions/confirm] write failed", err);
		return Response.json({ error: "Could not save the subscription" }, { status: 500 });
	}
	try {
		const e = await getEntitlements(userId, supabase);
		return Response.json({ features: e.features, status: sub.status });
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not read your plan", status: sub.status },
			{ status: 500 },
		);
	}
}
