/**
 * What a page knows about the site it is on: its public address, name and support email. The
 * root route reads them on the server (the build's variables, then /admin → Site) and hands
 * them to the page (src/routes/__root.tsx); code in the browser asks here instead of naming a
 * domain. Client-safe, no imports.
 */
export interface PublicSite {
	/** `https://host`, no trailing slash. Null: nothing names it, so the page's own address is used. */
	origin: string | null;
	name: string;
	supportEmail: string | null;
}

let current: PublicSite = { origin: null, name: "Action Editor", supportEmail: null };

/** Set by the root route as it renders, on the server and again in the browser. */
export function setPublicSite(next: PublicSite): void {
	current = { ...next, origin: next.origin ? next.origin.replace(/\/+$/, "") : null };
}

export function publicSite(): Readonly<PublicSite> {
	return current;
}

/** The site's public address: the one it was given, else the address of the page being shown. "" only on a server with neither. */
export function publicSiteOrigin(): string {
	if (current.origin) return current.origin;
	return typeof window !== "undefined" && window.location?.origin ? window.location.origin : "";
}

/** An address on this site: `publicSiteUrl("/api/mcp")`. */
export function publicSiteUrl(path: string): string {
	return `${publicSiteOrigin()}${path.startsWith("/") ? path : `/${path}`}`;
}
