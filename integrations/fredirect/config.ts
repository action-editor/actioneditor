/** fRedirect's address and this app's client credentials (manifest env). Server only. */

export function fredirectOrigin(env: Record<string, string | undefined> = process.env): string {
	const raw = env.FREDIRECT_ORIGIN?.trim() || "https://fredirect.com";
	try {
		return new URL(raw).origin;
	} catch {
		return "https://fredirect.com";
	}
}

export function fredirectClient(env: Record<string, string | undefined> = process.env): { id: string; secret: string } | null {
	const secret = env.FREDIRECT_CLIENT_SECRET?.trim();
	if (!secret) return null;
	return { id: env.FREDIRECT_CLIENT_ID?.trim() || "actioneditor", secret };
}

/** Where fRedirect sends the person back; must be listed in fRedirect's CONNECT_CLIENTS. */
export function fredirectRedirectUri(appOrigin: string): string {
	return `${appOrigin}/api/fredirect/callback`;
}

/** The credentials row's provider name (user_provider_credentials.provider). */
export const FREDIRECT_PROVIDER = "fredirect";

/**
 * A copy of fRedirect a person runs on their own domain, as an origin ("https://links.example.com"),
 * or null when `raw` is not one: https only, the default port, no user name, path, query or hash.
 * A bare host name gets https://. Whether the host is public is checked when a request is sent
 * (requestPublicUrl in lib/rss/public-url.ts).
 */
export function ownFredirectOrigin(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	let value = raw.trim();
	if (!value || value.length > 300) return null;
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
	if (url.search || url.hash || (url.pathname !== "/" && url.pathname !== "/app" && url.pathname !== "/app/")) return null;
	// A name with a dot; an IP address is refused here and again by requestPublicUrl if private.
	if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(url.hostname) || /^[\d.]+$/.test(url.hostname)) return null;
	return url.origin;
}
