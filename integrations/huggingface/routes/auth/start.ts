import { createHash, randomBytes } from "node:crypto";
import type { AppRequest } from "@/src/web/http";
import { redirectWithCookies, startOAuthBinding } from "@/lib/auth/oauth-browser-binding";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { challengeFor, hfAuthorizeUrl } from "@/lib/compute/hf-oauth";
import { signState } from "@/lib/ghl/sso";
import { huggingFaceClientId } from "@/lib/site/manifest";
import { safeReturnPath } from "@/lib/storage/connections";
import { HUGGINGFACE_STATE_PREFIX, HUGGINGFACE_STORAGE_SCOPES } from "../../connect";

/**
 * GET /api/huggingface/auth/start?return_to=/path
 *
 * Sends the signed-in person to Hugging Face's sign-in page for this site's
 * app, to connect their account for storage (../../connect.ts). Who is
 * connecting and where to return travel in a signed state, so the callback
 * trusts nothing the browser could change. The state also names a one-time
 * cookie set here (lib/auth/oauth-browser-binding.ts): the callback finishes
 * only in the browser that started, signed in as the same account.
 *
 * The app is a public one, so the sign-in is proved with PKCE instead of a
 * client secret. The verifier is made from the one-time cookie's value, which
 * only this browser holds and no address ever carries: the callback makes it
 * again from the cookie (`huggingFaceVerifier`).
 *
 * Hugging Face returns the person to the app's one registered address, the
 * static page public/oauth/hf-callback.html, which sends a state that starts
 * with HUGGINGFACE_STATE_PREFIX on to ../callback.ts.
 */

/** As long as the callback accepts the state. */
const BINDING_MAX_AGE_S = 15 * 60;

/** The PKCE verifier of a sign-in, from its one-time cookie's value. */
export function huggingFaceVerifier(nonce: string): string {
	return createHash("sha256").update(`huggingface-pkce:${nonce}`).digest("base64url");
}

export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const clientId = huggingFaceClientId();
	if (!clientId) return new Response("Hugging Face sign-in is not set up on this site.", { status: 501 });

	const nonce = randomBytes(32).toString("base64url");
	const binding = startOAuthBinding("huggingface", BINDING_MAX_AGE_S, nonce);
	let state: string;
	try {
		state = signState({
			k: "huggingface",
			u: session.internalUserId,
			r: safeReturnPath(request.nextUrl.searchParams.get("return_to")),
			o: request.nextUrl.origin,
			t: Date.now(),
			n: binding.stateValue,
		});
	} catch {
		return new Response("This site is missing the secret that sign-in to Hugging Face needs.", { status: 501 });
	}
	const url = hfAuthorizeUrl({
		clientId,
		origin: request.nextUrl.origin,
		challenge: await challengeFor(huggingFaceVerifier(nonce)),
		state: `${HUGGINGFACE_STATE_PREFIX}${state}`,
		scopes: HUGGINGFACE_STORAGE_SCOPES,
	});
	return redirectWithCookies(url, [binding.cookie]);
}
