/** How the access routes answer an error: a bad value is 400, anything else 500. Server only. */

import { AccessInputError } from "./types";

export const NO_STORE = { "Cache-Control": "private, no-store" } as const;

export function accessErrorResponse(e: unknown): Response {
	if (e instanceof AccessInputError) return Response.json({ error: e.message }, { status: 400, headers: NO_STORE });
	console.error("[access]", e);
	return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500, headers: NO_STORE });
}
