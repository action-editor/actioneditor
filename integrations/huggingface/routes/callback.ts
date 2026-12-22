import type { AppRequest } from "@/src/web/http";
import { checkOAuthBinding, clearOAuthBindingCookie, oauthBindingCookieName, redirectWithCookies } from "@/lib/auth/oauth-browser-binding";
import { exchangeHfCode } from "@/lib/compute/hf-oauth";
import { readSessionCookie, SESSION_COOKIE, verifyState } from "@/lib/ghl/sso";
import { huggingFaceClientId } from "@/lib/site/manifest";
import { safeReturnPath, saveStorageConnection } from "@/lib/storage/connections";
import { StorageConnectError } from "@/lib/storage/providers/connect";
import { getServiceSupabase } from "@/lib/supabase/service";
import { HUGGINGFACE_STATE_PREFIX, huggingFaceConnectionFromTokens } from "../connect";
import { huggingFaceVerifier } from "./auth/start";

/** A sign-in started more than this long ago is refused. */
const STATE_MAX_AGE_MS = 15 * 60_000;

/** `clear` drops this sign-in's one-time cookie: every answer after the state verified carries it. */
function back(request: AppRequest, path: string, result: "connected" | "error", message?: string, clear?: string | null): Response {
	const u = new URL(path, request.nextUrl.origin);
	u.searchParams.set("storage", result);
	u.searchParams.set("provider", "huggingface");
	if (message) u.searchParams.set("message", message.slice(0, 200));
	return redirectWithCookies(u.href, [clear]);
}

/**
 * GET /api/huggingface/callback — where a Hugging Face sign-in for storage
 * ends (the app's static return page sends it on: ./auth/start.ts). The signed
 * state says who started it; the code is swapped for tokens with the PKCE
 * verifier made from this browser's one-time cookie, and core stores the
 * connection. Then back to the page they came from.
 *
 * As with Google Drive, nothing is exchanged or saved unless this browser is
 * signed in as the account the state names and holds the one-time cookie the
 * start route set (lib/auth/oauth-browser-binding.ts): otherwise someone could
 * start a sign-in and have another person's Hugging Face account connected to
 * their own. Without that cookie there is no verifier either, so Hugging Face
 * itself refuses the code.
 */
export async function GET(request: AppRequest) {
	const q = request.nextUrl.searchParams;
	const raw = q.get("state") ?? "";
	const state = raw.startsWith(HUGGINGFACE_STATE_PREFIX)
		? verifyState<{ k?: string; u?: string; r?: string; o?: string; t?: number; n?: string }>(raw.slice(HUGGINGFACE_STATE_PREFIX.length))
		: null;
	if (!state || state.k !== "huggingface" || !state.u || !state.o || typeof state.t !== "number" || typeof state.n !== "string") {
		return new Response("This Hugging Face sign-in link is not valid. Start again from Settings.", { status: 400 });
	}
	const returnTo = safeReturnPath(state.r);
	const clear = clearOAuthBindingCookie("huggingface", state.n);
	if (Date.now() - state.t > STATE_MAX_AGE_MS) return back(request, returnTo, "error", "That sign-in took too long. Try again.", clear);
	if (q.get("error")) {
		// access_denied: the person pressed Cancel on Hugging Face's page.
		return back(request, returnTo, "error", q.get("error") === "access_denied" ? "Hugging Face was not connected." : "Hugging Face refused the sign-in.", clear);
	}
	const code = q.get("code");
	if (!code) return back(request, returnTo, "error", "Hugging Face sent no sign-in code.", clear);

	const bound = checkOAuthBinding({
		flow: "huggingface",
		stateUserId: state.u,
		stateValue: state.n,
		sessionUserId: readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value),
		cookieOf: (name) => request.cookies.get(name)?.value,
	});
	const nonce = request.cookies.get(oauthBindingCookieName("huggingface", state.n))?.value;
	if (!bound.ok || !nonce) {
		console.warn("[huggingface-callback] refused:", bound.ok ? "no cookie" : bound.reason);
		return back(
			request,
			returnTo,
			"error",
			!bound.ok && bound.reason === "signed_out"
				? "Sign in to this site in this browser, then connect Hugging Face again."
				: "This sign-in was started in another browser or from another account. Start again from Settings.",
			clear,
		);
	}
	const clientId = huggingFaceClientId();
	if (!clientId) return back(request, returnTo, "error", "Hugging Face sign-in is not set up on this site.", clear);

	try {
		const tokens = await exchangeHfCode({ clientId, origin: state.o, code, verifier: huggingFaceVerifier(nonce) }).catch((err: unknown) => {
			throw new StorageConnectError("invalid", err instanceof Error ? err.message : "Hugging Face did not finish the sign-in.");
		});
		await saveStorageConnection(getServiceSupabase(), state.u, "huggingface", await huggingFaceConnectionFromTokens(tokens));
		return back(request, returnTo, "connected", undefined, clear);
	} catch (e) {
		if (!(e instanceof StorageConnectError)) console.error("[huggingface-callback] failed:", e);
		return back(request, returnTo, "error", e instanceof StorageConnectError ? e.message : "Hugging Face could not be connected.", clear);
	}
}
