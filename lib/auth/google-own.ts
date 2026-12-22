import type { SupabaseClient } from "@supabase/supabase-js";
import type { SignInContext } from "@/lib/auth/app";
import { isInstallOwner } from "@/lib/auth/admin";
import { siteSettings } from "@/lib/site/settings";
import { safeNextPath } from "@/lib/site/account-pages";

/**
 * Google sign-in run by this app, for a Supabase project whose Google
 * provider is off (lib/auth/google-enabled.ts, mode "own").
 *
 *   1. /api/auth/google sends the person to Google with a random `state` and
 *      a PKCE challenge; both, with the sign-in context, wait in a short
 *      HttpOnly cookie.
 *   2. /api/auth/google/callback checks `state`, trades the code for tokens
 *      at Google's token endpoint with the client secret, and reads the
 *      ID token's verified email. The token comes straight from Google over
 *      TLS in answer to our own authenticated request, so its claims are
 *      checked (issuer, audience, expiry, email_verified) without a
 *      signature check (OpenID Connect Core 3.1.3.7).
 *   3. With the service key it makes a one-time magic-link token for that
 *      email (creating the Supabase user first if need be, when the site
 *      takes new accounts) and verifies it, which gives the same session a
 *      magic link would. completeSignIn then finishes as for any sign-in.
 *
 * Runs on Node and on Workers: Web Crypto and fetch only.
 */

export const GOOGLE_STATE_COOKIE = "ae_google_oauth";
const STATE_MAX_AGE_S = 10 * 60;
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export type GoogleStateCookie = {
	state: string;
	verifier: string;
	ctx: SignInContext;
};

function base64url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): string {
	const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
	const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
	const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
	return new TextDecoder().decode(bytes);
}

function randomToken(bytes = 32): string {
	return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return base64url(new Uint8Array(digest));
}

export function googleRedirectUri(origin: string): string {
	return `${origin}/api/auth/google/callback`;
}

/** Where to send the person, and the cookie that has to come back with them. */
export async function startGoogleSignIn(opts: {
	origin: string;
	clientId: string;
	ctx: SignInContext;
	secure: boolean;
}): Promise<{ location: string; cookie: string }> {
	const state = randomToken();
	const verifier = randomToken(48);
	const params = new URLSearchParams({
		client_id: opts.clientId,
		redirect_uri: googleRedirectUri(opts.origin),
		response_type: "code",
		scope: "openid email profile",
		state,
		code_challenge: await pkceChallenge(verifier),
		code_challenge_method: "S256",
		prompt: "select_account",
	});
	const value: GoogleStateCookie = { state, verifier, ctx: opts.ctx };
	return {
		location: `${AUTHORIZE_URL}?${params}`,
		cookie: stateCookie(base64url(new TextEncoder().encode(JSON.stringify(value))), STATE_MAX_AGE_S, opts.secure),
	};
}

