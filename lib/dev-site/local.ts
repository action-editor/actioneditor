/**
 * The local side of local development against a site
 * (docs/local-development.md). A hosted site does not hand out its database
 * key, so a copy of the app on the owner's computer sends its server-side
 * database, sign-in and storage calls to the site's gateway
 * (lib/dev-site/gateway.ts) with a local development key instead.
 *
 * Set in .env.local:
 *
 *   AE_DEV_SITE=https://<the site>
 *   AE_DEV_SITE_KEY=<the key from the site page>
 *   PUBLIC_SUPABASE_URL / PUBLIC_SUPABASE_ANON_KEY = what
 *     https://<the site>/.well-known/action-editor lists under "supabase"
 *
 * {@link installDevSite} runs once when the server starts
 * (src/server.ts). It puts the key where the database key is read
 * (SUPABASE_SERVICE_ROLE_KEY, in this process only), and wraps fetch so a
 * request to the site's Supabase that carries the key goes to the gateway.
 * Requests with any other key (the browser's anon key, a signed upload link)
 * go straight to Supabase as before, so links stored in the database never
 * name the gateway.
 */

import { GATEWAY_PATH } from "@/lib/dev-site/gateway";
import { looksLikeDevSiteKey } from "@/lib/dev-site/key";

export type DevSiteConfig = { site: string; key: string; supabaseUrl: string };

/** Pure: the mode's settings, null when it is off, or the reason it cannot start. */
export function devSiteConfig(env: Record<string, string | undefined> = process.env): DevSiteConfig | null | { error: string } {
	const rawSite = env.AE_DEV_SITE?.trim();
	const key = env.AE_DEV_SITE_KEY?.trim();
	if (!rawSite && !key) return null;
	if (env.NODE_ENV === "production") return { error: "AE_DEV_SITE is for a development server only; it is ignored in a production build." };
	if (!rawSite || !key) return { error: "Local development against a site needs both AE_DEV_SITE and AE_DEV_SITE_KEY." };
	let site: URL;
	try {
		site = new URL(rawSite);
	} catch {
		return { error: `AE_DEV_SITE is not an address: ${rawSite}` };
	}
	const loopback = site.hostname === "localhost" || site.hostname === "127.0.0.1" || site.hostname === "[::1]";
	if (site.protocol !== "https:" && !(site.protocol === "http:" && loopback)) return { error: "AE_DEV_SITE must be an https address." };
	if (!looksLikeDevSiteKey(key)) return { error: "AE_DEV_SITE_KEY is not a local development key (it starts with aedev_)." };
	const supabaseUrl = env.PUBLIC_SUPABASE_URL?.trim().replace(/\/+$/, "");
	if (!supabaseUrl) return { error: "Set PUBLIC_SUPABASE_URL to the address the site lists at /.well-known/action-editor." };
	return { site: site.origin, key, supabaseUrl };
}

function headerOf(input: RequestInfo | URL, init: RequestInit | undefined, name: string): string | null {
	if (init?.headers) {
		const v = new Headers(init.headers).get(name);
		if (v !== null) return v;
	}
	return typeof input === "object" && "headers" in input ? input.headers.get(name) : null;
}

/** Pure: where a request goes in this mode: the gateway address, or null to leave it alone. */
export function devSiteTarget(url: string, headers: { authorization: string | null; apikey: string | null }, config: DevSiteConfig): string | null {
	if (!url.startsWith(`${config.supabaseUrl}/`)) return null;
	const bearer = headers.authorization ? /^Bearer\s+(\S+)$/i.exec(headers.authorization.trim())?.[1] : null;
	if (bearer !== config.key && !(bearer == null && headers.apikey === config.key)) return null;
	return `${config.site}${GATEWAY_PATH}${url.slice(config.supabaseUrl.length)}`;
}

/** A fetch that sends this mode's database calls through the site. Pure given `base`. */
export function devSiteFetch(base: typeof fetch, config: DevSiteConfig): typeof fetch {
	return ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const target = devSiteTarget(url, { authorization: headerOf(input, init, "authorization"), apikey: headerOf(input, init, "apikey") }, config);
		if (!target) return base(input, init);
		if (typeof input === "string" || input instanceof URL) return base(target, init);
		return base(new Request(target, input), init);
	}) as typeof fetch;
}

let installed = false;

/** Start the mode when .env.local asks for it. Says what it did, or why it could not. */
export async function installDevSite(env: Record<string, string | undefined> = process.env): Promise<void> {
	if (installed) return;
	const config = devSiteConfig(env);
	if (!config) return;
	if ("error" in config) {
		console.warn(`[dev-site] ${config.error}`);
		return;
	}
	installed = true;
	env.SUPABASE_SERVICE_ROLE_KEY = config.key;
	delete env.AE_SUPABASE_SERVICE_ROLE_KEY;
	globalThis.fetch = devSiteFetch(globalThis.fetch.bind(globalThis), config);
	console.warn(`[dev-site] This server reads and writes the data of ${config.site} through its gateway. Jobs you start here run on that site's machines.`);
	try {
		const res = await fetch(`${config.site}/.well-known/action-editor`, { signal: AbortSignal.timeout(10_000) });
		const listed = ((await res.json()) as { supabase?: { url?: string } | null }).supabase?.url?.replace(/\/+$/, "");
		if (listed && listed !== config.supabaseUrl) {
			console.warn(`[dev-site] PUBLIC_SUPABASE_URL is ${config.supabaseUrl}, but ${config.site} lists ${listed}. Use the listed address and its anon key.`);
		}
	} catch (err) {
		console.warn(`[dev-site] Could not read ${config.site}/.well-known/action-editor: ${err instanceof Error ? err.message : String(err)}`);
	}
}
