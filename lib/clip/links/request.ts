/**
 * What the clip-links routes share: who is asking, and which files a scope
 * named in the query covers.
 */

import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { LINK_SCOPE_KINDS, type LinkScope, type LinkScopeKind } from "./types";

export async function linkRequestUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value) ?? null;
}

/** The scope a request names, or the reason it does not name one. */
export function scopeFromParams(
	get: (name: string) => string | null | undefined,
): { scope: LinkScope; asked: LinkScopeKind } | { error: string } {
	const asked = (get("scope") ?? "account").trim() as LinkScopeKind;
	if (!LINK_SCOPE_KINDS.includes(asked)) return { error: `scope must be one of ${LINK_SCOPE_KINDS.join(", ")}` };
	if (asked === "pipeline") {
		const pipelineId = (get("pipelineId") ?? "").trim();
		if (!pipelineId) return { error: "pipelineId is required for the pipeline scope" };
		return { asked, scope: { kind: "pipeline", pipelineId } };
	}
	return { asked, scope: { kind: "account" } };
}
