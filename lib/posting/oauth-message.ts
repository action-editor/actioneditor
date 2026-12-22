/**
 * Which `message` events a page that opened HighLevel's social-connect popup
 * may act on. HighLevel's last page in that popup tells the opener
 * `{ page: "social_media_posting", actionType, platform, accountId, … }`.
 * Only the popup this page opened counts (`source`), and only from our own
 * origin (the proxied start page) or HighLevel's: any other window or frame
 * could otherwise post an accountId of its choosing into the page.
 *
 * Browser-safe: no server imports.
 */

/** HighLevel's own domains (its API, app and white-label asset hosts). */
const HIGHLEVEL_DOMAINS = ["leadconnectorhq.com", "gohighlevel.com", "msgsndr.com", "highlevel.com"] as const;

export function isTrustedSocialOAuthOrigin(origin: string, ownOrigin: string): boolean {
	if (!origin || origin === "null") return false;
	if (origin === ownOrigin) return true;
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}
	if (url.protocol !== "https:") return false;
	const host = url.hostname.toLowerCase();
	return HIGHLEVEL_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * The HighLevel popup's message data when `event` comes from `popup` (the
 * window this page opened) on a trusted origin; null for anything else.
 */
export function socialOAuthMessage(
	event: Pick<MessageEvent, "data" | "origin" | "source">,
	popup: unknown,
	ownOrigin: string,
): Record<string, unknown> | null {
	if (!popup || event.source !== popup) return null;
	if (!isTrustedSocialOAuthOrigin(event.origin, ownOrigin)) return null;
	const data = event.data as unknown;
	if (!data || typeof data !== "object") return null;
	if ((data as { page?: unknown }).page !== "social_media_posting") return null;
	return data as Record<string, unknown>;
}
