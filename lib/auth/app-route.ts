import { isAuthApiError } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { authSignInErrorMessage, type SignInContext } from "@/lib/auth/app";
import { normalizeAuthEmail } from "@/lib/auth/app-user";
import { guestCheckoutCaller, guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { wantsContentRewardsUpdates } from "@/lib/marketing/copy";
import { safeNextPath } from "@/lib/site/account-pages";

/**
 * What the Supabase Auth route handlers share: the JSON body, the sign-in
 * context (`next`, `updates`, `site`) from a body or a query string, and the
 * response headers that set the app cookie and drop any `sb-*` cookies the
 * SSR client may have left behind.
 */

export const MIN_PASSWORD_LENGTH = 8;

export type AuthBody = {
	mode?: unknown;
	email?: unknown;
	password?: unknown;
	token?: unknown;
	next?: unknown;
	updates?: unknown;
	site?: unknown;
};

export async function readAuthBody(request: Request): Promise<AuthBody> {
	try {
		const body = (await request.json()) as unknown;
		return body && typeof body === "object" ? (body as AuthBody) : {};
	} catch {
		return {};
	}
}

/** Pure: `updates` as sent by the form (boolean) or a query string ("1"). */
export function updatesFlag(value: unknown): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") return wantsContentRewardsUpdates(value);
	return false;
}

/** Pure: `site` kept only when it is a short slug (e.g. action-editor). */
export function siteSlug(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const slug = value.trim();
	return /^[a-z0-9-]{1,32}$/i.test(slug) ? slug : null;
}

export function contextFromBody(body: AuthBody): SignInContext {
	return {
		next: safeNextPath(typeof body.next === "string" ? body.next : null),
		updates: updatesFlag(body.updates),
		site: siteSlug(body.site),
	};
}

export function contextFromQuery(params: URLSearchParams): SignInContext {
	return {
		next: safeNextPath(params.get("next")),
		updates: updatesFlag(params.get("updates")),
		site: siteSlug(params.get("site")),
	};
}

export function bodyEmail(body: AuthBody): string {
	return normalizeAuthEmail(typeof body.email === "string" ? body.email : "");
}

/** Pure: a loose shape check so we never send junk to Supabase. */
export function looksLikeEmail(email: string): boolean {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

export function json(status: number, body: Record<string, unknown>, headers?: Headers): Response {
	const h = headers ?? new Headers();
	h.set("Content-Type", "application/json; charset=utf-8");
	h.set("Cache-Control", "no-store");
	return new Response(JSON.stringify(body), { status, headers: h });
}

/** `Set-Cookie` values that drop every Supabase cookie still in the jar. */
export async function clearSupabaseCookieHeaders(): Promise<string[]> {
	const jar = await cookies();
	return jar
		.getAll()
		.filter((c) => c.name.startsWith("sb-") && c.value !== "")
		.map((c) => `${c.name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
}

/** Headers for a finished sign-in: the app cookie set, Supabase's cleared. */
export async function sessionHeaders(cookie: string, extra?: Record<string, string>): Promise<Headers> {
	const headers = new Headers(extra);
	headers.append("Set-Cookie", cookie);
	for (const clear of await clearSupabaseCookieHeaders()) headers.append("Set-Cookie", clear);
	return headers;
}

/** Pure: Supabase's email send rate limit. */
export function isRateLimited(error: unknown): boolean {
	if (!isAuthApiError(error)) return false;
	if (error.status === 429) return true;
	return /rate limit/i.test(error.message);
}

/** Pure: the credentials were wrong, not the service. */
export function isBadCredentials(error: unknown): boolean {
	if (!isAuthApiError(error)) return false;
	return error.code === "invalid_credentials" || error.status === 400;
}

export function isEmailNotConfirmed(error: unknown): boolean {
	return isAuthApiError(error) && error.code === "email_not_confirmed";
}

/** A thrown {@link AuthSignInError} or anything else, as a JSON error response. */
export function signInFailure(err: unknown): Response {
	console.warn("[app-auth] sign-in failed", err);
	return json(400, { error: authSignInErrorMessage(err) });
}

export function originOf(request: AppRequest): string {
	return request.nextUrl.origin;
}

/** Sign-in emails (code or link) one address may be sent in ten minutes, from this instance. */
export const SIGN_IN_EMAILS_PER_ADDRESS = 5;
/** Sign-in emails one IP may ask for in ten minutes, from this instance. */
export const SIGN_IN_EMAILS_PER_IP = 12;

/**
 * Whether another sign-in email to `email` should wait: Supabase limits sends for the whole
 * project, so without this one script could spend that budget (and fill someone's inbox).
 * In this instance's memory, like the guest checkout limit it shares (lib/payments/guest-checkout.ts):
 * it slows a script down without being an exact count across instances.
 */
export function signInEmailRateLimited(email: string, headers: Headers, now: number = Date.now()): boolean {
	// Both counted on every ask, so a refused address still spends its IP's allowance.
	const byAddress = guestCheckoutRateLimited(`sign-in-email:addr:${normalizeAuthEmail(email)}`, now, SIGN_IN_EMAILS_PER_ADDRESS);
	const byIp = guestCheckoutRateLimited(`sign-in-email:ip:${guestCheckoutCaller(headers)}`, now, SIGN_IN_EMAILS_PER_IP);
	return byAddress || byIp;
}
