import type { AppRequest } from "@/src/web/http";
import { completeSignIn, emailCallbackUrl, EmailProofRequiredError, startEmailProof } from "@/lib/auth/app";
import {
	bodyEmail,
	contextFromBody,
	isBadCredentials,
	isEmailNotConfirmed,
	isRateLimited,
	json,
	looksLikeEmail,
	MIN_PASSWORD_LENGTH,
	originOf,
	readAuthBody,
	sessionHeaders,
	signInEmailRateLimited,
	signInFailure,
} from "@/lib/auth/app-route";
import { createClient } from "@/lib/supabase/server";

/**
 * POST /api/auth/password { mode: "sign-in" | "sign-up", email, password, next?, updates?, site? }
 *
 * sign-up: with "Confirm email" on, Supabase sends the confirmation link
 * (to /api/auth/callback) and no session comes back → `{ pending: "confirm_email" }`.
 * sign-in: a session → the app cookie and `{ next }`.
 *
 * A password session reaches only an account already tied to that auth user. With
 * "Confirm email" off, sign-up returns a session for an address nobody has shown is
 * theirs; that session must not claim the account that has the address (an owner's,
 * a seat's, a stub's) or make one in its name. So any password session without a tied
 * account ends here: the password is taken off, the sign-in code and link are emailed
 * (as /api/auth/otp/send does) and the answer is `{ pending: "confirm_email" }`.
 */

export async function POST(request: AppRequest): Promise<Response> {
	const body = await readAuthBody(request);
	const mode = body.mode === "sign-up" ? "sign-up" : body.mode === "sign-in" ? "sign-in" : null;
	if (!mode) return json(400, { error: "Choose sign in or create account." });
	const email = bodyEmail(body);
	const password = typeof body.password === "string" ? body.password : "";
	if (!looksLikeEmail(email)) return json(400, { error: "Enter a valid email address." });
	if (password.length < MIN_PASSWORD_LENGTH) {
		return json(400, { error: `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.` });
	}
	const ctx = contextFromBody(body);
	const origin = originOf(request);
	const callbackUrl = emailCallbackUrl(request, ctx);
	const supabase = await createClient();

	if (mode === "sign-up") {
		const { data, error } = await supabase.auth.signUp({
			email,
			password,
			options: { emailRedirectTo: callbackUrl ?? undefined },
		});
		if (error) {
			if (isRateLimited(error)) {
				return json(429, { error: "Please wait a minute before trying again." });
			}
			console.warn("[app-auth] sign-up failed", error.message);
			return json(400, { error: error.message || "We could not create that account." });
		}
		if (!data.session) return json(200, { pending: "confirm_email" });
	} else {
		const { error } = await supabase.auth.signInWithPassword({ email, password });
		if (error) {
			if (isEmailNotConfirmed(error)) {
				return json(400, { error: "Confirm your email address first: open the link in the email we sent, or sign in with a code by email instead." });
			}
			if (isRateLimited(error)) {
				return json(429, { error: "Please wait a minute before trying again." });
			}
			if (isBadCredentials(error)) return json(400, { error: "Email or password is not right." });
			console.warn("[app-auth] password sign-in failed", error.message);
			return json(400, { error: "Email or password is not right." });
		}
	}

	try {
		const done = await completeSignIn({ supabase, origin, ...ctx, requireLinkedAccount: true });
		return json(200, { next: done.location, created: done.created }, await sessionHeaders(done.cookie));
	} catch (err) {
		if (!(err instanceof EmailProofRequiredError)) return signInFailure(err);
		const limited = signInEmailRateLimited(err.email, request.headers);
		const sendError = await startEmailProof({ supabase, err, callbackUrl, sendEmail: !limited });
		if (limited && !sendError) return json(429, { error: "Please wait a minute before trying again." });
		if (sendError) {
			if (isRateLimited(sendError)) return json(429, { error: "Please wait a minute before trying again." });
			console.warn("[app-auth] email proof after a password session failed", sendError);
			return json(400, { error: "We could not send a sign-in email to that address. Try again." });
		}
		return json(200, { pending: "confirm_email" });
	}
}
