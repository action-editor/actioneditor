import { waitUntil } from "@/lib/util/wait-until";
import type { AppRequest } from "@/src/web/http";
import { emailLikePattern } from "@/lib/auth/app-user";
import { announcePlans } from "@/lib/business/plan-mail";
import { startReadings } from "@/lib/business/plan-readings";
import { today } from "@/lib/business/plan-week";
import { reconcileMarketingForUser } from "@/lib/marketing";
import {
	beehiivEventEmail,
	beehiivEventId,
	beehiivEventType,
	tokenMatches,
	type BeehiivWebhookPayload,
} from "../webhook";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/beehiiv/webhook?token=<BEEHIIV_WEBHOOK_TOKEN>
 *
 * BeeHiiv subscription events (created, confirmed, paused, resumed, deleted,
 * list subscribed/unsubscribed). BeeHiiv does not sign deliveries, so the URL
 * carries a shared token. Each delivery is logged once in `marketing_events`;
 * the status in `marketing_subscriptions` is never taken from the payload —
 * the accounts with that email are re-read (lib/marketing) after responding.
 * Always 200 once authenticated so BeeHiiv does not retry forever.
 *
 * With `&refresh=plans` it is a step of an automation, before one of its emails (docs/marketing-fields.md):
 * the subscriber's plan fields are brought up to date (lib/business/plan-mail.ts), the day's readings of
 * their plans are started, which bring them up to date again (lib/business/plan-readings.ts), and nothing
 * is logged. `&zone=` is the time zone that says what day it is, such as America/New_York; UTC without one.
 */
export async function POST(request: AppRequest): Promise<Response> {
	const expected = process.env.BEEHIIV_WEBHOOK_TOKEN?.trim();
	if (!expected) {
		return Response.json({ error: "BEEHIIV_WEBHOOK_TOKEN is not set" }, { status: 503 });
	}
	const given = request.nextUrl.searchParams.get("token");
	if (!tokenMatches(given, expected)) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	const rawBody = await request.text();
	let payload: BeehiivWebhookPayload | null = null;
	try {
		payload = rawBody ? (JSON.parse(rawBody) as BeehiivWebhookPayload) : null;
	} catch {
		payload = null;
	}
	if (!payload || typeof payload !== "object") {
		return Response.json({ ok: false, error: "Invalid JSON" }, { status: 200 });
	}

	const email = beehiivEventEmail(payload);
	if (request.nextUrl.searchParams.get("refresh") === "plans") {
		const day = today(request.nextUrl.searchParams.get("zone") ?? undefined);
		if (email) waitUntil(withAccounts(email, async (supabase, user) => void (await Promise.all([announcePlans(supabase, user.id, day), startReadings(supabase, user.id, day)]))));
		return Response.json({ ok: Boolean(email) });
	}
	const eventId = beehiivEventId(payload, rawBody);
	const eventType = beehiivEventType(payload);
	console.log("[beehiiv-webhook] received", { eventId, eventType, email });

	let supabase: ReturnType<typeof getServiceSupabase>;
	try {
		supabase = getServiceSupabase();
	} catch (err) {
		console.error("[beehiiv-webhook] supabase unavailable:", err);
		return Response.json({ ok: false, error: "Storage unavailable" }, { status: 200 });
	}

	const { error } = await supabase.from("marketing_events").insert({
		provider: "beehiiv",
		event_id: eventId,
		event_type: eventType,
		email: email || null,
		payload,
	});
	if (error) {
		// 23505 = unique_violation: BeeHiiv redelivered the same event.
		if (error.code === "23505") {
			console.log("[beehiiv-webhook] duplicate delivery ignored", { eventId });
			return Response.json({ ok: true, duplicate: true });
		}
		console.error("[beehiiv-webhook] event insert failed:", error.message);
	}

	if (email) waitUntil(withAccounts(email, reconcileMarketingForUser));
	return Response.json({ ok: true });
}

export async function GET(): Promise<Response> {
	return Response.json({ ok: true, service: "beehiiv-webhook" });
}

type Db = ReturnType<typeof getServiceSupabase>;

/** Does something for each account with this email. Never throws. */
async function withAccounts(email: string, act: (supabase: Db, user: { id: string; email: string | null }) => Promise<void>): Promise<void> {
	try {
		const supabase = getServiceSupabase();
		const { data, error } = await supabase
			.from("users")
			.select("id, email")
			.ilike("email", emailLikePattern(email))
			.limit(5);
		if (error) {
			console.warn("[beehiiv-webhook] user lookup failed:", error.message);
			return;
		}
		for (const user of (data ?? []) as { id: string; email: string | null }[]) {
			await act(supabase, user);
		}
	} catch (err) {
		console.warn("[beehiiv-webhook] skipped", err);
	}
}
