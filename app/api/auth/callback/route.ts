import type { EmailOtpType } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { authErrorQueryCode, completeSignIn, loginErrorPath } from "@/lib/auth/app";
import { contextFromQuery, originOf, sessionHeaders } from "@/lib/auth/app-route";
import { createClient } from "@/lib/supabase/server";

/**
 * GET /api/auth/callback?code=… | ?token_hash=…&type=… (+ next, updates, site)
 *
 * Where Supabase sends people back: Google (PKCE `code`), the magic link and
 * the sign-up confirmation link (`token_hash`). Ends with the app cookie and a
 * redirect to `next`; any failure returns to /login with the context kept.
 */

const OTP_TYPES: ReadonlySet<string> = new Set([
	"signup",
	"invite",
	"magiclink",
	"recovery",
	"email_change",
	"email",
]);

export async function GET(request: AppRequest): Promise<Response> {
	const params = request.nextUrl.searchParams;
	const ctx = contextFromQuery(params);
	const origin = originOf(request);
	const fail = (code: string) =>
		new Response(null, {
			status: 302,
			headers: { Location: new URL(loginErrorPath(code, ctx), origin).toString(), "Cache-Control": "no-store" },
		});

	const code = params.get("code");
	const tokenHash = params.get("token_hash");
	const type = params.get("type");
	const supabase = await createClient();
	if (code) {
		const { error } = await supabase.auth.exchangeCodeForSession(code);
		if (error) {
			console.warn("[app-auth] code exchange failed", error.message);
			return fail("auth_failed");
		}
	} else if (tokenHash && type && OTP_TYPES.has(type)) {
		const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: type as EmailOtpType });
		if (error) {
			console.warn("[app-auth] link verify failed", error.message);
			return fail("auth_failed");
		}
	} else {
		return fail("auth_failed");
	}

	try {
		const done = await completeSignIn({ supabase, origin, ...ctx, cookieHeader: request.headers.get("cookie") });
		const headers = await sessionHeaders(done.cookie, {
			Location: new URL(done.location, origin).toString(),
			"Cache-Control": "no-store",
		});
		return new Response(null, { status: 302, headers });
	} catch (err) {
		console.warn("[app-auth] callback sign-in failed", err);
		return fail(authErrorQueryCode(err));
	}
}
