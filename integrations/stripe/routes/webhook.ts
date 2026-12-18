import type { AppRequest } from "@/src/web/http";
import { forgetPaymentEvent, logPaymentEvent } from "@/lib/payments";
import { getServiceSupabase } from "@/lib/supabase/service";
import { verifyStripeSignature } from "../api";
import { handleStripeEvent, STRIPE, type StripeWebhookEvent } from "../events";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * POST /api/stripe/webhook — Stripe's event deliveries.
 *
 * The raw body is kept verbatim for the signature check, and only a delivery
 * Stripe signed is applied: with no `STRIPE_WEBHOOK_SECRET` the route refuses
 * everything rather than trust a body anyone could post. Each event is
 * recorded once by id (`payment_events`, provider `stripe`), so a redelivery
 * is answered 200 without being applied twice; an event that could not be
 * applied is forgotten again and answered 500, so Stripe's retry gets a
 * second try.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const rawBody = await request.text();
	const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
	if (!secret) {
		console.error("[stripe-webhook] STRIPE_WEBHOOK_SECRET unset; refusing delivery");
		return Response.json({ error: "Webhook not configured" }, { status: 503 });
	}
	if (!verifyStripeSignature({ rawBody, header: request.headers.get("stripe-signature"), secret })) {
		console.warn("[stripe-webhook] rejected unverified delivery");
		return Response.json({ error: "Invalid signature" }, { status: 400 });
	}

	let event: StripeWebhookEvent | null = null;
	try {
		event = JSON.parse(rawBody) as StripeWebhookEvent;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!event || typeof event.id !== "string" || typeof event.type !== "string") {
		return Response.json({ error: "Not a Stripe event" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const object = (event.data?.object ?? {}) as { id?: unknown; object?: unknown };
	const logged = await logPaymentEvent(supabase, {
		provider: STRIPE,
		eventId: event.id,
		eventType: event.type,
		resourceType: typeof object.object === "string" ? object.object : null,
		resourceId: typeof object.id === "string" ? object.id : null,
		signatureValid: true,
		payload: event,
	});
	if (logged === "duplicate") {
		console.log("[stripe-webhook] duplicate delivery ignored", { id: event.id, type: event.type });
		return Response.json({ ok: true, duplicate: true });
	}

	console.log("[stripe-webhook] received", { id: event.id, type: event.type });
	if (await handleStripeEvent(event)) return Response.json({ ok: true });
	await forgetPaymentEvent(supabase, STRIPE, event.id);
	return Response.json({ error: "Event not applied; deliver again" }, { status: 500 });
}

/** Stripe does not probe with GET; this answers a browser check. */
export async function GET(): Promise<Response> {
	return Response.json({ ok: true, service: "stripe-webhook" });
}
