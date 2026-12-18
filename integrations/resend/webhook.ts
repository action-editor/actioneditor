import { createHmac, timingSafeEqual } from "node:crypto";
import type { EmailDeliveryProblem, EmailDeliveryReport } from "@/lib/email/types";

/**
 * Resend's webhooks, which are signed the Svix way: the headers `svix-id`,
 * `svix-timestamp` and `svix-signature`, and a signing secret (`whsec_…`) from
 * the webhook's page in Resend. The signature is HMAC-SHA256 over
 * `id.timestamp.body`, keyed with the base64 part of the secret, sent as
 * `v1,<base64>` (several, space-separated, while a secret is being rotated).
 *
 * The body must be the raw text of the request: a parsed and re-serialised
 * body does not verify.
 */

/** How far a webhook's timestamp may be from now. A captured request cannot be replayed later. */
export const RESEND_WEBHOOK_TOLERANCE_MS = 5 * 60_000;

/** Pure: whether this request was signed with `secret`, recently. False for anything missing or malformed. */
export function verifyResendWebhook(opts: {
	payload: string;
	id: string | null | undefined;
	timestamp: string | null | undefined;
	signature: string | null | undefined;
	secret: string | null | undefined;
	now?: number;
}): boolean {
	const { payload, id, timestamp, signature } = opts;
	const secret = opts.secret?.trim();
	if (!secret || !id || !timestamp || !signature) return false;
	const sentAt = Number(timestamp) * 1000;
	if (!Number.isFinite(sentAt)) return false;
	if (Math.abs((opts.now ?? Date.now()) - sentAt) > RESEND_WEBHOOK_TOLERANCE_MS) return false;

	const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
	if (key.length === 0) return false;
	const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${payload}`).digest();
	for (const part of signature.split(" ")) {
		const [version, value] = part.split(",");
		if (version !== "v1" || !value) continue;
		const given = Buffer.from(value, "base64");
		if (given.length === expected.length && timingSafeEqual(given, expected)) return true;
	}
	return false;
}

/**
 * The events that mean an email did not do its job:
 * - `email.bounced`: the recipient's mail server rejected it for good.
 * - `email.suppressed`: Resend would not send, the address being on the
 *   account's suppression list (it bounced or complained before).
 * - `email.complained`: delivered, and marked as spam.
 * - `email.failed`: not sent because of an error, which can be ours (quota,
 *   key, domain) as well as the address's.
 * A delay (`email.delivery_delayed`) is not one: it ends in a delivery or a bounce.
 */
const PROBLEM_EVENTS: Record<string, EmailDeliveryProblem> = {
	"email.bounced": "bounced",
	"email.suppressed": "suppressed",
	"email.complained": "complained",
	"email.failed": "failed",
};

/**
 * Pure: a Resend webhook event as the core's delivery report (lib/email/delivery.ts), or null for
 * any other event (delivered, opened, delayed) or anything malformed. What the report means is the
 * core's call.
 */
export function deliveryReportFromResendEvent(event: unknown): EmailDeliveryReport | null {
	if (!event || typeof event !== "object") return null;
	const { type, data } = event as { type?: unknown; data?: unknown };
	const problem = typeof type === "string" ? PROBLEM_EVENTS[type] : undefined;
	if (!problem || !data || typeof data !== "object") return null;
	const { tags, to } = data as { tags?: unknown; to?: unknown };
	const first = Array.isArray(to) ? to[0] : to;
	return {
		problem,
		email: typeof first === "string" ? first.trim().toLowerCase() : "",
		tags: tags && typeof tags === "object" ? (tags as Record<string, unknown>) : {},
	};
}
