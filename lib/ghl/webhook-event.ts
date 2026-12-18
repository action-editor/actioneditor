/**
 * Whether a signed HighLevel marketplace webhook (INSTALL, UNINSTALL) is meant
 * for this app and recent enough to act on. Pure apart from the replay memory.
 *
 * The signature (webhook-signature.ts) is HighLevel's one global Ed25519 key:
 * it proves HighLevel sent the body, not that the body is about our app. Every
 * marketplace app's events are signed with it, so a signed UNINSTALL another
 * app received for a location, or an old one of ours, would pass the signature
 * and switch that location off here. So the body's `appId` must be ours and
 * its `timestamp`, when it has one, recent.
 *
 * Our app id is the part of GHL_CLIENT_ID before the first "-" (HighLevel
 * client ids are `<appId>-<suffix>`, the same reading as lib/ghl/install.ts).
 */

/** Oldest event acted on. HighLevel sends at once; its retries come within minutes. */
export const GHL_WEBHOOK_MAX_AGE_MS = 10 * 60 * 1000;
/** Clock skew allowed for a timestamp in the future. */
export const GHL_WEBHOOK_MAX_SKEW_MS = 2 * 60 * 1000;

/** Our HighLevel app id, from GHL_CLIENT_ID; null when it is not set. */
export function ghlAppId(env: Record<string, string | undefined> = process.env): string | null {
	const clientId = env.GHL_CLIENT_ID?.trim();
	if (!clientId) return null;
	const appId = clientId.split("-")[0]?.trim();
	return appId || null;
}

export type GhlWebhookCheck = { ok: true } | { ok: false; status: number; reason: string };

/** Whether this (already signature-checked) event is for our app and fresh. */
export function checkGhlWebhookEvent(
	payload: { appId?: unknown; timestamp?: unknown },
	options: { appId: string | null; now?: number },
): GhlWebhookCheck {
	if (!options.appId) return { ok: false, status: 503, reason: "GHL_CLIENT_ID is not set" };
	if (typeof payload.appId !== "string" || payload.appId.trim() !== options.appId) {
		return { ok: false, status: 403, reason: "event is for another HighLevel app" };
	}
	if (payload.timestamp !== undefined && payload.timestamp !== null) {
		const at =
			typeof payload.timestamp === "number"
				? payload.timestamp
				: typeof payload.timestamp === "string"
					? Date.parse(payload.timestamp)
					: Number.NaN;
		if (!Number.isFinite(at)) return { ok: false, status: 400, reason: "unreadable timestamp" };
		const now = options.now ?? Date.now();
		if (now - at > GHL_WEBHOOK_MAX_AGE_MS) return { ok: false, status: 409, reason: "event is too old" };
		if (at - now > GHL_WEBHOOK_MAX_SKEW_MS) return { ok: false, status: 409, reason: "event is from the future" };
	}
	return { ok: true };
}

/**
 * Best-effort replay memory for `webhookId`, per server instance, for as long
 * as an event stays fresh. There is no table for webhook ids; across instances
 * the freshness window above is what limits a replay.
 */
const seen = new Map<string, number>();
const SEEN_MAX = 5000;

/** True the first time this id is seen (within the freshness window); false for a repeat. */
export function firstSightOfGhlWebhook(webhookId: unknown, now: number = Date.now()): boolean {
	if (typeof webhookId !== "string" || !webhookId.trim()) return true;
	for (const [id, at] of seen) {
		if (now - at <= GHL_WEBHOOK_MAX_AGE_MS + GHL_WEBHOOK_MAX_SKEW_MS && seen.size <= SEEN_MAX) break;
		seen.delete(id);
	}
	const id = webhookId.trim();
	if (seen.has(id)) return false;
	seen.set(id, now);
	return true;
}
