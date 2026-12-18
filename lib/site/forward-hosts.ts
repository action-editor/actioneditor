/**
 * Other domains pointed at this site (/admin → Site → "Other domains", the `forwardHosts`
 * setting): a page a person browses there forwards to the same path on the site's own address
 * (`address`, lib/site/app-origin.ts). Everything else stays on the host it was asked on:
 *  - /api (callbacks, webhooks and OAuth addresses registered on that domain: a redirect drops
 *    their POST bodies, cookies and headers) and discovery files;
 *  - /worker, /live and /ai-window, which machines open on the host they were given;
 *  - /ext and anything asked for inside a frame: the redirect would drop the embed's session;
 *  - anything but GET/HEAD (a form or server action already in flight).
 */
import { siteSettings } from "@/lib/site/settings";

/** First path segments that are pages a person browses. Only these, and the root, forward. */
const PAGE_SEGMENTS = new Set([
	"app",
	"avatar-invite",
	"cloned-voice-invite",
	"coming-soon",
	"connect",
	"dashboard",
	"developers",
	"discover",
	"document",
	"experiences",
	"guest",
	"inspiration-invite",
	"invite",
	"licenses",
	"login",
	"mcp",
	"object-invite",
	"plan",
	"plugins",
	"privacy",
	"projects",
	"recorder",
	"set",
	"set-invite",
	"signup",
	"social",
	"start",
	"storyline-invite",
	"team",
	"terms",
	"u",
	"ugc",
	"upgrade",
	"upload",
]);

export interface ForwardRequest {
	host: string;
	pathname: string;
	search?: string;
	method?: string;
	/** The request's `Sec-Fetch-Dest`. */
	fetchDest?: string | null;
}

/** Pure: where this request forwards to, or null to serve it here. */
export function forwardUrlFor(opts: ForwardRequest, forwardHosts: readonly string[], address: string | null): string | null {
	if (!address || forwardHosts.length === 0) return null;
	const dest = (opts.fetchDest ?? "").toLowerCase();
	if (dest === "iframe" || dest === "frame" || dest === "embed" || dest === "object") return null;
	const host = opts.host.replace(/:\d+$/, "").trim().toLowerCase().replace(/\.$/, "");
	if (!forwardHosts.includes(host)) return null;
	// The site's own host is never forwarded to itself, whatever the list says.
	try {
		if (new URL(address).hostname.toLowerCase() === host) return null;
	} catch {
		return null;
	}
	const method = (opts.method ?? "GET").toUpperCase();
	if (method !== "GET" && method !== "HEAD") return null;
	const first = opts.pathname.split("/")[1] ?? "";
	if (first !== "" && !PAGE_SEGMENTS.has(first)) return null;
	const path = first === "" || first === "start" ? "/" : opts.pathname;
	return `${address.replace(/\/+$/, "")}${path}${opts.search ?? ""}`;
}

/** {@link forwardUrlFor} with the site's own settings. */
export function siteForwardUrl(opts: ForwardRequest): string | null {
	const settings = siteSettings();
	return forwardUrlFor(opts, settings.forwardHosts, settings.address);
}
