import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { getUserForApiKey } from "@/lib/mcp/api-key";

/**
 * Who is asking, on a route an account calls from outside the editor as well
 * as from it: an API key first, then the signed session cookie, as on every
 * editor route.
 */
export type AccountRequestAuth =
	| { ok: true; userId: string }
	| { ok: false; response: Response };

export async function authorizeAccountRequest(
	request: AppRequest,
): Promise<AccountRequestAuth> {
	const apiUser = await getUserForApiKey(request);
	if (apiUser) return { ok: true, userId: apiUser.userId };
	const member = await getSessionUserForRequest(request);
	if (member.ok) return { ok: true, userId: member.internalUserId };
	return { ok: false, response: member.response };
}
