/** What the fRedirect proxy routes share: the signed-in account, and errors as JSON. */
import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { FredirectError, FredirectNotConnected } from "../client";

export const NO_STORE = { "Cache-Control": "no-store" };

/** Which of the person's fRedirects a request names (?fredirect=<address>); undefined for the default. */
export function fredirectParam(request: AppRequest): string | undefined {
	return request.nextUrl.searchParams.get("fredirect")?.trim() || undefined;
}

export async function sessionUserId(request: AppRequest): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
	const user = await getSessionUserForRequest(request);
	return user.ok ? { ok: true, userId: user.internalUserId } : user;
}

/** fRedirect's refusals as this app's answers: 409 not_connected tells the page to show Connect. */
export function errorResponse(e: unknown): Response {
	if (e instanceof FredirectNotConnected) {
		return Response.json({ error: e.message, code: "not_connected" }, { status: 409, headers: NO_STORE });
	}
	if (e instanceof FredirectError) {
		const status = e.status >= 400 && e.status < 500 ? e.status : 502;
		return Response.json({ error: e.message }, { status, headers: NO_STORE });
	}
	console.error("[fredirect]", e instanceof Error ? e.message : e);
	return Response.json({ error: "Could not reach fRedirect" }, { status: 502, headers: NO_STORE });
}
