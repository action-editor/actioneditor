/**
 * Address rules that hold on every host: old addresses that moved, public
 * addresses answered by a server route with another path, and the response
 * headers some pages need. src/server.ts applies them around proxy.ts.
 * (The cache and cross-origin headers of the files under public/ are in
 * vite.config.mts, with the server's other static-file settings.)
 */

type Redirect = { from: RegExp; to: (m: RegExpExecArray) => string };

/** Permanent (308). */
const REDIRECTS: Redirect[] = [
	{ from: /^\/experiences\/[^/]+\/shotstack\/?$/, to: () => "/app" },
	{ from: /^\/experiences\/[^/]+\/shotstack\/(.+)$/, to: (m) => `/app/media/${m[1]}` },
	{ from: /^\/ext\/shotstack(\/.*)?$/, to: (m) => `/ext/media${m[1] ?? ""}` },
];

export function redirectFor(pathname: string): string | null {
	for (const rule of REDIRECTS) {
		const m = rule.from.exec(pathname);
		if (m) return rule.to(m);
	}
	return null;
}

const REWRITES: Redirect[] = [
	// x402scan / AgentCash origin discovery expects these at the site root.
	// The live docs are under /api/agent; scanners only probe the root.
	{ from: /^\/openapi\.json$/, to: () => "/api/agent/openapi.json" },
	{ from: /^\/\.well-known\/x402$/, to: () => "/api/agent/.well-known/x402" },
	{ from: /^\/llms\.txt$/, to: () => "/api/agent/llms.txt" },
	// Keeps every public address neutral: HighLevel rejects apps that expose
	// `ghl` in any URL they can see. All Custom Auth endpoints (authorize,
	// token, refresh, test, userinfo) are behind the first of these.
	{ from: /^\/api\/ext-auth\/(.+)$/, to: (m) => `/api/ghl/external-auth/${m[1]}` },
	{ from: /^\/api\/ext-sso$/, to: () => "/api/ghl/sso" },
	{ from: /^\/api\/ext-hooks$/, to: () => "/api/ghl/webhooks" },
	{ from: /^\/api\/ext-callback$/, to: () => "/api/ghl/auth/callback" },
	{ from: /^\/api\/ext-connect\/(.+)$/, to: (m) => `/api/ghl/auth/${m[1]}` },
];

/** The server route that answers a public address, or null when it is its own. */
export function rewriteFor(pathname: string): string | null {
	for (const rule of REWRITES) {
		const m = rule.from.exec(pathname);
		if (m) return rule.to(m);
	}
	return null;
}

/**
 * Headers every response gets, built files and API answers included. Who may
 * frame a page, the page's own content policy and `Reporting-Endpoints` are
 * set by proxy.ts (lib/site/security-headers.ts).
 */
export const RESPONSE_HEADERS: Record<string, string> = { "X-Content-Type-Options": "nosniff" };

const CAPTURE = "camera=(*), microphone=(*), display-capture=(*)";

/** Headers a page's address asks for. Empty for most. */
export function pageHeadersFor(pathname: string): Record<string, string> {
	const headers: Record<string, string> = {};

	// Camera, microphone and screen capture on editor pages, so recording works
	// when the page is opened directly (not in a frame). In a HighLevel frame
	// the parent must also allow them on its <iframe>; where it does not, the
	// record panel opens a pop-out window. /recorder is that pop-out.
	if (/^\/(ext\/media\/editor|app\/media\/editor|workspace\/media\/editor)(\/|$)/.test(pathname) || pathname === "/recorder") {
		headers["Permissions-Policy"] = CAPTURE;
	}

	// `Reporting-Endpoints` (Chrome's crash reports and the content policy's
	// reports) is set by proxy.ts with the content policy
	// (lib/site/security-headers.ts): one header, which this would replace.

	// The isolated AI window: a top-level page of our own origin, never in a
	// frame, so the isolation that broke Worker loading in the HighLevel embed
	// is safe here. It gives wllama threads (SharedArrayBuffer) and exact
	// memory figures. See lib/browser-ai/ai-window-host.ts.
	if (pathname === "/ai-window") {
		headers["Cross-Origin-Opener-Policy"] = "same-origin";
		headers["Cross-Origin-Embedder-Policy"] = "require-corp";
	}
	return headers;
}
