/**
 * The `state` our HighLevel OAuth flow carries from /api/ghl/auth/start to
 * /api/ghl/auth/callback: the account that started it, HMAC-signed
 * (lib/ghl/sso.ts signState) and short-lived. The callback links the new
 * HighLevel connection to that account only when the signature and expiry hold,
 * and only in the browser that started: `n` names the one-time cookie the start
 * route set (lib/auth/oauth-browser-binding.ts), which the callback checks along
 * with the session.
 */

import { signState, verifyState } from "@/lib/ghl/sso";

/** Long enough to pick locations in HighLevel's chooser, short enough that a leaked link dies. */
export const GHL_OAUTH_STATE_TTL_MS = 60 * 60 * 1000;

/** What this state is, so no other signed thing passes as one and it passes as nothing else. */
export const GHL_OAUTH_STATE_KIND = "ghl_oauth";

/**
 * The account rides as `u`, never `userId`: the session cookie is signed with the same key,
 * and a `{ userId, exp }` state handed to HighLevel would read as a sign-in for its lifetime.
 */
type SignedGhlOAuthState = { k: typeof GHL_OAUTH_STATE_KIND; u: string; exp: number; n?: string };

/** `binding`: the state value of the start route's one-time cookie (`startOAuthBinding().stateValue`). */
export function signGhlOAuthState(userId: string, now = Date.now(), binding?: string): string {
	return signState({
		k: GHL_OAUTH_STATE_KIND,
		u: userId,
		exp: now + GHL_OAUTH_STATE_TTL_MS,
		...(binding ? { n: binding } : {}),
	} satisfies SignedGhlOAuthState);
}

export type GhlOAuthState =
	/** No state: an install started in HighLevel's marketplace, linked to an account later. */
	| { kind: "none" }
	/** `binding`: what names the start route's one-time cookie; null in a state signed without one (refused by the callback). */
	| { kind: "user"; userId: string; binding: string | null }
	/** Present but forged, tampered with, expired or in an old unsigned format. */
	| { kind: "invalid" };

export function readGhlOAuthState(param: string | null | undefined, now = Date.now()): GhlOAuthState {
	if (!param) return { kind: "none" };
	const data = verifyState<Partial<Record<keyof SignedGhlOAuthState, unknown>>>(param);
	if (!data || data.k !== GHL_OAUTH_STATE_KIND) return { kind: "invalid" };
	if (typeof data.u !== "string" || !data.u) return { kind: "invalid" };
	if (typeof data.exp !== "number" || data.exp <= now || data.exp > now + GHL_OAUTH_STATE_TTL_MS + 5 * 60 * 1000) {
		return { kind: "invalid" };
	}
	if (data.n !== undefined && (typeof data.n !== "string" || !data.n)) return { kind: "invalid" };
	return { kind: "user", userId: data.u, binding: data.n ?? null };
}
