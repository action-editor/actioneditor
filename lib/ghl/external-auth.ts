/**
 * External Authentication OAuth provider helpers.
 * Our app acts as an OAuth provider so GHL can verify users have an Action Editor account.
 * Uses HMAC-signed JWTs (no external dependency needed; Web Crypto API).
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { supabaseFetch } from "@/lib/supabase/fetch";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

const EXT_AUTH_CLIENT_ID = process.env.GHL_EXT_AUTH_CLIENT_ID!;
const EXT_AUTH_CLIENT_SECRET = process.env.GHL_EXT_AUTH_CLIENT_SECRET!;
const JWT_SECRET = process.env.GHL_SHARED_SECRET!;

function getSupabase() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey();
	if (!url || !key) throw new Error("Supabase not configured");
	return createClient(url, key, { global: { fetch: supabaseFetch } });
}

// ---------------------------------------------------------------------------
// Client credential validation
// ---------------------------------------------------------------------------

/** Constant-time compare: both sides hashed first so their lengths never matter. */
function sameSecret(given: string, expected: string): boolean {
	const a = createHash("sha256").update(given).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

export function validateClientCredentials(
	clientId: string,
	clientSecret: string,
): boolean {
	// Unset on this install: nothing matches (an empty pair must not pass).
	if (!EXT_AUTH_CLIENT_ID || !EXT_AUTH_CLIENT_SECRET) return false;
	if (typeof clientId !== "string" || typeof clientSecret !== "string") return false;
	// Both compared every time, so the answer takes as long whichever is wrong.
	const idOk = sameSecret(clientId, EXT_AUTH_CLIENT_ID);
	const secretOk = sameSecret(clientSecret, EXT_AUTH_CLIENT_SECRET);
	return idOk && secretOk;
}

// ---------------------------------------------------------------------------
// Where an auth code may be sent
// ---------------------------------------------------------------------------

/**
 * HighLevel's External Authentication returns the person to its own callback,
 * `https://services.leadconnectorhq.com/oauth/clients/<clientId>/authentication/oauth2/callback`
 * (the value the authorize route's comment shows). The code goes nowhere else:
 * a `redirect_uri` of anyone's choosing would hand them a code for the
 * visitor's account once they press Allow (the consent step,
 * lib/ghl/external-auth-consent.ts). Only that exact host by default: other HighLevel subdomains
 * serve pages its customers build. Entries are host names (exact) or `.suffix`
 * (any host under it). `GHL_EXT_AUTH_REDIRECT_HOSTS` (comma-separated, same form)
 * replaces the list, for a white-label install whose callback is on another host.
 */
export const DEFAULT_EXT_AUTH_REDIRECT_HOSTS: readonly string[] = ["services.leadconnectorhq.com"];

export function extAuthRedirectHosts(env: Record<string, string | undefined> = process.env): string[] {
	const configured = (env.GHL_EXT_AUTH_REDIRECT_HOSTS ?? "")
		.split(",")
		.map((h) => h.trim().toLowerCase())
		.filter(Boolean);
	return configured.length > 0 ? configured : [...DEFAULT_EXT_AUTH_REDIRECT_HOSTS];
}

/** Pure: whether an auth code may be sent to this `redirect_uri`. https only, no credentials in it. */
export function isAllowedExtAuthRedirect(
	redirectUri: string | null | undefined,
	hosts: readonly string[] = extAuthRedirectHosts(),
): boolean {
	if (!redirectUri) return false;
	let url: URL;
	try {
		url = new URL(redirectUri);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.username || url.password) return false;
	const host = url.hostname.toLowerCase();
	return hosts.some((entry) => {
		if (entry.startsWith(".")) return host.endsWith(entry) && host.length > entry.length;
		return host === entry;
	});
}

// ---------------------------------------------------------------------------
// Auth code management (DB-backed, short-lived)
// ---------------------------------------------------------------------------

/** A stored code row, as the token exchange reads it. */
export type ExtAuthCodeRow = { user_id: string; redirect_uri: string; expires_at: string };

/**
 * Where codes are kept (`ghl_external_auth_codes`, `code` is its primary key). An interface so
 * test/ghl-external-auth-consent.test.ts can run the routes without a database.
 */
export type ExtAuthCodeStore = {
	/** `duplicate`: a row with this code already exists (the request was answered before). */
	insert(row: ExtAuthCodeRow & { code: string }): Promise<"ok" | "duplicate">;
	/** Marks an unused code used and returns it, in one statement; null when unknown or used. */
	claim(code: string): Promise<ExtAuthCodeRow | null>;
};

const supabaseCodeStore: ExtAuthCodeStore = {
	async insert(row) {
		const { error } = await getSupabase().from("ghl_external_auth_codes").insert(row);
		if (!error) return "ok";
		if (error.code === "23505") return "duplicate";
		throw new Error(`Failed to store auth code: ${error.message}`);
	},
	async claim(code) {
		const { data, error } = await getSupabase()
			.from("ghl_external_auth_codes")
			.update({ used: true })
			.eq("code", code)
			.eq("used", false)
			.select("user_id, redirect_uri, expires_at")
			.maybeSingle();
		if (error || !data) return null;
		return data as ExtAuthCodeRow;
	},
};

let codeStore: ExtAuthCodeStore = supabaseCodeStore;

/** Tests only: replace the code store (null puts the database back). */
export function setExtAuthCodeStoreForTests(store: ExtAuthCodeStore | null): void {
	codeStore = store ?? supabaseCodeStore;
}

export const EXT_AUTH_CODE_TTL_MS = 5 * 60 * 1000;

/**
 * Store the code the person agreed to on the consent page (lib/ghl/external-auth-consent.ts
 * `consentAuthCode`), bound to the `redirect_uri` it is sent to. "used" when this request's
 * code was stored before: the consent form was posted twice.
 */
export async function storeConsentedAuthCode(
	userId: string,
	redirectUri: string,
	code: string,
	now = Date.now(),
): Promise<"ok" | "used"> {
	const result = await codeStore.insert({
		code,
		user_id: userId,
		redirect_uri: redirectUri,
		expires_at: new Date(now + EXT_AUTH_CODE_TTL_MS).toISOString(),
	});
	return result === "ok" ? "ok" : "used";
}

/**
 * The account a code was made for, once. The code is spent on the first try whatever happens
 * next. When the token request names a `redirect_uri` it must be the one the code was sent to
 * (RFC 6749 §4.1.3). HighLevel's token request has been documented in this repo as sending it
 * (app/api/ghl/external-auth/token/route.ts), but that is not confirmed, so a request without
 * one is still answered: the code only ever went to an allowed HighLevel callback.
 */
export async function consumeAuthCode(
	code: string,
	redirectUri?: string | null,
	now = Date.now(),
): Promise<string | null> {
	if (typeof code !== "string" || !code) return null;
	const row = await codeStore.claim(code);
	if (!row) return null;
	if (!(new Date(row.expires_at).getTime() > now)) return null;
	if (typeof redirectUri === "string" && redirectUri !== "" && redirectUri !== row.redirect_uri) return null;
	return row.user_id;
}

// ---------------------------------------------------------------------------
// Refresh token management (DB-backed)
// ---------------------------------------------------------------------------

export async function createRefreshToken(userId: string): Promise<string> {
	const token = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, "");
	const expiresAt = new Date(
		Date.now() + 365 * 24 * 60 * 60 * 1000,
	).toISOString(); // 1 year

	const supabase = getSupabase();
	const { error } = await supabase
		.from("ghl_external_auth_refresh_tokens")
		.insert({ token, user_id: userId, expires_at: expiresAt });
	if (error)
		throw new Error(`Failed to store refresh token: ${error.message}`);

	return token;
}

