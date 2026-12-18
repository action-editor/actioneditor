/**
 * The account's job link on a desktop app (desktop/src/comfy-fleet.ts): which
 * address it may poll for the account's jobs and send its worker token to.
 *
 * The app signs in to one site, the person's choice (lib/desktop/site-choice.ts),
 * and takes jobs from that site and no other. A link saved for another site,
 * or for an address that is not a site's root, is dropped with its token.
 *
 * Pure, no imports. Tested in test/desktop-security-links.test.ts.
 */

/** The address a link may name: a site's root over https, or a local dev server. */
export function linkAddressOk(raw: string): boolean {
	try {
		const url = new URL(raw);
		if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) return false;
		return url.protocol === "https:" || (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"));
	} catch {
		return false;
	}
}

/** Whether a link's address (with or without the trailing slash) is the chosen site's own origin. */
export function linkBelongsToSite(appBaseUrl: string, siteOrigin: string): boolean {
	try {
		const url = new URL(appBaseUrl);
		if (url.pathname.replace(/\/+$/, "") !== "" || url.search || url.hash) return false;
		return linkAddressOk(`${url.origin}/`) && url.origin === new URL(siteOrigin).origin;
	} catch {
		return false;
	}
}
