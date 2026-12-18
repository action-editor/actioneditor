/**
 * The admin sign-in behind /admin (src/routes/admin.tsx): the install's
 * SETUP_TOKEN, entered once, buys a signed cookie for {@link ADMIN_TTL_MS}.
 *
 *   - The cookie names a hash of the token it was made with: replacing the
 *     SETUP_TOKEN secret signs every admin out.
 *   - Once `ADMIN_EMAILS` is set, the token alone is not enough: the cookie is
 *     only made for, and only counts for, a signed-in account on that list
 *     (the account it was made for). A new install has no accounts yet, so
 *     before `ADMIN_EMAILS` the token alone opens the setup steps.
 *   - On an install with a setup token, the owner's own pages and APIs (site
 *     settings, payments and email setup) need this cookie as well as the
 *     owner's sign-in (`requireAdminSignIn`). An install with no SETUP_TOKEN
 *     (Action Editor on Vercel) keeps owner-only, as before.
 *
 * Signed with GHL_SHARED_SECRET (lib/ghl/sso.ts), like the sign-in cookie.
 */

import { createHash } from "node:crypto";
import { adminEmails, isInstallOwner } from "@/lib/auth/admin";
import { signState, verifyState } from "@/lib/ghl/sso";
import { checkSetupToken, MIN_SETUP_TOKEN_LENGTH, type SetupTokenRefusal } from "@/lib/setup/setup-token";

export const ADMIN_COOKIE = "ae_admin";
export const ADMIN_TTL_MS = 24 * 60 * 60 * 1000;

type AdminClaims = { s: "admin"; u: string | null; t: string; exp: number };

/** A short fingerprint of the setup token, so a changed token ends every admin session. */
function tokenTag(token: string): string {
	return createHash("sha256").update(`ae-admin:${token}`).digest("hex").slice(0, 24);
}

/** Whether this install has a usable setup token: then admin pages need the admin sign-in. */
export function setupTokenConfigured(env: Record<string, string | undefined> = process.env): boolean {
	return (env.SETUP_TOKEN?.length ?? 0) >= MIN_SETUP_TOKEN_LENGTH;
}

/** Whether `ADMIN_EMAILS` names anyone: then only those accounts may be admins. */
export function adminEmailsConfigured(env: Record<string, string | undefined> = process.env): boolean {
	return adminEmails(env.ADMIN_EMAILS).size > 0;
}

/** The cookie's value for an admin who just gave the right token (as `userId`, or nobody before ADMIN_EMAILS). */
export function mintAdminCookie(userId: string | null, env: Record<string, string | undefined> = process.env, now = Date.now()): string {
	const claims: AdminClaims = { s: "admin", u: userId, t: tokenTag(env.SETUP_TOKEN ?? ""), exp: now + ADMIN_TTL_MS };
	return signState(claims);
}

/** The Set-Cookie header that stores it, or clears it with an empty value. */
export function adminCookieHeader(value: string, secure = true): string {
	const age = value ? Math.floor(ADMIN_TTL_MS / 1000) : 0;
	return `${ADMIN_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? "; Secure" : ""}`;
}

/** The cookie's value from a Cookie header. */
export function adminCookieFrom(cookieHeader: string | null | undefined): string | null {
	for (const part of (cookieHeader ?? "").split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === ADMIN_COOKIE) return v.join("=") || null;
	}
	return null;
}

/**
 * Whether an admin cookie counts now: signed, not expired, made with the current setup token, and,
 * once ADMIN_EMAILS is set, made for `userId` (the account signed in now, which the caller has
 * checked is on the list).
 */
export function adminCookieValid(
	value: string | null | undefined,
	userId: string | null,
	env: Record<string, string | undefined> = process.env,
	now = Date.now(),
): boolean {
	if (!value || !setupTokenConfigured(env)) return false;
	const c = verifyState<AdminClaims>(value);
	if (!c || c.s !== "admin" || typeof c.exp !== "number" || c.exp <= now) return false;
	if (c.t !== tokenTag(env.SETUP_TOKEN ?? "")) return false;
	if (adminEmailsConfigured(env)) return Boolean(userId) && c.u === userId;
	return true;
}

/** The signed-in account's id when it is on ADMIN_EMAILS, else null. */
export async function ownerIdFromSession(internalUserId: string | null): Promise<string | null> {
	if (!internalUserId) return null;
	const { getServiceSupabase } = await import("@/lib/supabase/service");
	const { data } = await getServiceSupabase().from("users").select("id, email").eq("id", internalUserId).maybeSingle();
	return data && isInstallOwner(data as { email?: string | null }) ? (data.id as string) : null;
}

/** The admin sign-in for a request, for the setup routes: true when its cookie counts. */
export async function adminRequestValid(request: Request): Promise<boolean> {
	const value = adminCookieFrom(request.headers.get("cookie"));
	if (!value) return false;
	if (!adminEmailsConfigured()) return adminCookieValid(value, null);
	const { SESSION_COOKIE } = await import("@/lib/ghl/sso");
	// The owner's own sign-in, never a worker box's session for the owner's account.
	const { readPersonSession } = await import("@/lib/auth/person-session");
	const session = readPersonSession(cookieValue(request.headers.get("cookie"), SESSION_COOKIE));
	return adminCookieValid(value, await ownerIdFromSession(session ?? null));
}

function cookieValue(header: string | null, name: string): string | undefined {
	for (const part of (header ?? "").split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k !== name) continue;
		try {
			return decodeURIComponent(v.join("="));
		} catch {
			return v.join("=");
		}
	}
	return undefined;
}

export class AdminSignInRequired extends Error {
	readonly code = "admin_sign_in";
	constructor() {
		super("Open /admin and sign in with the setup token to change this.");
		this.name = "AdminSignInRequired";
	}
}

/**
 * For the owner's own pages and APIs, after the owner check: on an install with a setup token,
 * the admin cookie must also count for this owner. Returns null when allowed.
 */
export function adminSignInMissing(cookieValueNow: string | null | undefined, ownerId: string): AdminSignInRequired | null {
	if (!setupTokenConfigured()) return null;
	return adminCookieValid(cookieValueNow, ownerId) ? null : new AdminSignInRequired();
}

/**
 * For the setup routes (database, editor files, keys): the `x-setup-token` header as before
 * (lib/setup/setup-token.ts, wrong ones counted), or, without one, a signed-in admin's cookie.
 * Null when allowed, else the refusal to send.
 */
export async function checkSetupAccess(request: Request): Promise<SetupTokenRefusal | null> {
	if (request.headers.get("x-setup-token")) return checkSetupToken(request);
	if (await adminRequestValid(request)) return null;
	return {
		status: 401,
		body: { error: "Sign in at /admin with the setup token.", code: "admin_sign_in" },
	};
}
