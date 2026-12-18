import type { AppRequest } from "@/src/web/http";
import { type SignInContext, authErrorQueryCode, completeSignIn, loginErrorPath } from "@/lib/auth/app";
import { originOf, sessionHeaders } from "@/lib/auth/app-route";
import { ownGoogleClient } from "@/lib/auth/google-enabled";
import {
	GOOGLE_STATE_COOKIE,
	GoogleSignupsClosedError,
	clearGoogleStateCookie,
	googleIdentityFromCode,
	magicLinkHashFor,
	readGoogleStateCookie,
} from "@/lib/auth/google-own";
import { createClient } from "@/lib/supabase/server";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/auth/google/callback?code&state
 *
 * Where Google sends people back when this app runs Google sign-in itself
 * (lib/auth/google-own.ts). Checks the state cookie, reads the verified email
 * from Google, turns it into a Supabase session through a one-time magic-link
 * token, then finishes like every other sign-in: the app cookie and a
 * redirect to `next`. Any failure returns to /login with the context kept.
 */

export async function GET(request: AppRequest): Promise<Response> {
	const params = request.nextUrl.searchParams;
	const origin = originOf(request);
	const secure = origin.startsWith("https:");
	const saved = readGoogleStateCookie(request.cookies.get(GOOGLE_STATE_COOKIE)?.value);
	const ctx: SignInContext = saved?.ctx ?? { next: null, updates: false, site: null };
	const clear = clearGoogleStateCookie(secure);
	const fail = (code: string) => {
		const headers = new Headers({
			Location: new URL(loginErrorPath(code, ctx), origin).toString(),
			"Cache-Control": "no-store",
		});
		headers.append("Set-Cookie", clear);
		return new Response(null, { status: 302, headers });
	};

	const client = ownGoogleClient();
	const code = params.get("code");
	const state = params.get("state");
	// Pressing Cancel at Google, or an old tab: back to the sign-in page.
	if (params.get("error")) return fail("auth_failed");
	if (!client || !code || !state || !saved || saved.state !== state) {
		console.warn("[app-auth] google callback refused: missing client, code or matching state");
		return fail("auth_failed");
	}

	try {
		const who = await googleIdentityFromCode({
			code,
			verifier: saved.verifier,
			origin,
			clientId: client.clientId,
			clientSecret: client.clientSecret,
		});
		const link = await magicLinkHashFor(getServiceSupabase(), who);
		const supabase = await createClient();
		const { error } = await supabase.auth.verifyOtp({ token_hash: link.tokenHash, type: link.type });
		if (error) {
			console.warn("[app-auth] google session failed", error.message);
			return fail("auth_failed");
		}
		const done = await completeSignIn({ supabase, origin, ...ctx, cookieHeader: request.headers.get("cookie") });
		const headers = await sessionHeaders(done.cookie, {
			Location: new URL(done.location, origin).toString(),
			"Cache-Control": "no-store",
		});
		headers.append("Set-Cookie", clear);
		return new Response(null, { status: 302, headers });
	} catch (err) {
		if (err instanceof GoogleSignupsClosedError) return fail("signups_closed");
		console.warn("[app-auth] google callback sign-in failed", err);
		return fail(authErrorQueryCode(err));
	}
}
