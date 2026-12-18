/**
 * External ids of host connections (integrations/hosts/apps.ts). For a
 * "site_key" host the id is the site's address, spelled one way per site, so a site connects once however its admin
 * typed the address: lower-case host, no default port, no query, fragment or
 * trailing slash; the path is kept (a site may live in a subdirectory).
 * https only, except http on localhost / 127.0.0.1 for local test sites.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function normalizeSiteUrl(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.trim() || raw.length > 500) return null;
	let u: URL;
	try {
		u = new URL(raw.trim());
	} catch {
		return null;
	}
	if (u.username || u.password) return null;
	const loopback = LOOPBACK.has(u.hostname);
	if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return null;
	const path = u.pathname.replace(/\/+$/, "");
	return `${u.protocol}//${u.host.toLowerCase()}${path}`;
}

/** The origin of a normalised site URL (for frame-ancestors and redirect checks). */
export function siteOrigin(siteUrl: string): string {
	return new URL(siteUrl).origin;
}

/** "example.com/blog" for "https://www.example.com/blog": what a person reads and types to confirm a link. */
export function siteLabel(siteUrl: string): string {
	try {
		const u = new URL(siteUrl);
		const path = u.pathname.replace(/\/+$/, "");
		return `${u.host}${path}`.toLowerCase().replace(/^www\./, "");
	} catch {
		return siteUrl.toLowerCase();
	}
}

