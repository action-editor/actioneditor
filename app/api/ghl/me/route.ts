import type { AppRequest } from "@/src/web/http";
import {
	SESSION_COOKIE,
	clearSessionCookieHeaders,
	readSessionCookie,
} from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/ghl/me
 *
 * Returns the signed-in account (if any) based on the signed
 * `ae_session` HTTP-only cookie set at sign-in.
 *
 * This replaces the old client-side `sessionStorage` approach — the backend
 * is the source of truth for "who is logged in in this browser", so the
 * identity survives reloads, tab switches, and iframe re-embeds.
 */
export async function GET(request: AppRequest) {
	const raw = request.cookies.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ user: null });
	}

	const supabase = getServiceSupabase();
	const { data: user } = await supabase
		.from("users")
		.select("id, name, email")
		.eq("id", userId)
		.maybeSingle();

	if (!user) {
		// Cookie points at a deleted user; clear it.
		const headers = new Headers({ "Content-Type": "application/json" });
		for (const cookie of clearSessionCookieHeaders()) {
			headers.append("Set-Cookie", cookie);
		}
		return new Response(JSON.stringify({ user: null }), {
			status: 200,
			headers,
		});
	}

	return Response.json({
		user: {
			userId: user.id,
			name: user.name,
			email: user.email,
		},
	});
}

/**
 * DELETE /api/ghl/me
 *
 * Clears the active-user cookie. Used when the user clicks "Switch account"
 * on the GHL Custom Page.
 */
export async function DELETE() {
	const headers = new Headers({ "Content-Type": "application/json" });
	for (const cookie of clearSessionCookieHeaders()) {
		headers.append("Set-Cookie", cookie);
	}
	return new Response(JSON.stringify({ cleared: true }), {
		status: 200,
		headers,
	});
}
