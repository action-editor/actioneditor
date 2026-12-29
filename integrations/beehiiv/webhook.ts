import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Pure helpers for the BeeHiiv webhook receiver (app/api/beehiiv/webhook).
 * BeeHiiv does not sign deliveries, so the receiver authenticates with a token
 * in the URL; the payload is only ever a hint to re-read the subscription.
 */

export type BeehiivWebhookPayload = {
	id?: unknown;
	uid?: unknown;
	event_type?: unknown;
	type?: unknown;
	email?: unknown;
	subscriber?: { email?: unknown } | null;
	subscription?: { email?: unknown } | null;
	data?: {
		id?: unknown;
		email?: unknown;
		status?: unknown;
		subscription?: { email?: unknown } | null;
	} | null;
};

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** The delivery's own id when it carries one, else a hash of the raw body. */
export function beehiivEventId(payload: BeehiivWebhookPayload | null, rawBody: string): string {
	const given = str(payload?.id) || str(payload?.uid);
	if (given) return given;
	return `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;
}

/** The subscriber's email, lower-cased; "" when absent. An event has it under `data`; what an automation's webhook step sends is not documented. */
export function beehiivEventEmail(payload: BeehiivWebhookPayload | null): string {
	const data = payload?.data;
	const email = str(data?.email) || str(data?.subscription?.email) || str(payload?.email) || str(payload?.subscriber?.email) || str(payload?.subscription?.email);
	return email.toLowerCase();
}

/** The event type ("subscription.created", ...) or "unknown". */
export function beehiivEventType(payload: BeehiivWebhookPayload | null): string {
	return str(payload?.event_type) || str(payload?.type) || "unknown";
}

/** Constant-time comparison; false when either side is empty or lengths differ. */
export function tokenMatches(given: string | null | undefined, expected: string | null | undefined): boolean {
	if (!given || !expected) return false;
	const a = Buffer.from(given, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}
