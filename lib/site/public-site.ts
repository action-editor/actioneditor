/**
 * What a page knows about the site it is on: its public address, name and support email. The
 * root route reads them on the server (the build's variables, then /admin → Site) and hands
 * them to the page (src/routes/__root.tsx); code in the browser asks here instead of naming a
 * domain. Client-safe.
 */
import { serverContext } from "@/lib/source/store/server-context";

export interface PublicSite {
	/** The address the owner named: `https://host`, no trailing slash. Null: none, so the page's own address is used. */
	origin: string | null;
	/** The hosts that are the site, for the rules in sites/action-editor/host.ts. Null: every host it is reached on. */
	hosts: string[] | null;
	name: string;
	supportEmail: string | null;
}

/** On the server, where many pages are made at once, all with the same values: nothing of one request goes in here. */
let current: PublicSite = { origin: null, hosts: null, name: "Action Editor", supportEmail: null };

/** The address the request being answered came in on (lib/site/app-origin.ts sets it). */
export const askedAddress = serverContext<string>();

/** Set by the root route as it renders, on the server and again in the browser. */
export function setPublicSite(next: PublicSite): void {
	current = { ...next, origin: next.origin ? next.origin.replace(/\/+$/, "") : null };
}

export function publicSite(): Readonly<PublicSite> {
	return current;
}

/** The site's public address: the one it was given, else the one the page was asked for by. "" only on a server that is answering nothing. */
export function publicSiteOrigin(): string {
	if (current.origin) return current.origin;
	return (typeof window === "undefined" ? askedAddress.getStore() : window.location?.origin) || "";
}

/** An address on this site: `publicSiteUrl("/api/mcp")`. */
export function publicSiteUrl(path: string): string {
	return `${publicSiteOrigin()}${path.startsWith("/") ? path : `/${path}`}`;
}
