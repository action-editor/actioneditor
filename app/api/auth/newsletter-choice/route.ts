import type { AppRequest } from "@/src/web/http";
import { bodyEmail, json, looksLikeEmail, readAuthBody } from "@/lib/auth/app-route";
import { emailLikePattern, sameEmail } from "@/lib/auth/app-user";
import { asksAboutNewsletter } from "@/lib/marketing/copy";
import { guestCheckoutCaller, guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/auth/newsletter-choice { email } → { ask }
 *
 * Whether the sign-in form should show the newsletter box for this address.
 * `ask` is false only when an account with this address has already said yes
 * or no; an address with no account, and an account never asked, both get
 * true. So the answer says "this address has answered before", which does tell
 * a caller the address has an account: the price of not asking people twice.
 * Calls are limited per caller, and anything that goes wrong answers true.
 * The box is only a question: the sign-in itself never overrides a recorded
 * choice (`newsletterChoiceAtSignIn`), whatever this route said.
 */

export async function POST(request: AppRequest): Promise<Response> {
	const email = bodyEmail(await readAuthBody(request));
	if (!looksLikeEmail(email)) return json(400, { error: "Enter a valid email address." });
	if (guestCheckoutRateLimited(`newsletter-ask:${guestCheckoutCaller(request.headers)}`)) {
		return json(200, { ask: true });
	}
	try {
		const { data, error } = await getServiceSupabase()
			.from("users")
			.select("email, email_opt_in")
			.ilike("email", emailLikePattern(email))
			.limit(3);
		if (error) throw new Error(error.message);
		const rows = ((data as { email: string | null; email_opt_in: boolean | null }[] | null) ?? []).filter((row) =>
			sameEmail(row.email, email),
		);
		return json(200, { ask: asksAboutNewsletter(rows.map((row) => row.email_opt_in)) });
	} catch (error) {
		console.warn("[app-auth] newsletter choice lookup failed", error instanceof Error ? error.message : error);
		return json(200, { ask: true });
	}
}
