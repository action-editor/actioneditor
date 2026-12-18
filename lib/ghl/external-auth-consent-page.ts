/**
 * What the HighLevel consent page shows: src/routes/oauth/highlevel.tsx renders its view from this.
 * The flow is described in lib/ghl/external-auth-consent.ts.
 *
 * Server only (reads the account from the database).
 */
import { sessionMayMintLinks } from "@/lib/auth/link-session";
import { readSessionCookie } from "@/lib/ghl/sso";
import { siteName } from "@/lib/site/name";
import { getServiceSupabase } from "@/lib/supabase/service";
import { isAllowedExtAuthRedirect } from "./external-auth";
import { CONSENT_PAGE_PATH, readExtAuthRequest, signConsentTicket } from "./external-auth-consent";

export type HighLevelConsentView =
	/** No request, or one that is forged, changed or past its 10 minutes. */
	| { view: "expired"; site: string }
	/** Signed out: send to sign-in, then back to this page. */
	| { view: "signIn"; href: string }
	/** A box's or a link's short cookie: it may not connect accounts. `href` signs out and comes back. */
	| { view: "signInAgain"; site: string; href: string }
	/** No signing key. */
	| { view: "notConfigured"; site: string }
	| {
			view: "consent";
			site: string;
			/** "Name (email)", the email, or the name; null when the account could not be read. */
			account: string | null;
			redirectHost: string;
			/** The request token, posted back as it came. */
			request: string;
			/** Signed for this account and this request. */
			ticket: string;
			postTo: string;
	  };

/** The page's own address for this request, as a `next` that passes safeNextPath. */
export function consentPagePath(requestToken: string): string {
	return `${CONSENT_PAGE_PATH}?request=${encodeURIComponent(requestToken)}`;
}

export async function highLevelConsentView(input: {
	/** The page's query string ("?request=…" or ""). */
	query: string;
	/** The `ae_session` cookie value. */
	cookie: string | null | undefined;
	postTo: string;
}): Promise<HighLevelConsentView> {
	const site = siteName();
	// A parameter given more than once is not read.
	const all = new URLSearchParams(input.query).getAll("request");
	const token = all.length === 1 ? all[0] : null;
	const request = readExtAuthRequest(token);
	if (!token || !request || !isAllowedExtAuthRedirect(request.redirectUri)) return { view: "expired", site };

	const here = consentPagePath(token);
	const userId = readSessionCookie(input.cookie);
	if (!userId) return { view: "signIn", href: `/login?next=${encodeURIComponent(here)}` };
	if (!sessionMayMintLinks(input.cookie)) {
		return { view: "signInAgain", site, href: `/api/auth/logout?next=${encodeURIComponent(here)}` };
	}

	let ticket: string;
	try {
		ticket = signConsentTicket(userId, request);
	} catch {
		return { view: "notConfigured", site };
	}

	return {
		view: "consent",
		site,
		account: await accountLabel(userId),
		redirectHost: new URL(request.redirectUri).host,
		request: token,
		ticket,
		postTo: input.postTo,
	};
}

async function accountLabel(userId: string): Promise<string | null> {
	try {
		const { data } = await getServiceSupabase().from("users").select("name, email").eq("id", userId).maybeSingle();
		const name = typeof data?.name === "string" ? data.name.trim() : "";
		const email = typeof data?.email === "string" ? data.email.trim() : "";
		if (name && email) return `${name} (${email})`;
		return email || name || null;
	} catch {
		return null;
	}
}