function stateCookie(value: string, maxAge: number, secure: boolean): string {
	return `${GOOGLE_STATE_COOKIE}=${value}; Path=/api/auth/google; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** `Set-Cookie` that drops the state cookie once it has been used. */
export function clearGoogleStateCookie(secure: boolean): string {
	return stateCookie("", 0, secure);
}

/** Pure: the state cookie read back, or null when it is missing or garbled. */
export function readGoogleStateCookie(raw: string | undefined | null): GoogleStateCookie | null {
	if (!raw) return null;
	try {
		const v = JSON.parse(fromBase64url(raw)) as Partial<GoogleStateCookie>;
		if (typeof v.state !== "string" || typeof v.verifier !== "string" || !v.ctx) return null;
		const ctx = v.ctx as SignInContext;
		return {
			state: v.state,
			verifier: v.verifier,
			ctx: {
				next: safeNextPath(typeof ctx.next === "string" ? ctx.next : null),
				updates: ctx.updates === true,
				site: typeof ctx.site === "string" && /^[a-z0-9-]{1,32}$/i.test(ctx.site) ? ctx.site : null,
			},
		};
	} catch {
		return null;
	}
}

export type GoogleIdentity = { email: string; name: string | null; picture: string | null };

/** Pure: the identity in a Google ID token, or the reason it is refused. */
export function identityFromIdToken(
	idToken: string,
	clientId: string,
	nowS = Math.floor(Date.now() / 1000),
): GoogleIdentity | { error: string } {
	const parts = idToken.split(".");
	if (parts.length !== 3) return { error: "not a JWT" };
	let claims: Record<string, unknown>;
	try {
		claims = JSON.parse(fromBase64url(parts[1])) as Record<string, unknown>;
	} catch {
		return { error: "unreadable claims" };
	}
	if (!GOOGLE_ISSUERS.has(String(claims.iss))) return { error: "wrong issuer" };
	const aud = claims.aud;
	if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)))) return { error: "wrong audience" };
	if (typeof claims.exp !== "number" || claims.exp < nowS - 60) return { error: "expired" };
	const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
	if (!email) return { error: "no email" };
	if (claims.email_verified !== true && claims.email_verified !== "true") return { error: "unverified email" };
	return {
		email,
		name: typeof claims.name === "string" && claims.name.trim() ? claims.name.trim() : null,
		picture: typeof claims.picture === "string" ? claims.picture : null,
	};
}

/** Trades Google's code for the person's verified identity. */
export async function googleIdentityFromCode(opts: {
	code: string;
	verifier: string;
	origin: string;
	clientId: string;
	clientSecret: string;
}): Promise<GoogleIdentity> {
	const res = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			code: opts.code,
			client_id: opts.clientId,
			client_secret: opts.clientSecret,
			redirect_uri: googleRedirectUri(opts.origin),
			grant_type: "authorization_code",
			code_verifier: opts.verifier,
		}),
		signal: AbortSignal.timeout(15_000),
	});
	const body = (await res.json().catch(() => ({}))) as { id_token?: unknown; error?: unknown };
	if (!res.ok || typeof body.id_token !== "string") {
		throw new Error(`Google token exchange failed: ${res.status} ${String(body.error ?? "")}`);
	}
	const identity = identityFromIdToken(body.id_token, opts.clientId);
	if ("error" in identity) throw new Error(`Google ID token refused: ${identity.error}`);
	return identity;
}

export class GoogleSignupsClosedError extends Error {
	constructor() {
		super("This site is not taking new accounts");
		this.name = "GoogleSignupsClosedError";
	}
}

function isUserNotFound(error: { message?: string; code?: string; status?: number } | null): boolean {
	if (!error) return false;
	return error.code === "user_not_found" || error.status === 404 || /not found/i.test(error.message ?? "");
}

/**
 * A one-time magic-link token hash for this person, made with the service
 * key (nothing is emailed). Creates the Supabase user, already confirmed,
 * when there is none and the site takes new accounts (or it is an owner).
 */
export async function magicLinkHashFor(
	service: SupabaseClient,
	who: GoogleIdentity,
): Promise<{ tokenHash: string; type: "magiclink" | "signup" }> {
	const metadata = { full_name: who.name ?? undefined, avatar_url: who.picture ?? undefined };
	const generate = () =>
		service.auth.admin.generateLink({ type: "magiclink", email: who.email, options: { data: metadata } });
	let { data, error } = await generate();
	if (error && isUserNotFound(error)) {
		if (siteSettings().signups !== "open" && !isInstallOwner({ email: who.email })) throw new GoogleSignupsClosedError();
		const created = await service.auth.admin.createUser({ email: who.email, email_confirm: true, user_metadata: metadata });
		if (created.error) throw new Error(`Google sign-in: could not create the account: ${created.error.message}`);
		({ data, error } = await generate());
	}
	const hash = data?.properties?.hashed_token;
	if (error || !hash) throw new Error(`Google sign-in: no sign-in token: ${error?.message ?? "empty reply"}`);
	// Supabase may make the account itself and answer with a sign-up token.
	return { tokenHash: hash, type: data?.properties?.verification_type === "signup" ? "signup" : "magiclink" };
}
