import { timingSafeEqual } from "node:crypto";
import type { GhlReferralStatus } from "@/lib/ghl/referral-access";

/**
 * FirstPromoter affiliate postbacks + JSON webhooks.
 *
 * Postbacks (affiliate portal → our URL):
 * https://help.firstpromoter.com/en/articles/9625829-how-to-set-up-postbacks-on-firstpromoter
 *
 * JSON webhooks (company-side, richer lead/state payload):
 * https://docs.firstpromoter.com/webhooks/payload
 */

export const FIRSTPROMOTER_POSTBACK_PATH = "/api/firstpromoter/postbacks";

export type FirstPromoterSource = "postback" | "webhook";

/** FirstPromoter's states map onto the core's referral status (lib/ghl/referral-access.ts). */
export type FirstPromoterSubscriptionStatus = GhlReferralStatus;

export type FirstPromoterNormalizedEvent = {
	source: FirstPromoterSource;
	eventId: string | null;
	eventType: string;
	email: string | null;
	uid: string | null;
	leadId: string | null;
	state: string | null;
	subscriptionStatus: FirstPromoterSubscriptionStatus;
	referralKey: string | null;
	campaignName: string | null;
	planName: string | null;
	visitorSubId: string | null;
	rewardAmountCents: number | null;
	conversionAmountCents: number | null;
	customerSince: string | null;
	cancelledAt: string | null;
	occurredAt: string | null;
	payload: Record<string, unknown>;
};

const PLACEHOLDER = /^\{\{[^}]+\}\}$/;

function firstString(
	record: Record<string, unknown>,
	keys: string[],
): string | null {
	for (const key of keys) {
		const raw = record[key];
		if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
		if (typeof raw !== "string") continue;
		const value = raw.trim();
		if (!value || PLACEHOLDER.test(value)) continue;
		return value;
	}
	return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

function flattenParams(
	params: URLSearchParams | Record<string, string | string[] | undefined>,
): Record<string, unknown> {
	if (params instanceof URLSearchParams) {
		const out: Record<string, unknown> = {};
		for (const [key, value] of params.entries()) {
			if (key === "token") continue;
			out[key] = value;
		}
		return out;
	}
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (key === "token") continue;
		if (Array.isArray(value)) out[key] = value[value.length - 1];
		else if (value != null) out[key] = value;
	}
	return out;
}

export function parseMoneyToCents(
	raw: unknown,
	opts?: { unit?: "cents" | "dollars" },
): number | null {
	if (raw == null || raw === "") return null;
	const unit = opts?.unit;
	if (typeof raw === "number" && Number.isFinite(raw)) {
		if (unit === "dollars" || (!unit && !Number.isInteger(raw))) {
			return Math.round(raw * 100);
		}
		return Math.round(raw);
	}
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || PLACEHOLDER.test(trimmed)) return null;
	const n = Number(trimmed.replace(/[$,]/g, ""));
	if (!Number.isFinite(n)) return null;
	if (unit === "cents") return Math.round(n);
	if (unit === "dollars" || trimmed.includes(".")) return Math.round(n * 100);
	return Math.round(n);
}

export function normalizeEventType(raw: string | null): string {
	if (!raw) return "unknown";
	const t = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
	if (
		t === "new_referral" ||
		t === "lead_subscribed" ||
		t === "lead_signup" ||
		t === "subscribed"
	) {
		return t === "lead_signup" ? "lead_signup" : t === "subscribed" ? "lead_subscribed" : t;
	}
	if (t === "new_customer" || t === "lead_becomes_referral") return t;
	if (t === "new_commission" || t === "reward_created") {
		return t === "reward_created" ? "reward_created" : "new_commission";
	}
	if (t === "lead_cancelled" || t === "cancelled" || t === "cancellation") {
		return "lead_cancelled";
	}
	return t;
}

export function subscriptionStatusFromEvent(
	eventType: string,
	state: string | null,
): FirstPromoterSubscriptionStatus {
	const s = (state ?? "").toLowerCase().replace(/[\s-]+/g, "_");
	const e = eventType.toLowerCase();
	if (
		e === "lead_cancelled" ||
		s === "cancelled" ||
		s === "canceled" ||
		s === "refunded"
	) {
		return "cancelled";
	}
	if (
		e === "new_customer" ||
		e === "lead_becomes_referral" ||
		e === "new_commission" ||
		e === "reward_created" ||
		s === "active" ||
		s === "customer"
	) {
		return "active";
	}
	if (
		e === "new_referral" ||
		e === "lead_signup" ||
		s === "signup" ||
		s === "trial" ||
		s === "on_trial"
	) {
		return "trial";
	}
	if (e === "lead_subscribed" || s === "subscribed" || s === "lead") {
		return "lead";
	}
	return "unknown";
}

