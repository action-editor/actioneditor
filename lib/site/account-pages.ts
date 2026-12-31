/**
 * Small helpers the sign-in and account pages share: the session cookie's name, the app's
 * name, safe "next" paths, the newsletter's address.
 */
import { siteName } from "@/lib/site/name";
import { siteSettings } from "@/lib/site/settings";

/** First-party paid upgrade page. */
export const DEFAULT_UPGRADE_PATH = "/upgrade";

/** Host-only first-party session cookie set at sign-in. */
export const FIRST_PARTY_SESSION_COOKIE = "ae_session";

/** The newsletter's sign-up page: the build's, else the one set in /admin → Site. Null: none. */
export function getNewsletterOptinUrl(): string | null {
	return process.env.PUBLIC_NEWSLETTER_OPTIN_URL?.trim() || siteSettings().newsletter?.url || null;
}

/**
 * Free accounts: any signed-in account may use the editor, as Free.
 * `FREE_EDITOR_ACCESS=0` turns it off (then only paid accounts get in).
 */
export function freeEditorAccessEnabled(): boolean {
	return process.env.FREE_EDITOR_ACCESS !== "0";
}

/** What the app's workspace, and what it sends by email, is called: the site's own name. */
export function getAppExperienceName(): string {
	return siteName();
}

/** The BeeHiiv publication this site writes to: the build's, else the one set in /admin → Site. Null: none. */
export function getBeehiivPublicationId(): string | null {
	return process.env.BEEHIIV_PUBLICATION_ID?.trim() || siteSettings().newsletter?.beehiivPublicationId || null;
}

/**
 * Only same-origin relative paths. Blocks protocol-relative and absolute URLs, and the
 * spellings a URL parser turns into one: a tab, newline or other control character or
 * whitespace (`/\t/evil.com` parses as `//evil.com`), a backslash, `//` anywhere. What is
 * left is parsed against a placeholder origin and must stay on it; the parsed path, query
 * and hash are returned, so what a redirect sends is what was checked.
 */
export function safeNextPath(
	next: string | null | undefined,
	fallback = "/app",
): string {
	if (!next || typeof next !== "string") return fallback;
	if (!next.startsWith("/")) return fallback;
	// Control characters (C0, DEL, C1), any whitespace (incl. Unicode spaces), backslashes, `//`.
	for (let i = 0; i < next.length; i++) {
		const c = next.charCodeAt(i);
		if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return fallback;
	}
	if (/[\s\\]/.test(next)) return fallback;
	if (next.includes("//")) return fallback;
	const base = "https://x.invalid";
	let url: URL;
	try {
		url = new URL(next, base);
	} catch {
		return fallback;
	}
	if (url.origin !== base) return fallback;
	const path = `${url.pathname}${url.search}${url.hash}`;
	return path.startsWith("/") && !path.startsWith("//") ? path : fallback;
}

/** First-party team seat invite. Invitees may log in without a plan. */
export function isTeamInvitePath(next: string | null | undefined): boolean {
	if (!next) return false;
	return /^\/team\/invite\/[A-Za-z0-9_-]+\/?$/.test(next);
}

export function getUpgradePath(): string {
	const raw = process.env.PUBLIC_UPGRADE_PATH?.trim();
	return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : DEFAULT_UPGRADE_PATH;
}

export function firstPartyLoginStartHref(next?: string | null): string {
	return `/login?next=${encodeURIComponent(safeNextPath(next))}`;
}
