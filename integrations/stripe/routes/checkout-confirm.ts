import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCheckoutSession, type StripeCheckoutSession } from "../api";
import { reportStripeSession } from "../events";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * POST /api/stripe/checkout/confirm — `{ sessionId }` → `{ features, status }`.
 *
 * Called when Checkout says the buyer finished: reads the session from
 * Stripe, records what it bought and unlocks it at once. The webhook that
 * follows finds the row already there.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let sessionId = "";
	try {
		const body = (await request.json()) as { sessionId?: unknown };
		sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
	} catch {
		// Handled below.
	}
	if (!sessionId) return Response.json({ error: "sessionId is required" }, { status: 400 });

	let session: StripeCheckoutSession;
	try {
		session = await getCheckoutSession(sessionId);
	} catch (err) {
		console.error("[stripe/checkout/confirm] read failed", err);
		return Response.json({ error: "Could not read the Stripe checkout" }, { status: 502 });
	}
	if ((session.client_reference_id ?? session.metadata?.user_id) !== userId) {
		return Response.json({ error: "This checkout belongs to another account" }, { status: 403 });
	}

	const supabase = getServiceSupabase();
	try {
		const outcome = await reportStripeSession(supabase, session, { userIdHint: userId });
		if (outcome === "not_complete") {
			return Response.json({ error: "Payment not completed", status: session.status }, { status: 402 });
		}
		if (outcome === "unknown") {
			return Response.json({ error: "Checkout is not for a product we sell" }, { status: 400 });
		}
	} catch (err) {
		console.error("[stripe/checkout/confirm] write failed", err);
		return Response.json({ error: "Could not record the payment" }, { status: 500 });
	}
	try {
		const e = await getEntitlements(userId, supabase);
		return Response.json({ features: e.features, status: session.status });
	} catch (err) {
		return Response.json({ error: err instanceof Error ? err.message : "Could not read your plan" }, { status: 500 });
	}
}