export function referralKeyFor(event: {
	email: string | null;
	leadId: string | null;
	uid: string | null;
	visitorSubId: string | null;
}): string | null {
	if (event.email) return `email:${event.email.toLowerCase()}`;
	if (event.leadId) return `lead:${event.leadId}`;
	if (event.uid) return `uid:${event.uid}`;
	if (event.visitorSubId) return `sub:${event.visitorSubId}`;
	return null;
}

function fromWebhookJson(body: Record<string, unknown>): FirstPromoterNormalizedEvent | null {
	const event = asRecord(body.event);
	const data = asRecord(body.data);
	if (!event && !data) return null;
	if (!event && !("email" in body || "state" in body || "id" in body)) return null;

	const ev = event ?? {};
	const d = data ?? body;
	const lead = asRecord(d.lead) ?? d;
	const promotion = asRecord(d.promotion);
	const eventType = normalizeEventType(
		firstString(ev, ["type", "etype"]) ?? firstString(d, ["type", "etype"]),
	);
	const email = firstString(lead, ["email"]) ?? firstString(d, ["email"]);
	const state =
		firstString(lead, ["state", "status"]) ?? firstString(d, ["state", "status"]);
	const leadId =
		firstString(lead, ["id", "lead_id"]) ??
		(eventType === "reward_created" || eventType === "new_commission"
			? null
			: firstString(d, ["id"]));
	const visitorSubId = firstString(d, ["visitor_sub_id", "visitorSubId", "sub_id"]);
	const uid = firstString(lead, ["uid"]) ?? firstString(d, ["uid"]);
	const campaignName =
		firstString(promotion ?? {}, ["campaign_name"]) ??
		firstString(asRecord(d.campaign) ?? {}, ["name"]) ??
		firstString(d, ["campaign_name", "campaign"]);
	const rewardAmountCents = parseMoneyToCents(d.amount, { unit: "cents" });
	const conversionAmountCents = parseMoneyToCents(d.conversion_amount, {
		unit: "cents",
	});

	const normalized = {
		source: "webhook" as const,
		eventId: firstString(ev, ["id"]) ?? firstString(d, ["event_id"]),
		eventType,
		email,
		uid,
		leadId,
		state,
		subscriptionStatus: subscriptionStatusFromEvent(eventType, state),
		referralKey: null as string | null,
		campaignName,
		planName: firstString(lead, ["plan_name"]) ?? firstString(d, ["plan_name"]),
		visitorSubId,
		rewardAmountCents,
		conversionAmountCents,
		customerSince:
			firstString(lead, ["customer_since"]) ?? firstString(d, ["customer_since"]),
		cancelledAt:
			firstString(lead, ["cancelled_at"]) ?? firstString(d, ["cancelled_at"]),
		occurredAt:
			firstString(ev, ["created_at"]) ??
			firstString(d, ["created_at"]) ??
			null,
		payload: body,
	};
	normalized.referralKey = referralKeyFor(normalized);
	return normalized;
}

function fromPostbackParams(
	flat: Record<string, unknown>,
): FirstPromoterNormalizedEvent {
	const eventType = normalizeEventType(
		firstString(flat, [
			"event",
			"etype",
			"event_type",
			"type",
			"trigger",
			"trigger_name",
		]),
	);
	const email = firstString(flat, ["email", "lead_email", "customer_email"]);
	const state = firstString(flat, ["state", "status", "referral_state"]);
	const event = {
		source: "postback" as const,
		eventId: firstString(flat, ["event_id", "eid"]),
		eventType,
		email,
		uid: firstString(flat, ["uid", "lead_uid"]),
		leadId: firstString(flat, ["lead_id", "id"]),
		state,
		subscriptionStatus: subscriptionStatusFromEvent(eventType, state),
		referralKey: null as string | null,
		campaignName: firstString(flat, ["campaign", "campaign_name"]),
		planName: firstString(flat, ["plan", "plan_name"]),
		visitorSubId: firstString(flat, [
			"sub_id",
			"visitor_sub_id",
			"fp_sid",
			"click_id",
		]),
		rewardAmountCents: parseMoneyToCents(
			flat.reward_amount ?? flat.amount ?? flat.commission,
			{ unit: "dollars" },
		),
		conversionAmountCents: parseMoneyToCents(
			flat.conversion_amount ?? flat.sale_amount,
			{ unit: "dollars" },
		),
		customerSince: firstString(flat, ["customer_since"]),
		cancelledAt: firstString(flat, ["cancelled_at"]),
		occurredAt: firstString(flat, ["created_at", "occurred_at", "timestamp"]),
		payload: flat,
	};
	event.referralKey = referralKeyFor(event);
	return event;
}

