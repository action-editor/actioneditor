import type { AppRequest } from "@/src/web/http";
import { HIGHLEVEL_SESSION_SECONDS, activeUserProof } from "@/lib/ghl/active-user";
import {
	SESSION_COOKIE,
	serializeSessionCookie,
	signSessionCookie,
} from "@/lib/ghl/sso";
import { pickableFromSubaccount } from "@/lib/ghl/subaccount-links";

/**
 * POST /api/ghl/set-active-user
 * Body: { userId: string, grant?: string, sso?: string }
 *
 * Called by the HighLevel settings page, from inside HighLevel's frame, to write the
 * `ae_session` cookie where that frame can read it: after the sign-in popup, and when the
 * viewer picks one of the accounts linked to this subaccount.
 *
 * This route signs a session, so the body's `userId` is never enough on its own. The request
 * must carry proof (lib/ghl/active-user.ts): the grant the sign-in popup signed for that
 * account, a session it already has for that account, or HighLevel's encrypted SSO payload.
 * A `locationId` or `companyId` in the body is not read: anyone can type one.
 *
 * HighLevel's payload is the weakest of the three (encrypted, not signed, never expires), so
 * it opens less: only an account that has itself been signed in inside the very location the
 * payload names (or, for a payload with no location, inside that agency's own view), not any
 * account of the agency (`pickableFromSubaccount`), and the session it makes lasts seven days
 * and is not renewed (`HIGHLEVEL_SESSION_SECONDS`).
 */
export async function POST(request: AppRequest) {
	const body = (await request.json().catch(() => null)) as {
		userId?: unknown;
		grant?: unknown;
		sso?: unknown;
	} | null;
	if (!body || typeof body.userId !== "string" || !body.userId) {
		return Response.json({ error: "userId required" }, { status: 400 });
	}
	const userId = body.userId;

	const proof = activeUserProof({
		userId,
		grant: body.grant,
		sso: body.sso,
		cookieValue: request.cookies.get(SESSION_COOKIE)?.value,
		headers: request.headers,
	});
	if (!proof) {
		return Response.json({ error: "proof_required" }, { status: 403 });
	}

	if (proof.kind === "highlevel") {
		const pickable = await pickableFromSubaccount(userId, proof.companyId, proof.locationId);
		if (!pickable) return Response.json({ error: "Not linked" }, { status: 403 });
	}

	// A link's short session or a box's keeps its own end here; only a full sign-in writes a
	// full-length cookie. HighLevel's word alone writes a short one.
	const sessionExp = proof.kind === "highlevel" ? undefined : proof.sessionExp;
	const lifetimeSeconds =
		proof.kind === "highlevel"
			? HIGHLEVEL_SESSION_SECONDS
			: sessionExp === undefined
				? undefined
				: Math.floor((sessionExp - Date.now()) / 1000);
	if (lifetimeSeconds !== undefined && lifetimeSeconds < 1) {
		return Response.json({ error: "proof_required" }, { status: 403 });
	}

	return new Response(JSON.stringify({ ok: true }), {
		status: 200,
		headers: {
			"Content-Type": "application/json",
			"Set-Cookie": serializeSessionCookie(
				signSessionCookie(userId, { fromBox: proof.fromBox, lifetimeSeconds }),
				{ partitioned: true },
			),
		},
	});
}
