/**
 * The browser security headers every response gets, by public address:
 * proxy.ts sets them on whatever it answers (src/server.ts runs it and
 * carries its headers onto the real response), and lib/supabase/middleware.ts on the response its
 * session refresh writes cookies to. `X-Content-Type-Options` is set apart,
 * for every file as well (src/site-rules.ts).
 *
 * Who may show a page in a frame (`frame-ancestors`):
 *
 * - `/ext/*`: HighLevel, including its customers' white-label domains, which
 *   can be any domain: hence the trailing `*`. `/upgrade` too: the HighLevel
 *   pages send people there inside the same frame (ext/ghl-gate.tsx, the
 *   settings page, components/checkout-host.tsx).
 * - `/host/editor`, `/host/check`: a host's public page (a WordPress site) may frame the
 *   editor. The site is named only in the address fragment, which never
 *   reaches the server, so these stay open to any page.
 * - `/help/chat`: HighLevel's chat widget on a page of its own, with nothing
 *   signed in on it. Other installs' /admin shows Action Editor's in a frame, so
 *   that HighLevel's script never runs on the page the setup token is typed in.
 * - `/oauth/*` (the consent screen, the Hugging Face callback) and `/host/link`:
 *   no frame at all.
 * - Everything else: this site only. The session cookie is SameSite=None, so
 *   a page another site could frame could be clicked through by it.
 *
 * Pages also get `object-src 'none'; base-uri 'self'` and, except under
 * `/oauth/`, `form-action 'self'`: the consent form's answer is a redirect to
 * the client's own address, which Chrome checks against `form-action`.
 * Those four are always enforced.
 *
 * The content policy (scripts, connections, frames, workers): see
 * {@link contentPolicyDirectives}. What it really restricts is `script-src`:
 * a fresh nonce per request plus `'strict-dynamic'`, so a script runs only
 * when the server printed it or a script it trusted added it; no host list.
 * The rest is loose on purpose and should not be read as tight: a person's
 * storage can be any https host (S3, R2, Dropbox, Drive, Hugging Face
 * buckets, their own), so `connect-src`, `img-src`, `media-src`, `font-src`
 * and `frame-src` take `https:`; the desktop app's bridge and a local
 * ComfyUI are on loopback `http:`/`ws:`. They still refuse plain-http hosts,
 * `javascript:` frames and workers from other sites.
 *
 * Roll-out switch, `CSP_ENFORCE`:
 * - unset (the default): the content policy is sent as
 *   `Content-Security-Policy-Report-Only`. The browser runs everything and
 *   posts what it would have blocked to /api/csp-report (app/api/csp-report),
 *   which logs one `[csp]` line per report.
 * - `CSP_ENFORCE=1`: the same directives join the enforced
 *   `Content-Security-Policy` and the report-only header goes.
 * A wrong `script-src` blanks the editor, which is why it starts as a report.
 *
 * Which pages get which content policy ({@link contentPolicyKindFor}):
 * - `app`: every page, the editors included. Allows `'unsafe-eval'`:
 *   ajv compiles the tool schemas a plugin's call is checked against in the
 *   tab (packages/actioneditor-editor/services/plugins/handlers.ts →
 *   lib/mcp/validate-args.ts), and ONNX Runtime's WebGPU build (embind's
 *   method caller in ort-wasm-simd-threaded.{asyncify,jsep}.mjs) builds
 *   functions from strings, in the page or in a `blob:` worker that inherits
 *   this policy.
 * - `strict`: the OAuth consent pages and the WordPress link page. No eval,
 *   no frames, no blob: workers.
 * - `static`: pages prerendered at build time (`/licenses`; `/mcp/docs`
 *   to be safe), which cannot carry a per-request nonce: `'self'
 *   'unsafe-inline'` scripts.
 * - `none`: API routes, files (an address whose last part has a dot: workers
 *   and wasm under public/ keep no policy of their own, as before) and the
 *   desktop app's bundled copy (a loopback server with no /api to report to).
 *
 * The nonce: proxy.ts makes one per page request, sets it on the request as
 * `x-nonce` ({@link NONCE_HEADER}) and puts it in the policy. TanStack Start reads
 * `x-nonce` in src/router.tsx (`ssr.nonce`) and prints it in a
 * `<meta property="csp-nonce">` its client reads back.
 *
 * API answers get nothing from here: a route that answers HTML sets its own
 * (app/api/oauth/authorize, lib/posting/oauth-popup-page.ts), and in both
 * builds what the proxy sets would replace it.
 *
 * Pure: no imports.
 */

