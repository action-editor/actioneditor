import type { AppRequest } from "@/src/web/http";
import { checkOAuthBinding, clearOAuthBindingCookie, redirectWithCookies } from "@/lib/auth/oauth-browser-binding";
import { readSessionCookie, SESSION_COOKIE, verifyState } from "@/lib/ghl/sso";
import { safeReturnPath, saveStorageConnection } from "@/lib/storage/connections";
import { StorageConnectError } from "@/lib/storage/providers/connect";
import { getServiceSupabase } from "@/lib/supabase/service";
import { dropboxConnectionFromCode } from "../connect";

/** A sign-in started more than this long ago is refused. */
const STATE_MAX_AGE_MS = 15 * 60_000;

/** `clear` drops this sign-in's one-time cookie: every answer after the state verified carries it. */
function back(request: AppRequest, path: string, result: "connected" | "error", message?: string, clear?: string | null): Response {
	const u = new URL(path, request.nextUrl.origin);
	u.searchParams.set("storage", result);
	u.searchParams.set("provider", "dropbox");
	if (message) u.searchParams.set("message", message.slice(0, 200));
	return redirectWithCookies(u.href, [clear]);
}

/**
 * GET /api/dropbox/callback — where Dropbox returns the person after sign-in.
 * The signed state says who started it; the code is swapped for tokens, and
 * core stores the connection. Then back to the page they came from.
 *
 * The state alone is not enough: someone can start a sign-in under their own account and
 * send Dropbox's consent address to another person, whose files would then be connected to
 * the sender's account. So nothing is exchanged or saved unless this browser is signed in
 * as the account the state names and holds the one-time cookie the start route set
 * (lib/auth/oauth-browser-binding.ts).
 */
export async function GET(request: AppRequest) {
	const q = request.nextUrl.searchParams;
	const state = verifyState<{ k?: string; u?: string; r?: string; ru?: string; t?: number; n?: string }>(q.get("state"));
	if (!state || state.k !== "dropbox" || !state.u || !state.ru || typeof state.t !== "number") {
		return new Response("This Dropbox sign-in link is not valid. Start again from Settings.", { status: 400 });
	}
	const returnTo = safeReturnPath(state.r);
	const clear = clearOAuthBindingCookie("dropbox", state.n);
	if (Date.now() - state.t > STATE_MAX_AGE_MS) return back(request, returnTo, "error", "That sign-in took too long. Try again.", clear);
	if (q.get("error")) {
		// access_denied: the person pressed Cancel on Dropbox's page.
		return back(request, returnTo, "error", q.get("error") === "access_denied" ? "Dropbox was not connected." : "Dropbox refused the sign-in.", clear);
	}
	const code = q.get("code");
	if (!code) return back(request, returnTo, "error", "Dropbox sent no sign-in code.", clear);

	const bound = checkOAuthBinding({
		flow: "dropbox",
		stateUserId: state.u,
		stateValue: state.n,
		sessionUserId: readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value),
		cookieOf: (name) => request.cookies.get(name)?.value,
	});
	if (!bound.ok) {
		console.warn("[dropbox-callback] refused:", bound.reason);
		return back(
			request,
			returnTo,
			"error",
			bound.reason === "signed_out"
				? "Sign in to this site in this browser, then connect Dropbox again."
				: "This sign-in was started in another browser or from another account. Start again from Settings.",
			clear,
		);
	}

	try {
		const connection = await dropboxConnectionFromCode(code, state.ru);
		await saveStorageConnection(getServiceSupabase(), state.u, "dropbox", connection);
		return back(request, returnTo, "connected", undefined, clear);
	} catch (e) {
		if (!(e instanceof StorageConnectError)) console.error("[dropbox-callback] failed:", e);
		return back(request, returnTo, "error", e instanceof StorageConnectError ? e.message : "Dropbox could not be connected.", clear);
	}
}
