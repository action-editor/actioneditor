import type { AppRequest } from "@/src/web/http";
import { applyGhlReferralLifecycle, recordGhlReferralUpdate } from "@/lib/ghl/referral-lifecycle";
import {
	parseFirstPromoterPayload,
	parseIsoDate,
	recommendedPostbackUrls,
	verifyPostbackSecret,
	type FirstPromoterNormalizedEvent,
} from "../postbacks";
import { shownOrigin } from "@/lib/site/app-origin";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET/POST /api/firstpromoter/postbacks
 *
 * Receives FirstPromoter affiliate postbacks (query-string templates) and
 * optional JSON webhooks. Auth is `?token=` or `Authorization: Bearer`
 * matching FIRSTPROMOTER_POSTBACK_SECRET.
 *
 * Paste these URLs in the HighLevel Affiliate Portal → Postbacks:
 * https://help.firstpromoter.com/en/articles/9625829-how-to-set-up-postbacks-on-firstpromoter
 */

function auth(request: AppRequest): Response | null {
	const result = verifyPostbackSecret(
		request.nextUrl.searchParams,
		request.headers.get("authorization"),
		request.headers.get("x-firstpromoter-secret"),
	);
	if (result === "missing_config") {
		return Response.json(
			{ error: "FIRSTPROMOTER_POSTBACK_SECRET is not configured" },
			{ status: 503 },
		);
	}
	if (result === "unauthorized") {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	return null;
}

async function readBody(request: AppRequest): Promise<unknown> {
	const contentType = request.headers.get("content-type") ?? "";
	if (request.method === "GET") return undefined;
	const text = await request.text();
	if (!text) return undefined;
	if (contentType.includes("application/x-www-form-urlencoded")) {
		return Object.fromEntries(new URLSearchParams(text).entries());
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return { raw: text };
	}
}

async function persist(event: FirstPromoterNormalizedEvent) {
	const supabase = getServiceSupabase();
	const occurredAt = parseIsoDate(event.occurredAt) ?? new Date().toISOString();
	const customerSince = parseIsoDate(event.customerSince);
	const cancelledAt = parseIsoDate(event.cancelledAt);
	const email = event.email?.trim().toLowerCase() || null;

	const row = {
		source: event.source,
		event_id: event.eventId,
		event_type: event.eventType,
		referral_key: event.referralKey,
		email,
		uid: event.uid,
		lead_id: event.leadId,
		state: event.state,
		subscription_status: event.subscriptionStatus,
		campaign_name: event.campaignName,
		plan_name: event.planName,
		visitor_sub_id: event.visitorSubId,
		reward_amount_cents: event.rewardAmountCents,
		conversion_amount_cents: event.conversionAmountCents,
		customer_since: customerSince,
		cancelled_at: cancelledAt,
		occurred_at: occurredAt,
		payload: event.payload,
	};

	if (event.eventId) {
		const { data: existing } = await supabase
			.from("firstpromoter_events")
			.select("id")
			.eq("event_id", event.eventId)
			.maybeSingle();
		if (existing) {
			return { duplicate: true as const, referralKey: event.referralKey };
		}
	}

	const { error: insertErr } = await supabase.from("firstpromoter_events").insert(row);
	if (insertErr) {
		if (insertErr.code === "23505") {
			return { duplicate: true as const, referralKey: event.referralKey };
		}
		throw insertErr;
	}

	if (!event.referralKey) {
		return { duplicate: false as const, referralKey: null };
	}

	// The referral's state and what it grants belong to the core (lib/ghl/referral-*): this
	// integration only feeds it.
	await recordGhlReferralUpdate({
		referralKey: event.referralKey,
		email,
		uid: event.uid,
		leadId: event.leadId,
		state: event.state,
		subscriptionStatus: event.subscriptionStatus,
		campaignName: event.campaignName,
		planName: event.planName,
		visitorSubId: event.visitorSubId,
		customerSince,
		cancelledAt,
		eventType: event.eventType,
		occurredAt,
		rewardAmountCents: event.rewardAmountCents,
		payload: event.payload,
	});

	return { duplicate: false as const, referralKey: event.referralKey };
}

async function handle(request: AppRequest): Promise<Response> {
	const denied = auth(request);
	if (denied) return denied;

	const body = await readBody(request);
	const event = parseFirstPromoterPayload({
		query: request.nextUrl.searchParams,
		body,
	});

	try {
		const result = await persist(event);
		await applyGhlReferralLifecycle(result.referralKey);
		console.log("[firstpromoter-postback]", {
			eventType: event.eventType,
			status: event.subscriptionStatus,
			email: event.email,
			duplicate: result.duplicate,
		});
		return Response.json({
			ok: true,
			duplicate: result.duplicate,
			eventType: event.eventType,
			subscriptionStatus: event.subscriptionStatus,
			referralKey: result.referralKey,
		});
	} catch (err) {
		console.error("[firstpromoter-postback] persist failed", err);
		return Response.json({ error: "Failed to store postback" }, { status: 500 });
	}
}

export async function GET(request: AppRequest): Promise<Response> {
	if (request.nextUrl.searchParams.get("setup") === "1") {
		const denied = auth(request);
		if (denied) return denied;
		const origin = process.env.PUBLIC_APP_ORIGIN?.trim() || shownOrigin(request);
		const secret = process.env.FIRSTPROMOTER_POSTBACK_SECRET!;
		return Response.json({
			ok: true,
			urls: recommendedPostbackUrls(origin, secret),
		});
	}
	return handle(request);
}

export async function POST(request: AppRequest): Promise<Response> {
	return handle(request);
}
