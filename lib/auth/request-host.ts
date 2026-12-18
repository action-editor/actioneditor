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

export function requestPublicHost(request: { url: string; headers: Headers }): string {
	let urlHost = "";
	try {
		urlHost = new URL(request.url).host;
	} catch {
		/* a relative url: the Host header decides */
	}
	const own = request.headers.get("host")?.trim() || urlHost;
	const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
	if (forwarded && LOOPBACK_HOSTNAMES.has(hostnameOf(own))) return forwarded;
	return own;
}

export function requestPublicOrigin(request: { url: string; headers: Headers }): string {
	let urlProto = "https";
	try {
		urlProto = new URL(request.url).protocol.replace(/:$/, "");
	} catch {
		/* keep https */
	}
	const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
	const proto = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : urlProto;
	return `${proto}://${requestPublicHost(request)}`;
}
