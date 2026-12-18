import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { refreshSiteSettings } from "@/lib/site/settings";
import { readThread } from "../service";

/**
 * GET /api/highlevel-chat/thread[?read=1]
 *
 * The person's questions and the team's replies, whether they may ask, and
 * the unread count. The Director's Help view
 * polls it; `read=1` marks the replies shown.
 */
export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	await refreshSiteSettings();
	const read = request.nextUrl.searchParams.get("read") === "1";
	return Response.json(await readThread(session.internalUserId, { read }), {
		headers: { "Cache-Control": "no-store" },
	});
}
