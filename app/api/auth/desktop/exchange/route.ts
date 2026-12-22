import type { AppRequest } from "@/src/web/http";
import { loginErrorPath } from "@/lib/auth/app";
import { originOf, siteSlug } from "@/lib/auth/app-route";
import { readDesktopSignInCode } from "@/lib/auth/desktop-sign-in";
import { DESKTOP_SIGN_IN_HEADER } from "@/lib/desktop/sign-in-link";
import { serializeSessionCookie, signSessionCookie } from "@/lib/ghl/sso";
import { safeNextPath } from "@/lib/site/account-pages";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/auth/desktop/exchange (form: code, verifier, next, site)
 *
 * The desktop app's last step of Google sign-in in the browser
 * (lib/desktop/sign-in-link.ts): it posts the code the browser handed it with
 * the verifier only it holds, from its own window, and this sets that
 * window's session cookie. The app adds a header no cross-site form can, so
 * another site cannot sign a browser in to someone else's account here.
 */

export async function POST(request: AppRequest): Promise<Response> {
	const origin = originOf(request);
	const form = await request.formData().catch(() => null);
	const field = (name: string) => {
		const v = form?.get(name);
		return typeof v === "string" ? v : "";
	};
	const next = safeNextPath(field("next"));
	const site = siteSlug(field("site"));
	const fail = () =>
		new Response(null, {
			status: 303,
			headers: { Location: new URL(loginErrorPath("auth_failed", { next, site }), origin).toString(), "Cache-Control": "no-store" },
		});

	if (request.headers.get(DESKTOP_SIGN_IN_HEADER) !== "sign-in") {
		console.warn("[app-auth] desktop exchange refused: no app header");
		return fail();
	}
	const userId = await readDesktopSignInCode(field("code"), field("verifier"));
	if (!userId) {
		console.warn("[app-auth] desktop exchange refused: code or verifier");
		return fail();
	}
	const { data: user } = await getServiceSupabase().from("users").select("id").eq("id", userId).maybeSingle();
	if (!user) {
		console.warn("[app-auth] desktop exchange refused: no such account");
		return fail();
	}
	const headers = new Headers({ Location: new URL(next, origin).toString(), "Cache-Control": "no-store" });
	headers.append("Set-Cookie", serializeSessionCookie(signSessionCookie(userId)));
	return new Response(null, { status: 303, headers });
}
