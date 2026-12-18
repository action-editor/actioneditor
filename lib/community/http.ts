/**
 * How the community routes answer an error: a refused post says why (the
 * page words it), a bad value is 400, anything else 500. Server only.
 */

import { CommunityRefusedError } from "./store";
import { CommunityInputError } from "./types";

export const NO_STORE = { "Cache-Control": "private, no-store" } as const;

export function communityErrorResponse(e: unknown): Response {
	if (e instanceof CommunityRefusedError) {
		const status = e.reason === "signIn" ? 401 : e.reason === "rateLimited" ? 429 : 403;
		return Response.json({ error: e.reason, refusal: e.reason }, { status, headers: NO_STORE });
	}
	if (e instanceof CommunityInputError) return Response.json({ error: e.message }, { status: 400, headers: NO_STORE });
	return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500, headers: NO_STORE });
}
