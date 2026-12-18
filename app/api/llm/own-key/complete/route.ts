import type { AppRequest } from "@/src/web/http";
import { completeForUser, ownKeyFailure, parseOwnKeyCompleteBody } from "@/lib/llm/own-keys";
import { ownKeyRouteUser } from "@/lib/llm/own-keys/session";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/llm/own-key/complete
 *   { use, prompt, systemPrompt?, maxTokens?, temperature?, schema? } → { text }
 *
 * One answer for one kind of work ("director", "clipping", "contentWriting", "svgGraphics")
 * through the key the signed-in account chose for it. The key is opened on the server for the
 * provider call and never reaches the tab. The body names no account, provider or model: the
 * account is the session's and the rest is what that account saved.
 *
 * Failures are { error, code }: "no_key" (409) when the use has no key, "key_refused" (409)
 * when the provider rejected it, "rate_limited" (429), "bad_request" (400), "unavailable"
 * (502), "not_configured" (503), "invalid" (400) for a body that is malformed or too large.
 *
 * Every plan may use this and no credits are charged: the person's key pays. The session
 * cookie only (lib/llm/own-keys/session.ts says who is and is not refused). When the tab
 * closes or stops, the request's signal ends the provider call.
 */

// One provider call may take 120 s (OWN_KEY_TIMEOUT_MS), and a refused part of a request is sent again.
export const maxDuration = 300;

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: AppRequest) {
	const who = await ownKeyRouteUser(request);
	if (!who.ok) return who.response;
	try {
		const { use, request: question } = parseOwnKeyCompleteBody(await request.json().catch(() => null));
		const answer = await completeForUser(getServiceSupabase(), who.userId, use, question, request.signal);
		return Response.json({ text: answer.text }, { headers: NO_STORE });
	} catch (err) {
		// The tab went away: nobody is listening, and the provider call has been stopped.
		if (request.signal.aborted) return new Response(null, { status: 499 });
		const failure = ownKeyFailure(err);
		if (failure.status === 500) console.error("[own-key] complete failed:", err instanceof Error ? err.message : "unknown error");
		return Response.json({ error: failure.error, code: failure.code }, { status: failure.status, headers: NO_STORE });
	}
}
