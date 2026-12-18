import type { AppRequest } from "@/src/web/http";
import { boxPageSignInCookies } from "@/lib/auth/box-session";
import { machineMayHoldSession } from "@/lib/fleet/box-page-machine";
import { verifyWorkerToken } from "@/lib/mcp/worker-auth";

/**
 * GET /worker/authorize?token=...
 *
 * Entry point for the SaladCloud headless-browser worker. The container's
 * controller navigates here with a short-lived, HMAC-signed worker token
 * (see lib/mcp/worker-auth.ts). We verify it server-side and, only on success,
 * set the signed `ae_session` cookie for the token's target user and redirect
 * into `/worker`, where the relay + planner mount and start draining jobs.
 *
 * The token must be a worker authorize token (`purpose`, lib/mcp/worker-auth.ts),
 * not another link signed with the same secret. When it names the machine it
 * was minted for, that machine must be allowed to serve the user
 * (lib/fleet/machine-owner.ts).
 *
 * This is the single controlled way the worker assumes a user identity — the
 * cookie itself is HttpOnly and signed, so it can't be forged client-side, and
 * this route refuses to set it without a valid worker token. The cookie says it was made
 * for a box (`fromBox`), so everything that answers only the person (API keys, connections,
 * billing, their own AI keys: lib/auth/person-session.ts) refuses it. It lasts an hour, not
 * a sign-in's 30 days, and is written again only while the page is still working
 * (lib/auth/box-session.ts): the note set beside it says which machine and when.
 *
 * Not indexed, not linked, and inert unless a worker secret is configured.
 */
export async function GET(request: AppRequest) {
	const token = request.nextUrl.searchParams.get("token");
	const claims = verifyWorkerToken(token);
	if (!claims) {
		return Response.json({ error: "invalid_worker_token" }, { status: 401 });
	}
	// The token names the machine it was minted for: that machine must still be
	// one that may serve this user (a person's own machine only its owner).
	if (claims.instanceId && !(await machineMayHoldSession(claims.instanceId, claims.userId))) {
		return Response.json({ error: "invalid_worker_token" }, { status: 401 });
	}

	const nextParam = request.nextUrl.searchParams.get("next");
	const targetPath = nextParam === "/live" ? "/live" : "/worker";
	const target = new URL(targetPath, request.nextUrl.origin);
	target.searchParams.set("userId", claims.userId);
	if (claims.pipelineId) target.searchParams.set("pipelineId", claims.pipelineId);
	// A session-scoped page: /worker boots as a realm holding this one template
	// instead of a general worker surface.
	if (claims.sessionId) target.searchParams.set("sessionId", claims.sessionId);
	if (claims.templateId) target.searchParams.set("templateId", claims.templateId);

	const headers = new Headers({ Location: target.toString(), "Cache-Control": "no-store" });
	for (const cookie of boxPageSignInCookies({ userId: claims.userId, instanceId: claims.instanceId ?? null })) {
		headers.append("Set-Cookie", cookie);
	}
	return new Response(null, { status: 302, headers });
}
