/**
 * Who reads training and community:
 * the signed-in session, or a site that holds this person's `learn` token
 * and asks for them (Authorization: Bearer, from that site's server). Server only.
 *
 * A token never makes someone an owner here: moderating and writing courses
 * happen on this site, signed in, not through another site.
 */

import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { getUserForBearer, hasScope } from "@/lib/oauth/bearer";

export interface LearnCaller {
	userId: string;
	/** "token" when the request came through a linked site. */
	via: "session" | "token";
}

/** The caller, or null when signed out (or a token without the `learn` scope). Never throws. */
export async function learnCallerForRequest(request: AppRequest): Promise<LearnCaller | null> {
	if (request.headers.get("authorization")) {
		const user = await getUserForBearer(request).catch(() => null);
		return hasScope(user, "learn") ? { userId: user.userId, via: "token" } : null;
	}
	const session = await getSessionUserForRequest(request).catch(() => null);
	return session?.ok ? { userId: session.internalUserId, via: "session" } : null;
}