export async function consumeRefreshToken(
	token: string,
): Promise<string | null> {
	const supabase = getSupabase();

	const { data, error } = await supabase
		.from("ghl_external_auth_refresh_tokens")
		.select("user_id, expires_at, used")
		.eq("token", token)
		.single();

	if (error || !data) return null;
	if (data.used) return null;
	if (new Date(data.expires_at) < new Date()) return null;

	await supabase
		.from("ghl_external_auth_refresh_tokens")
		.update({ used: true })
		.eq("token", token);

	return data.user_id;
}

// ---------------------------------------------------------------------------
// JWT helpers (HMAC-SHA256 via Web Crypto)
// ---------------------------------------------------------------------------

function base64UrlEncode(data: Uint8Array): string {
	let binary = "";
	for (const byte of data) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlEncodeString(str: string): string {
	return base64UrlEncode(new TextEncoder().encode(str));
}

async function hmacSign(payload: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(JWT_SECRET),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode(payload),
	);
	return base64UrlEncode(new Uint8Array(sig));
}

export async function createJwt(
	userId: string,
	expiresInSeconds: number,
): Promise<string> {
	const header = base64UrlEncodeString(
		JSON.stringify({ alg: "HS256", typ: "JWT" }),
	);
	const now = Math.floor(Date.now() / 1000);
	const payload = base64UrlEncodeString(
		JSON.stringify({ sub: userId, iat: now, exp: now + expiresInSeconds }),
	);
	const signature = await hmacSign(`${header}.${payload}`);
	return `${header}.${payload}.${signature}`;
}

export async function verifyJwt(
	token: string,
): Promise<{ sub: string } | null> {
	const parts = token.split(".");
	if (parts.length !== 3) return null;

	const [header, payload, signature] = parts;
	const expected = await hmacSign(`${header}.${payload}`);
	if (!sameSecret(signature, expected)) return null;

	try {
		const decoded = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
		if (decoded.exp && decoded.exp < Math.floor(Date.now() / 1000)) return null;
		return { sub: decoded.sub };
	} catch {
		return null;
	}
}

/**
 * Extract and verify a Bearer JWT from request headers.
 * Returns the userId (sub claim) or null.
 */
export async function getUserIdFromBearer(
	authHeader: string | null,
): Promise<string | null> {
	if (!authHeader?.startsWith("Bearer ")) return null;
	const token = authHeader.slice(7);
	const payload = await verifyJwt(token);
	return payload?.sub ?? null;
}
