/**
 * The host and origin a request was made to, for same-origin checks and the OAuth issuer.
 *
 * The request's own `Host` is what proxy.ts and src/server.ts route by, and it is the public
 * host on both platforms the app runs on: Vercel and Cloudflare Workers each set it to the
 * domain the browser asked for. `X-Forwarded-Host` is a header anyone can send, and a server
 * with no proxy in front (a self-hosted copy) passes it through as sent, so it is honoured
 * only when the request's own host is a loopback address: the app behind a local proxy or a
 * development tunnel (cloudflared, ngrok), where the forwarded host is the only public one.
 *
 * Pure: reads the URL and headers only.
 */

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function hostnameOf(host: string): string {
	const h = host.trim().toLowerCase();
	if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
	return h.replace(/:\d+$/, "");
}

/** Whether a host is this very computer, with or without a port. */
export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTNAMES.has(hostnameOf(host));
}

export function requestPublicHost(request: { url: string; headers: Headers }): string {
	let urlHost = "";
	try {
		urlHost = new URL(request.url).host;
	} catch {
		/* a relative url: the Host header decides */
	}
	const own = request.headers.get("host")?.trim() || urlHost;
	const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
	if (forwarded && isLoopbackHost(own)) return forwarded;
	return own;
}

/**
 * https when the request came in by it, or when the proxy in front says the browser used it
 * (`X-Forwarded-Proto`): such a proxy asks this server by http. The header only ever turns http into https.
 */
export function requestPublicOrigin(request: { url: string; headers: Headers }): string {
	let proto = "https";
	try {
		proto = new URL(request.url).protocol.replace(/:$/, "");
	} catch {
		/* keep https */
	}
	const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
	return `${forwarded === "https" ? "https" : proto}://${requestPublicHost(request)}`;
}

/**
 * The request's own address as the browser has it. src/server.ts gives it to every request before
 * anything reads one, so `request.url` and `nextUrl` are right wherever they are used.
 */
export function requestPublicHref(request: { url: string; headers: Headers }): string {
	try {
		const url = new URL(request.url);
		const { origin, href } = new URL(requestPublicOrigin(request));
		// A Host that is more than a host ("a@b", "a/b") names nothing: the address stays as it came.
		if (origin === url.origin || href !== `${origin}/`) return request.url;
		return `${origin}${url.pathname}${url.search}`;
	} catch {
		return request.url;
	}
}