export type FramePolicy = "self" | "highlevel" | "open" | "none";

const HIGHLEVEL_ANCESTORS = "https://*.gohighlevel.com https://*.leadconnectorhq.com https://*.msgsndr.com *";

const FRAME_ANCESTORS: Record<FramePolicy, string | null> = {
	self: "'self'",
	highlevel: HIGHLEVEL_ANCESTORS,
	open: null,
	none: "'none'",
};

const X_FRAME_OPTIONS: Record<FramePolicy, string | null> = {
	self: "SAMEORIGIN",
	highlevel: null,
	open: null,
	none: "DENY",
};

function under(pathname: string, prefix: string): boolean {
	return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** API routes (and the TanStack server's own `/api` handlers). */
export function isApiPath(pathname: string): boolean {
	return under(pathname, "/api");
}

/** Who may frame the page at this public address. */
export function framePolicyFor(pathname: string): FramePolicy {
	if (under(pathname, "/oauth") || under(pathname, "/host/link")) return "none";
	if (under(pathname, "/ext") || under(pathname, "/upgrade")) return "highlevel";
	if (under(pathname, "/host/editor") || under(pathname, "/host/check") || pathname === "/help/chat") return "open";
	return "self";
}

/** Where browsers post what the content policy blocked (or would have): app/api/csp-report. */
export const CSP_REPORT_PATH = "/api/csp-report";
/** The `report-to` group name, defined by the `Reporting-Endpoints` header. */
export const CSP_REPORT_GROUP = "csp";
/** Chrome's crash reports (app/api/browser-ai/crash-report), on the pages that run in-browser AI. */
const CRASH_REPORT_ENDPOINT = 'browser-ai="/api/browser-ai/crash-report"';

/** The request header proxy.ts passes a page's nonce on in (read by the root layouts and src/router.tsx). */
export const NONCE_HEADER = "x-nonce";

export type CspMode = "report-only" | "enforce";

/** `CSP_ENFORCE=1` (or `true`) enforces the content policy; anything else only reports it. */
export function cspModeFromEnv(env: Record<string, string | undefined>): CspMode {
	const value = (env.CSP_ENFORCE ?? "").trim().toLowerCase();
	return value === "1" || value === "true" ? "enforce" : "report-only";
}

/** A fresh nonce: 16 random bytes, base64. Web Crypto, so Node and Workers alike. */
export function newCspNonce(): string {
	const bytes = new Uint8Array(16);
	globalThis.crypto.getRandomValues(bytes);
	let text = "";
	for (const b of bytes) text += String.fromCharCode(b);
	return btoa(text);
}

export type ContentPolicyKind = "app" | "strict" | "static" | "none";

export type PageSecurityOptions = {
	/** This request's nonce. Without one, `app` and `strict` pages fall back to `'self' 'unsafe-inline'` scripts. */
	nonce?: string | null;
	mode?: CspMode;
	/** The dev server: React's dev build evaluates strings, and the dev servers talk over loopback websockets. */
	dev?: boolean;
	/** The desktop app's bundled copy (`PUBLIC_DESKTOP=1`): no content policy. */
	desktop?: boolean;
	/** Tokens of Chrome's origin trials (lib/site/origin-trial.ts), for the app's pages. */
	originTrials?: readonly string[];
};

/** An address whose last part has a dot (`/x/worker.js`, `/oauth/hf-callback.html`): a file, not a page. */
function isFilePath(pathname: string): boolean {
	const last = pathname.slice(pathname.lastIndexOf("/") + 1);
	return last.includes(".");
}

/** Pages that are the same for everyone and carry no nonce. */
const STATIC_PAGES = ["/licenses", "/mcp/docs"];

/** Which content policy the page at this address gets (see the comment at the top). */
export function contentPolicyKindFor(pathname: string, options: Pick<PageSecurityOptions, "desktop"> = {}): ContentPolicyKind {
	if (isApiPath(pathname) || options.desktop || isFilePath(pathname)) return "none";
	if (under(pathname, "/oauth") || under(pathname, "/host/link")) return "strict";
	if (STATIC_PAGES.some((p) => under(pathname, p))) return "static";
	return "app";
}

/** Whether a page at this address is given a nonce (proxy.ts makes one only then). */
export function wantsNonce(pathname: string, options: Pick<PageSecurityOptions, "desktop"> = {}): boolean {
	const kind = contentPolicyKindFor(pathname, options);
	return kind === "app" || kind === "strict";
}

const LOOPBACK = "http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*";

/**
 * The content policy's directives for a kind of page, the report directives
 * included. Empty for `none`. Each directive, and why:
 *
 * - `script-src`: the nonce and `'strict-dynamic'` (scripts the page's own
 *   scripts add are trusted: the bundles' chunks, PayPal's and Stripe's SDKs
 *   (the client.tsx of integrations/paypal and integrations/stripe), the
 *   /cfs-web scripts lib/editor/service-bridge.ts loads).
 *   `'self'` only matters to a browser without `'strict-dynamic'`.
 *   `'wasm-unsafe-eval'`: FFmpeg, ONNX Runtime, transformers.js, sherpa-onnx,
 *   wllama, MediaPipe. `'unsafe-eval'` on `app` pages only (see the top).
 * - `worker-src 'self' blob:`: module workers (bundled, often from `blob:`),
 *   /cfs-web and /lib workers, the service worker, the shared AI worker.
 * - `frame-src`: YouTube/Vimeo/TikTok/Instagram/Facebook embeds,
 *   OpenStreetMap, PayPal and Stripe checkout, PDFs from a person's storage
 *   (any https host), plugin frames (`blob:` pages in a holder `srcdoc`, with
 *   their own policy), the editor's session realms (same origin).
 * - `connect-src`: this site, Supabase (https and wss, any custom domain),
 *   the asset origin, Hugging Face and its CDNs, jsDelivr, PayPal, Stripe,
 *   and every storage host a person connects: any https/wss host. Plus
 *   loopback (the desktop app's bridge, a local ComfyUI).
 * - `img-src`/`media-src`/`font-src`: any https host for the same reason,
 *   with `blob:` and `data:`.
 * - `style-src 'unsafe-inline'`: style attributes are everywhere (React
 *   `style={}`), and Tailwind; Google Fonts and fonts a person picks.
 */
export function contentPolicyDirectives(kind: ContentPolicyKind, options: PageSecurityOptions = {}): string[] {
	if (kind === "none") return [];
	const nonce = kind === "static" ? null : (options.nonce ?? null);
	const evalOk = kind === "app" || options.dev === true;
	const script = [
		"'self'",
		...(nonce ? [`'nonce-${nonce}'`, "'strict-dynamic'"] : ["'unsafe-inline'"]),
		"'wasm-unsafe-eval'",
		...(evalOk ? ["'unsafe-eval'"] : []),
		"'report-sample'",
	];
	const strict = kind === "strict";
	return [
		"default-src 'self'",
		`script-src ${script.join(" ")}`,
		"style-src 'self' 'unsafe-inline' https:",
		"img-src 'self' https: blob: data:",
		"media-src 'self' https: blob: data:",
		"font-src 'self' https: data: blob:",
		strict ? "connect-src 'self' https: wss:" : `connect-src 'self' https: wss: blob: data: ${LOOPBACK}`,
		strict ? "worker-src 'self'" : "worker-src 'self' blob:",
		strict ? "frame-src 'none'" : "frame-src 'self' https: blob: data:",
		"manifest-src 'self'",
		`report-uri ${CSP_REPORT_PATH}`,
		`report-to ${CSP_REPORT_GROUP}`,
	];
}

function wantsCrashReports(pathname: string): boolean {
	return /^\/(app|workspace|ext)(\/|$)/.test(pathname) || pathname === "/ai-window";
}

/**
 * The headers for a response at this public address. A `null` value means
 * the header is removed (a framed page must not carry `X-Frame-Options`).
 * Empty for API routes.
 *
 * Without `options` (lib/supabase/middleware.ts): the frame rules and the
 * other baseline headers only. proxy.ts passes them, and then the content
 * policy ({@link contentPolicyDirectives}) and `Reporting-Endpoints` are
 * added: report-only unless `options.mode` is `"enforce"`. So is what Chrome
 * tries out on this site (`Origin-Trial`), on the app's pages.
 */
export function securityHeadersFor(pathname: string, options?: PageSecurityOptions): Record<string, string | null> {
	if (isApiPath(pathname)) return {};
	const policy = framePolicyFor(pathname);
	const ancestors = FRAME_ANCESTORS[policy];
	const base = [
		...(ancestors ? [`frame-ancestors ${ancestors}`] : []),
		"object-src 'none'",
		"base-uri 'self'",
		...(under(pathname, "/oauth") ? [] : ["form-action 'self'"]),
	];
	const headers: Record<string, string | null> = {
		"Content-Security-Policy": base.join("; "),
		"X-Frame-Options": X_FRAME_OPTIONS[policy],
		"Referrer-Policy": "strict-origin-when-cross-origin",
	};
	if (!options) return headers;

	// Chrome's crash reports, on the pages that run in-browser AI (they were
	// in src/site-rules.ts; one header now, so the content
	// policy's endpoint is added to it, not put in its place).
	const endpoints = wantsCrashReports(pathname) ? [CRASH_REPORT_ENDPOINT] : [];
	const kind = contentPolicyKindFor(pathname, options);
	const content = contentPolicyDirectives(kind, options);
	if (kind === "app" && options.originTrials?.length) headers["Origin-Trial"] = options.originTrials.join(", ");
	if (content.length === 0) {
		headers["Content-Security-Policy-Report-Only"] = null;
	} else {
		endpoints.unshift(`${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`);
		if (options.mode === "enforce") {
			headers["Content-Security-Policy"] = [...base, ...content].join("; ");
			headers["Content-Security-Policy-Report-Only"] = null;
		} else {
			headers["Content-Security-Policy-Report-Only"] = content.join("; ");
		}
	}
	if (endpoints.length > 0) headers["Reporting-Endpoints"] = endpoints.join(", ");
	return headers;
}

/** Puts {@link securityHeadersFor} on a response's headers (replacing what is there). */
export function applySecurityHeaders(headers: Headers, pathname: string, options?: PageSecurityOptions): void {
	for (const [key, value] of Object.entries(securityHeadersFor(pathname, options))) {
		if (value === null) headers.delete(key);
		else headers.set(key, value);
	}
}

/**
 * The nonce on the request a page is rendered from: `x-nonce` for the root
 * layouts and src/router.tsx. A content policy or nonce the client sent
 * itself is dropped first, so only this request's reaches the renderer.
 */
export function setNonceRequestHeaders(requestHeaders: Headers, nonce: string | null): void {
	requestHeaders.delete("content-security-policy");
	requestHeaders.delete("content-security-policy-report-only");
	requestHeaders.delete(NONCE_HEADER);
	if (nonce) requestHeaders.set(NONCE_HEADER, nonce);
}

/** Every response, files included. */
export const NOSNIFF = { key: "X-Content-Type-Options", value: "nosniff" } as const;
