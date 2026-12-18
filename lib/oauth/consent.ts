/**
 * The consent step between GET /api/oauth/authorize and the code.
 *
 * The consent page posts a form back to /api/oauth/authorize carrying the
 * original request parameters and a signed consent ticket. The ticket binds
 * the signed-in user and a hash of exactly those parameters, so a form posted
 * from another site (the session cookie is SameSite=None) or with edited
 * parameters is refused. Signing reuses signState (GHL_SHARED_SECRET), the
 * same key as the session cookie.
 */

import { sha256Hex } from "./crypto";

/** The authorize parameters that travel through the consent form, in a fixed order. */
export const AUTHORIZE_PARAM_NAMES = [
	"response_type",
	"client_id",
	"redirect_uri",
	"scope",
	"state",
	"code_challenge",
	"code_challenge_method",
	"resource",
] as const;

export const CONSENT_TICKET_TTL_MS = 10 * 60 * 1000;

type Ticket = { k: "oauth_consent"; u: string; p: string; exp: number };

/** Only the known authorize parameters, so the hash and the form agree. */
export function pickAuthorizeParams(source: URLSearchParams): URLSearchParams {
	const out = new URLSearchParams();
	for (const name of AUTHORIZE_PARAM_NAMES) {
		const v = source.get(name);
		if (v !== null) out.set(name, v);
	}
	return out;
}

function paramsHash(params: URLSearchParams): string {
	return sha256Hex(pickAuthorizeParams(params).toString());
}

export function makeConsentTicket(
	sign: (data: unknown) => string,
	userId: string,
	params: URLSearchParams,
	now = Date.now(),
): string {
	return sign({ k: "oauth_consent", u: userId, p: paramsHash(params), exp: now + CONSENT_TICKET_TTL_MS } satisfies Ticket);
}

export function checkConsentTicket(
	verify: (signed: string) => unknown,
	ticket: string | null,
	userId: string,
	params: URLSearchParams,
	now = Date.now(),
): boolean {
	if (!ticket) return false;
	const data = verify(ticket) as Partial<Ticket> | null;
	if (!data || data.k !== "oauth_consent") return false;
	if (data.u !== userId) return false;
	if (typeof data.exp !== "number" || now > data.exp) return false;
	return data.p === paramsHash(params);
}

/** The authorization response: code or error back to the client's redirect URI, with state and iss (RFC 9207). */
export function authorizationRedirect(
	redirectUri: string,
	issuer: string,
	state: string | null,
	result: { code: string } | { error: string; description?: string },
): string {
	const url = new URL(redirectUri);
	if ("code" in result) {
		url.searchParams.set("code", result.code);
	} else {
		url.searchParams.set("error", result.error);
		if (result.description) url.searchParams.set("error_description", result.description);
	}
	if (state !== null) url.searchParams.set("state", state);
	url.searchParams.set("iss", issuer);
	return url.toString();
}
