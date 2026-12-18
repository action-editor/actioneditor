import type { AppRequest } from "@/src/web/http";
import { verifyWebhookSignature } from "../api";
import { forgetPaymentEvent, logPaymentEvent } from "@/lib/payments";
import { handlePayPalEvent, PAYPAL, type PayPalWebhookEvent } from "../events";
import { getServiceSupabase } from "@/lib/supabase/service";
import { applyStoredSettings } from "@/lib/settings/store";


/**
 * POST /api/paypal/webhook — PayPal's event deliveries.
 *
 * The raw body is kept verbatim for signature verification, and only a
 * delivery PayPal vouches for is applied: with no `PAYPAL_WEBHOOK_ID` the
 * route refuses everything rather than trust a body anyone could post. Each
 * event is recorded once by id (`payment_events`, provider `paypal`), so a redelivery is answered
 * 200 without being applied twice; an event that could not be applied is
 * forgotten again and answered 500, so PayPal's retry gets a second try.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const rawBody = await request.text();
	let event: PayPalWebhookEvent | null = null;
	try {
		event = JSON.parse(rawBody) as PayPalWebhookEvent;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!event || typeof event.id !== "string" || typeof event.event_type !== "string") {
		return Response.json({ error: "Not a PayPal event" }, { status: 400 });
	}

	if (!process.env.PAYPAL_WEBHOOK_ID?.trim()) {
		console.error("[paypal-webhook] PAYPAL_WEBHOOK_ID unset; refusing delivery", { id: event.id, type: event.event_type });
		return Response.json({ error: "Webhook not configured" }, { status: 503 });
	}
	const signatureValid = await verifyWebhookSignature({ headers: request.headers, rawBody });
	if (!signatureValid) {
		console.warn("[paypal-webhook] rejected unverified delivery", { id: event.id, type: event.event_type });
		return Response.json({ error: "Invalid signature" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const resource = (event.resource ?? {}) as { id?: unknown };
	const logged = await logPaymentEvent(supabase, {
		provider: PAYPAL,
		eventId: event.id,
		eventType: event.event_type,
		resourceType: event.resource_type ?? null,
		resourceId: typeof resource.id === "string" ? resource.id : null,
		signatureValid,
		payload: event,
	});
	if (logged === "duplicate") {
		console.log("[paypal-webhook] duplicate delivery ignored", { id: event.id, type: event.event_type });
		return Response.json({ ok: true, duplicate: true });
	}

	console.log("[paypal-webhook] received", { id: event.id, type: event.event_type });
	if (await handlePayPalEvent(event)) return Response.json({ ok: true });
	await forgetPaymentEvent(supabase, PAYPAL, event.id);
	return Response.json({ error: "Event not applied; deliver again" }, { status: 500 });
}

/** PayPal does not probe with GET; this answers a browser check. */
export async function GET(): Promise<Response> {
	return Response.json({ ok: true, service: "paypal-webhook" });
}
