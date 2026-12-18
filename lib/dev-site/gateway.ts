/**
 * The site's side of local development: what the gateway route
 * (app/api/dev-site/gateway/[...path]/route.ts) forwards to the site's own
 * Supabase, and how. Pure but for {@link forwardToSupabase}'s one fetch.
 *
 * Only the three Supabase services the app's server uses are reachable
 * (database, sign-in admin, storage), and only with the site's current local
 * development key (lib/dev-site/key.ts). The caller's key never reaches
 * Supabase: the site's own key goes in its place.
 */

export const GATEWAY_PATH = "/api/dev-site/gateway";
const SERVICES = ["rest/v1", "auth/v1", "storage/v1"] as const;

/** The path under the Supabase address a gateway request names, or null when it is not one the gateway serves. */
export function gatewayUpstreamPath(segments: readonly string[]): string | null {
	if (segments.length < 2) return null;
	if (segments.some((s) => !s || s === "." || s === ".." || s.includes("/") || s.includes("\\"))) return null;
	const service = `${segments[0]}/${segments[1]}`;
	if (!(SERVICES as readonly string[]).includes(service)) return null;
	return segments.map((s) => encodeURIComponent(s)).join("/");
}

/**
 * Whether a gateway request calls the setup function (public.ae_setup_exec),
 * which runs SQL it is handed. The route lets it through only when the owner
 * allowed database updates as well (`localDevelopmentDatabase`).
 */
export function gatewayRunsSetupSql(segments: readonly string[]): boolean {
	if (segments.length < 4 || segments[0] !== "rest" || segments[1] !== "v1" || segments[2] !== "rpc") return false;
	let name = segments[3] ?? "";
	try {
		name = decodeURIComponent(name);
	} catch {}
	return name.trim().toLowerCase().replace(/^"|"$/g, "") === "ae_setup_exec";
}

/** Headers of the caller that are not passed on: the caller's own key, its cookies, and what describes the hop. */
const NOT_FORWARDED = new Set([
	"host",
	"connection",
	"keep-alive",
	"content-length",
	"transfer-encoding",
	"accept-encoding",
	"authorization",
	"apikey",
	"cookie",
	"origin",
	"referer",
	"forwarded",
	"via",
]);
const NOT_FORWARDED_PREFIX = ["x-forwarded-", "cf-", "x-vercel-", "x-real-", "sec-"];

/** Pure: the headers sent to Supabase, with the site's key in place of the caller's. */
export function upstreamHeaders(incoming: Headers, serviceKey: string): Headers {
	const out = new Headers();
	incoming.forEach((value, name) => {
		const n = name.toLowerCase();
		if (NOT_FORWARDED.has(n) || NOT_FORWARDED_PREFIX.some((p) => n.startsWith(p))) return;
		out.set(name, value);
	});
	out.set("apikey", serviceKey);
	out.set("authorization", `Bearer ${serviceKey}`);
	return out;
}

const NOT_RETURNED = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie"]);

/** Pure: the headers of Supabase's answer that go back to the caller. */
export function downstreamHeaders(upstream: Headers): Headers {
	const out = new Headers();
	upstream.forEach((value, name) => {
		const n = name.toLowerCase();
		if (NOT_RETURNED.has(n) || n.startsWith("access-control-")) return;
		out.set(name, value);
	});
	out.set("cache-control", "no-store");
	return out;
}

/** The bearer key of a request, from Authorization or, failing that, apikey. */
export function callerKey(headers: Headers): string | null {
	const auth = headers.get("authorization");
	const m = auth ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null;
	return m?.[1] ?? headers.get("apikey")?.trim() ?? null;
}

export async function forwardToSupabase(opts: {
	request: Request;
	supabaseUrl: string;
	serviceKey: string;
	upstreamPath: string;
	fetchImpl?: typeof fetch;
}): Promise<Response> {
	const target = `${opts.supabaseUrl.replace(/\/+$/, "")}/${opts.upstreamPath}${new URL(opts.request.url).search}`;
	const method = opts.request.method.toUpperCase();
	const hasBody = method !== "GET" && method !== "HEAD";
	const init: RequestInit & { duplex?: "half" } = {
		method,
		headers: upstreamHeaders(opts.request.headers, opts.serviceKey),
		redirect: "manual",
		signal: opts.request.signal,
	};
	if (hasBody && opts.request.body) {
		init.body = opts.request.body;
		init.duplex = "half";
	}
	const res = await (opts.fetchImpl ?? fetch)(target, init);
	return new Response(method === "HEAD" || res.status === 204 || res.status === 304 ? null : res.body, {
		status: res.status,
		headers: downstreamHeaders(res.headers),
	});
}
