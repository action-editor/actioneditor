import type { AppRequest } from "@/src/web/http";
import { emailCallbackUrl } from "@/lib/auth/app";
import {
	bodyEmail,
	contextFromBody,
	isRateLimited,
	json,
	signInEmailRateLimited,
	looksLikeEmail,
	readAuthBody,
} from "@/lib/auth/app-route";
import { sendSignInCodeOurselves } from "@/lib/auth/email-code";
import { createClient } from "@/lib/supabase/server";

/**
 * POST /api/auth/otp/send { email, next?, updates?, site? }
 *
 * Emails a sign-in code (and a magic link to /api/auth/callback, where an address
 * is surely this site's). New addresses become auth users here; the `users` row is
 * made on verify.
 * Through the app's own email (Resend) when it is set up (lib/auth/email-code.ts),
 * else, or when that fails, through the database's mailer.
 */

export async function POST(request: AppRequest): Promise<Response> {
	const body = await readAuthBody(request);
	const email = bodyEmail(body);
	if (!looksLikeEmail(email)) return json(400, { error: "Enter a valid email address." });
	if (signInEmailRateLimited(email, request.headers)) {
		return json(429, { error: "Please wait a minute before requesting another code." });
	}
	const ctx = contextFromBody(body);
	const callbackUrl = emailCallbackUrl(request, ctx);
	if ((await sendSignInCodeOurselves({ email, callbackUrl, createUser: true })) === "sent") return json(200, { ok: true });
	const supabase = await createClient();
	const { error } = await supabase.auth.signInWithOtp({
		email,
		options: {
			shouldCreateUser: true,
			// Left out, the database's mailer uses the address set in the database's own settings.
			emailRedirectTo: callbackUrl ?? undefined,
		},
	});
	if (error) {
		if (isRateLimited(error)) {
			return json(429, { error: "Please wait a minute before requesting another code." });
		}
		console.warn("[app-auth] otp send failed", error.message);
		return json(400, { error: "We could not send a code to that address. Try again." });
	}
	return json(200, { ok: true });
}
