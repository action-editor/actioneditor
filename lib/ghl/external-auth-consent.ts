/**
 * The consent step of HighLevel's External Authentication (lib/ghl/external-auth.ts).
 *
 * HighLevel sends the person to GET /api/ext-auth/authorize with its `redirect_uri` and
 * `state`. That step no longer makes a code: it signs those two values into a short-lived
 * request token and sends the browser to the consent page (CONSENT_PAGE_PATH). The page shows
 * who is signed in and asks; Allow and Cancel post to CONSENT_POST_PATH, which checks the
 * session, the origin, the request token and a ticket the page signed for this account, then
 * makes the code (Allow) or answers `access_denied` (Cancel). Before, anyone who started a
 * connection in their own HighLevel location and got a signed-in person to open the authorize
 * address linked that person's account to their location without a word on screen.
 *
 * Signing: `base64url(json).base64url(hmac)`, as `signState` (lib/ghl/sso.ts), but each kind of
 * value under its own key, HMAC-SHA256(GHL_SHARED_SECRET, "ae:ghl-ext-auth-<kind>:v1"), so
 * nothing here is ever a session cookie MAC (or the other kind's). The pattern of
 * lib/auth/capability-key.ts, kept here because these values belong to this flow only.
 *
 * Single use: the auth code for a request is derived from the request's nonce under its own
 * key (`consentAuthCode`), and codes are the primary key of `ghl_external_auth_codes`, so a
 * second Allow with the same request cannot store a second code.
 *
 * Server only; node:crypto runs on Node and on Cloudflare Workers (nodejs_compat). No database.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The consent page. Under /oauth/, so lib/site/security-headers.ts lets no one frame it and sets no `form-action`. */
export const CONSENT_PAGE_PATH = "/oauth/highlevel";
/** Where the page's form posts: the neutral public alias of app/api/ghl/external-auth/consent. */
export const CONSENT_POST_PATH = "/api/ext-auth/consent";
/** How long the person has from HighLevel's request to their answer, a sign-in on the way included. */
export const EXT_AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;

type Kind = "request" | "ticket" | "code";

const REQUEST_KIND = "ghl_ext_auth_request";
const TICKET_KIND = "ghl_ext_auth_consent";

type SignedRequest = { k: typeof REQUEST_KIND; ru: string; st: string; n: string; exp: number };
type SignedTicket = { k: typeof TICKET_KIND; u: string; n: string; exp: number };

/** HighLevel's request as it arrived, plus the nonce that makes this visit's code. */
export type ExtAuthRequest = { redirectUri: string; state: string; nonce: string; exp: number };

function secret(): string | null {
	const s = process.env.GHL_SHARED_SECRET;
	return typeof s === "string" && s.trim() ? s : null;
}

function mac(kind: Kind, body: string): string | null {
	const s = secret();
	if (!s) return null;
	const key = createHmac("sha256", s).update(`ae:ghl-ext-auth-${kind}:v1`).digest();
	return createHmac("sha256", key).update(body).digest("base64url");
}

function sign(kind: Kind, data: unknown): string {
	const body = Buffer.from(JSON.stringify(data)).toString("base64url");
	const sig = mac(kind, body);
	if (!sig) throw new Error("GHL_SHARED_SECRET is required");
	return `${body}.${sig}`;
}

function verify(kind: Kind, signed: string | null | undefined): Record<string, unknown> | null {
	if (typeof signed !== "string" || !signed) return null;
	const parts = signed.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	const expected = mac(kind, parts[0]);
	if (!expected) return null;
	const a = Buffer.from(parts[1], "base64url");
	const b = Buffer.from(expected, "base64url");
	if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
	try {
		const data = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
		return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function goodExp(exp: unknown, now: number): exp is number {
	// Never further out than a request lives (a little slack for clocks).
	return typeof exp === "number" && Number.isFinite(exp) && exp > now && exp <= now + EXT_AUTH_REQUEST_TTL_MS + 60_000;
}

/** Sign HighLevel's `redirect_uri` and `state` for the consent page. Throws without GHL_SHARED_SECRET. */
export function signExtAuthRequest(input: { redirectUri: string; state: string }, now = Date.now()): string {
	return sign("request", {
		k: REQUEST_KIND,
		ru: input.redirectUri,
		st: input.state,
		n: randomBytes(16).toString("base64url"),
		exp: now + EXT_AUTH_REQUEST_TTL_MS,
	} satisfies SignedRequest);
}

/** The request a token carries; null when forged, changed, of another kind or expired. */
export function readExtAuthRequest(token: string | null | undefined, now = Date.now()): ExtAuthRequest | null {
	const d = verify("request", token);
	if (!d || d.k !== REQUEST_KIND) return null;
	if (typeof d.ru !== "string" || !d.ru || typeof d.st !== "string" || !d.st) return null;
	if (typeof d.n !== "string" || d.n.length < 16) return null;
	if (!goodExp(d.exp, now)) return null;
	return { redirectUri: d.ru, state: d.st, nonce: d.n, exp: d.exp };
}

/** The page's note that it asked this account about this request. Lasts as long as the request. */
export function signConsentTicket(userId: string, request: ExtAuthRequest): string {
	return sign("ticket", { k: TICKET_KIND, u: userId, n: request.nonce, exp: request.exp } satisfies SignedTicket);
}

export function checkConsentTicket(
	ticket: string | null | undefined,
	userId: string,
	request: ExtAuthRequest,
	now = Date.now(),
): boolean {
	const d = verify("ticket", ticket);
	if (!d || d.k !== TICKET_KIND) return false;
	if (!userId || d.u !== userId || d.n !== request.nonce) return false;
	return goodExp(d.exp, now);
}

/**
 * The auth code for a request: secret (it needs the server key) and the same every time for one
 * request, so the code table's primary key refuses a second one. Null without GHL_SHARED_SECRET.
 */
export function consentAuthCode(request: Pick<ExtAuthRequest, "nonce">): string | null {
	return mac("code", `code:${request.nonce}`);
}

/** HighLevel's callback with the answer: `code` or `error`, and HighLevel's own `state`. */
export function extAuthCallbackUrl(
	request: Pick<ExtAuthRequest, "redirectUri" | "state">,
	result: { code: string } | { error: "access_denied" | "server_error" },
): string {
	const url = new URL(request.redirectUri);
	if ("code" in result) url.searchParams.set("code", result.code);
	else url.searchParams.set("error", result.error);
	url.searchParams.set("state", request.state);
	return url.toString();
}
