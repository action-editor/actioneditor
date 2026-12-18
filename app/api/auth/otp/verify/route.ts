import type { AppRequest } from "@/src/web/http";
import { completeSignIn } from "@/lib/auth/app";
import {
	bodyEmail,
	contextFromBody,
	json,
	looksLikeEmail,
	originOf,
	readAuthBody,
	sessionHeaders,
	signInFailure,
} from "@/lib/auth/app-route";
import { createClient } from "@/lib/supabase/server";

/**
 * POST /api/auth/otp/verify { email, token, next?, updates?, site? }
 *
 * Checks the emailed code (6–10 digits, set by the database), links the `users` row, sets the app cookie and
 * answers `{ next }` for the form to navigate to.
 */

export async function POST(request: AppRequest): Promise<Response> {
	const body = await readAuthBody(request);
	const email = bodyEmail(body);
	const token = typeof body.token === "string" ? body.token.replace(/\s+/g, "") : "";
	if (!looksLikeEmail(email)) return json(400, { error: "Enter a valid email address." });
	if (!/^\d{6,10}$/.test(token)) return json(400, { error: "Enter the code from the email." });
	const ctx = contextFromBody(body);
	const supabase = await createClient();
	const { error } = await supabase.auth.verifyOtp({ email, token, type: "email" });
	if (error) {
		console.warn("[app-auth] otp verify failed", error.message);
		return json(400, { error: "That code is not right or has expired." });
	}
	try {
		const done = await completeSignIn({ supabase, origin: originOf(request), ...ctx, cookieHeader: request.headers.get("cookie") });
		return json(200, { next: done.location, created: done.created }, await sessionHeaders(done.cookie));
	} catch (err) {
		return signInFailure(err);
	}
}
