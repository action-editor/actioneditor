/**
 * Ties an OAuth sign-in that connects an outside account (Google Drive, Dropbox, Hugging Face, HighLevel)
 * to the browser that started it.
 *
 * A signed `state` only proves that this server made it for an account. Without more, anyone
 * can start a sign-in under their own account, hand the provider's consent address to someone
 * else, and have that person's tokens saved under the starter's account when they approve.
 * So the callback also asks that the browser coming back is the one that left:
 *
 *   1. it is signed in as the account the state names, and
 *   2. it holds the one-time cookie the start route set, whose hash is in the signed state.
 *
 * The cookie is HttpOnly and `SameSite=Lax`: the start and the callback are both top-level
 * page loads (a tab or a popup, never a frame: the providers refuse frames), and a Lax cookie
 * is sent on the provider's redirect back. It is first-party and unpartitioned like the
 * session cookie such a tab carries (lib/ghl/sso.ts `serializeSessionCookie`), so it is there
 * wherever the start route's own session check passed. Its name carries a few characters of
 * the hash, so two sign-ins started side by side do not overwrite each other.
 *
 * Pure but for the random bytes. Server only.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const COOKIE_PREFIX = "ae_oauth_";

/** The flows that use this: the name is part of the cookie's. */
export type OAuthBindingFlow = "google_drive" | "dropbox" | "huggingface" | "ghl";

export type OAuthBinding = {
	/** Goes in the signed state (as `n`). Not a secret: it is the hash of the cookie's value. */
	stateValue: string;
	/** The `Set-Cookie` for the start route's redirect. */
	cookie: string;
};

function hashOf(nonce: string): string {
	return createHash("sha256").update(nonce).digest("base64url");
}

/** The cookie's name for a state value: the flow and the first characters of the hash. */
export function oauthBindingCookieName(flow: OAuthBindingFlow, stateValue: string): string {
	return `${COOKIE_PREFIX}${flow}_${stateValue.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 10)}`;
}

function serialize(name: string, value: string, maxAgeSeconds: number): string {
	return `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}; HttpOnly; Secure; SameSite=Lax`;
}

/** For the start route: a new one-time value, its cookie, and what to sign into the state. */
export function startOAuthBinding(flow: OAuthBindingFlow, maxAgeSeconds: number, nonce = randomBytes(32).toString("base64url")): OAuthBinding {
	const stateValue = hashOf(nonce);
	return { stateValue, cookie: serialize(oauthBindingCookieName(flow, stateValue), nonce, maxAgeSeconds) };
}

/** `Set-Cookie` that drops a sign-in's cookie once the callback has read it; null when the state names none. */
export function clearOAuthBindingCookie(flow: OAuthBindingFlow, stateValue: string | null | undefined): string | null {
	if (typeof stateValue !== "string" || !stateValue) return null;
	return serialize(oauthBindingCookieName(flow, stateValue), "", 0);
}

export type OAuthBindingCheck =
	| { ok: true }
	/** `signed_out`: no session here. `other_account`: signed in as somebody else. `other_browser`: no cookie, or not this sign-in's. */
	| { ok: false; reason: "signed_out" | "other_account" | "other_browser" };

/**
 * For the callback, before the code is exchanged: is this the browser, and the account, that
 * started the sign-in? `cookieOf` reads a request cookie by name.
 */
export function checkOAuthBinding(input: {
	flow: OAuthBindingFlow;
	/** The account the signed state names. */
	stateUserId: string;
	/** `n` from the signed state. */
	stateValue: unknown;
	/** The account of the session cookie on this request, if any. */
	sessionUserId: string | null | undefined;
	cookieOf: (name: string) => string | null | undefined;
}): OAuthBindingCheck {
	if (!input.sessionUserId) return { ok: false, reason: "signed_out" };
	if (input.sessionUserId !== input.stateUserId) return { ok: false, reason: "other_account" };
	if (typeof input.stateValue !== "string" || !input.stateValue) return { ok: false, reason: "other_browser" };
	const nonce = input.cookieOf(oauthBindingCookieName(input.flow, input.stateValue));
	if (!nonce) return { ok: false, reason: "other_browser" };
	const got = Buffer.from(hashOf(nonce));
	const want = Buffer.from(input.stateValue);
	if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: "other_browser" };
	return { ok: true };
}

/** A redirect with cookies to set: `Response.redirect` makes headers that cannot be added to. */
export function redirectWithCookies(location: string, cookies: Array<string | null | undefined>, status: 302 | 303 = 302): Response {
	const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
	for (const c of cookies) if (c) headers.append("Set-Cookie", c);
	return new Response(null, { status, headers });
}
