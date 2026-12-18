import type { AppRequest } from "@/src/web/http";
import { verifyGhlSsoFrom } from "@/lib/ghl/sso-attempts";

/**
 * POST /api/ghl/sso
 * Body: { payload: string }: the base64 payload HighLevel's page posted to the settings frame.
 *
 * Tells the frame which company and location HighLevel says it is in: `{ companyId?,
 * activeLocation? }`, and nothing else from the payload. Anyone can call this, and the
 * payload has no integrity check (lib/ghl/sso.ts, `decryptSsoPayload`), so the route must not
 * help someone alter one:
 *
 *  - every bad request gets the same answer, whether the body, the base64, the padding, the
 *    JSON or a field was wrong. Telling those apart is what lets a caller decrypt and then
 *    write payloads of its own;
 *  - the answer carries only the two ids, which pass only as plain ids. It used to return
 *    everything that decrypted, altered blocks included, which read out the cipher itself;
 *  - an address that sends several bad payloads is refused for a while (lib/ghl/sso-attempts.ts).
 */
const REFUSED = { error: "invalid_payload" };

export async function POST(request: AppRequest) {
	// Before the body is read: this answer depends on the server alone, never on the payload.
	if (!process.env.GHL_SHARED_SECRET) {
		return Response.json({ error: "SSO not configured" }, { status: 500 });
	}

	const body = (await request.json().catch(() => null)) as { payload?: unknown } | null;
	const payload = body && typeof body.payload === "string" ? body.payload : null;
	const context = verifyGhlSsoFrom(payload, request.headers);
	if (!context) {
		return Response.json(REFUSED, { status: 400, headers: { "Cache-Control": "no-store" } });
	}

	return Response.json(
		{
			...(context.companyId ? { companyId: context.companyId } : {}),
			...(context.activeLocation ? { activeLocation: context.activeLocation } : {}),
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}
