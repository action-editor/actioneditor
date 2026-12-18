import type { AppRequest } from "@/src/web/http";
import { authCallbackUrl, loginErrorPath } from "@/lib/auth/app";
import { contextFromQuery, originOf } from "@/lib/auth/app-route";
import { googleSignInMode, ownGoogleClient } from "@/lib/auth/google-enabled";
import { startGoogleSignIn } from "@/lib/auth/google-own";
import { createClient } from "@/lib/supabase/server";

/**
 * GET /api/auth/google?next&updates&site
 *
 * Starts Google. When the Supabase project has its Google provider on, through
 * Supabase Auth (PKCE): the SSR client writes the code verifier cookie through
 * `cookies()`, which Next merges onto this redirect. Otherwise, with this app's
 * own Google client, straight to Google (lib/auth/google-own.ts); Google comes
 * back to /api/auth/google/callback. Shown only when PUBLIC_AUTH_GOOGLE=1
 * and one of the two can run (lib/auth/google-enabled.ts).
 */

export async function GET(request: AppRequest): Promise<Response> {
	const mode = await googleSignInMode();
	if (!mode) {
		return new Response("Not found", { status: 404 });
	}
	const ctx = contextFromQuery(request.nextUrl.searchParams);
	const origin = originOf(request);

	if (mode === "own") {
		const client = ownGoogleClient();
		if (!client) return new Response("Not found", { status: 404 });
		const start = await startGoogleSignIn({
			origin,
			clientId: client.clientId,
			ctx,
			secure: origin.startsWith("https:"),
		});
		const headers = new Headers({ Location: start.location, "Cache-Control": "no-store" });
		headers.append("Set-Cookie", start.cookie);
		return new Response(null, { status: 302, headers });
	}

	const supabase = await createClient();
	const { data, error } = await supabase.auth.signInWithOAuth({
		provider: "google",
		options: {
			redirectTo: authCallbackUrl(origin, ctx),
			skipBrowserRedirect: true,
		},
	});
	if (error || !data.url) {
		console.warn("[app-auth] google start failed", error?.message);
		return Response.redirect(new URL(loginErrorPath("auth_failed", ctx), origin).toString(), 302);
	}
	return new Response(null, {
		status: 302,
		headers: { Location: data.url, "Cache-Control": "no-store" },
	});
}