export function parseFirstPromoterPayload(input: {
	query: URLSearchParams | Record<string, string | string[] | undefined>;
	body?: unknown;
}): FirstPromoterNormalizedEvent {
	const queryFlat = flattenParams(input.query);
	const body = asRecord(input.body);
	if (body) {
		const webhook = fromWebhookJson(body);
		if (webhook) {
			if (!webhook.visitorSubId && queryFlat.sub_id) {
				webhook.visitorSubId = firstString(queryFlat, [
					"sub_id",
					"visitor_sub_id",
					"fp_sid",
				]);
			}
			return webhook;
		}
		return fromPostbackParams({ ...queryFlat, ...body });
	}
	return fromPostbackParams(queryFlat);
}

export function postbackSecret(): string | null {
	const secret = process.env.FIRSTPROMOTER_POSTBACK_SECRET?.trim();
	return secret || null;
}

function extractedToken(
	query: URLSearchParams,
	headerToken: string | null,
): string | null {
	const fromQuery = query.get("token")?.trim();
	if (fromQuery) return fromQuery;
	if (!headerToken) return null;
	const bearer = headerToken.match(/^Bearer\s+(.+)$/i);
	return (bearer?.[1] ?? headerToken).trim() || null;
}

export function verifyPostbackSecret(
	query: URLSearchParams,
	authorizationHeader: string | null,
	xSecretHeader: string | null,
): "ok" | "missing_config" | "unauthorized" {
	const expected = postbackSecret();
	if (!expected) return "missing_config";
	const got =
		extractedToken(query, authorizationHeader) ?? xSecretHeader?.trim() ?? null;
	if (!got) return "unauthorized";
	const a = Buffer.from(got);
	const b = Buffer.from(expected);
	if (a.length !== b.length) return "unauthorized";
	try {
		return timingSafeEqual(a, b) ? "ok" : "unauthorized";
	} catch {
		return "unauthorized";
	}
}

export function parseIsoDate(raw: string | null): string | null {
	if (!raw) return null;
	const ms = Date.parse(raw);
	if (!Number.isFinite(ms)) return null;
	return new Date(ms).toISOString();
}


export function recommendedPostbackUrls(origin: string, secret: string): {
	event: string;
	trigger: string;
	url: string;
}[] {
	const base = `${origin.replace(/\/$/, "")}${FIRSTPROMOTER_POSTBACK_PATH}`;
	const common =
		`token=${encodeURIComponent(secret)}` +
		`&email={{lead.email}}&uid={{lead.uid}}&lead_id={{lead.id}}` +
		`&state={{lead.state}}&sub_id={{visitor.sub_id}}&event_id={{event.id}}` +
		`&etype={{event.etype}}&campaign={{promotion.campaign_name}}` +
		`&plan={{lead.plan_name}}`;
	return [
		{
			event: "new_referral",
			trigger: "New Referral (trial / signup)",
			url: `${base}?${common}&event=new_referral`,
		},
		{
			event: "new_customer",
			trigger: "New Customer (first payment)",
			url: `${base}?${common}&event=new_customer`,
		},
		{
			event: "new_commission",
			trigger: "New Commission",
			url:
				`${base}?${common}&event=new_commission` +
				`&amount={{reward.amount | divided_by: 100.0}}` +
				`&conversion_amount={{reward.conversion_amount | divided_by: 100.0}}`,
		},
		{
			event: "lead_subscribed",
			trigger: "Lead Subscribed (HighLevel step 1)",
			url: `${base}?${common}&event=lead_subscribed`,
		},
		{
			event: "lead_cancelled",
			trigger: "Lead Cancelled",
			url: `${base}?${common}&event=lead_cancelled`,
		},
	];
}
