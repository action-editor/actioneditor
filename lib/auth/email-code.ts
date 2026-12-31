import type { SupabaseClient } from "@supabase/supabase-js";
import { emailSendingOn, sendEmail } from "@/lib/email/send";
import { getAppExperienceName } from "@/lib/site/account-pages";
import { getServiceSupabase } from "@/lib/supabase/service";
import { STANDALONE_FONT, STANDALONE_LIGHT as L, STANDALONE_RADIUS, standaloneEmailButton } from "@/lib/theme/standalone-page";

/**
 * The sign-in code email, sent through the app's own email (Resend, lib/email/send.ts) when
 * that is set up, instead of the database's mailer (on AI Studio's Cloud database that one
 * sends a link from HighLevel's own address, while the page asks for a code).
 *
 *   - The code is made with the service key (`auth.admin.generateLink`, which emails
 *     nothing). Its `email_otp` (6–10 digits, set by the database) is what /api/auth/otp/verify checks with
 *     `verifyOtp({ type: "email" })`, as before; its `hashed_token` makes the link, which
 *     /api/auth/callback checks. One use, either way. The link is left out where no address
 *     is sure to be this site's (lib/site/app-origin.ts linkOrigin).
 *   - A new address becomes an auth user here, unconfirmed, exactly as `signInWithOtp`
 *     with `shouldCreateUser` did; the code confirms it.
 *   - Anything that goes wrong answers "fallback", and the caller sends through the
 *     database's mailer as before, so sign-in never depends on Resend alone.
 */

export interface SignInCodeEmail {
	subject: string;
	text: string;
	html: string;
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/** Pure: the message, with the code first and the link, if there is one, as the other way in. */
export function buildSignInCodeEmail(opts: { code: string; link: string | null; siteName: string }): SignInCodeEmail {
	const site = opts.siteName.trim() || "Action Editor";
	const subject = `${opts.code} is your ${site} sign-in code`;
	const lead = `Enter this code on the ${site} sign-in page:`;
	const orLink = "Or sign in with this link:";
	const note = `${opts.link ? "The code and the link work once and expire" : "The code works once and expires"} soon. If you did not ask to sign in, you can ignore this email.`;
	const text = [lead, opts.code, ...(opts.link ? [`${orLink}\n${opts.link}`] : []), note].join("\n\n");
	const button = standaloneEmailButton();
	const html = [
		`<div style="font-family:${STANDALONE_FONT};font-size:16px;line-height:1.5;color:${L.text};max-width:520px;margin:0 auto;padding:24px">`,
		`<p>${escapeHtml(lead)}</p>`,
		`<p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:20px 0;font-family:ui-monospace,Menlo,Consolas,monospace">${escapeHtml(opts.code)}</p>`,
		...(opts.link
			? [
					`<p style="color:${L.muted};font-size:14px">${escapeHtml(orLink)}</p>`,
					`<p style="margin:12px 0 28px"><a href="${escapeHtml(opts.link)}" style="background:${button.background};color:${button.text};text-decoration:none;font-weight:600;padding:12px 22px;border-radius:${STANDALONE_RADIUS.card};display:inline-block">Sign in to ${escapeHtml(site)}</a></p>`,
				]
			: []),
		`<p style="color:${L.muted};font-size:14px">${escapeHtml(note)}</p>`,
		"</div>",
	].join("");
	return { subject, text, html };
}

function isUserNotFound(error: { message?: string; code?: string; status?: number } | null): boolean {
	if (!error) return false;
	return error.code === "user_not_found" || error.status === 404 || /not found/i.test(error.message ?? "");
}

/** Pure: the sign-in link, the callback URL with the token added. */
export function signInCodeLink(callbackUrl: string, tokenHash: string, type: "magiclink" | "signup"): string {
	const url = new URL(callbackUrl);
	url.searchParams.set("token_hash", tokenHash);
	url.searchParams.set("type", type);
	return url.toString();
}

/**
 * Make a code for `email` and send it through the app's own email. "sent" when the
 * provider took it; "fallback" when the app's email is off or anything failed, so the
 * caller sends the database's email instead. Never throws.
 */
export async function sendSignInCodeOurselves(opts: {
	email: string;
	/** /api/auth/callback with the person's context (lib/auth/app.ts emailCallbackUrl); null: an email with the code alone. */
	callbackUrl: string | null;
	/** Make an auth user for a new address (the sign-in form), or not (an email proof for an existing one). */
	createUser: boolean;
	/** Test seams. */
	service?: SupabaseClient;
	send?: typeof sendEmail;
	sendingOn?: () => boolean;
}): Promise<"sent" | "fallback"> {
	if (!(opts.sendingOn ?? emailSendingOn)()) return "fallback";
	try {
		const service = opts.service ?? getServiceSupabase();
		const generate = () => service.auth.admin.generateLink({ type: "magiclink", email: opts.email });
		let { data, error } = await generate();
		if (error && isUserNotFound(error)) {
			if (!opts.createUser) return "fallback";
			const created = await service.auth.admin.createUser({ email: opts.email, email_confirm: false });
			if (created.error) {
				console.warn("[app-auth] code email: could not create the user", created.error.message);
				return "fallback";
			}
			({ data, error } = await generate());
		}
		const code = data?.properties?.email_otp;
		const hash = data?.properties?.hashed_token;
		if (error || !code || !hash) {
			console.warn("[app-auth] code email: no code", error?.message ?? "empty reply");
			return "fallback";
		}
		const type = data?.properties?.verification_type === "signup" ? "signup" : "magiclink";
		const link = opts.callbackUrl ? signInCodeLink(opts.callbackUrl, hash, type) : null;
		const message = buildSignInCodeEmail({ code, link, siteName: getAppExperienceName() });
		const sent = await (opts.send ?? sendEmail)({ to: opts.email, ...message, tags: { kind: "sign_in_code" } });
		return sent ? "sent" : "fallback";
	} catch (err) {
		console.warn("[app-auth] code email failed", err instanceof Error ? err.message : err);
		return "fallback";
	}
}
