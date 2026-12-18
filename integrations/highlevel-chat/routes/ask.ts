import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { refreshSiteSettings } from "@/lib/site/settings";
import { SUPPORT_CONTEXT_REPLY_MAX, SUPPORT_QUESTION_MAX } from "@/lib/support-chat/access";
import { AskRefused, askTeam, HighLevelChatError } from "../service";

/**
 * POST /api/highlevel-chat/ask { question, page?, directorReply? }
 *
 * A signed-in person sends a question to the site's team.
 * 403 with `access` when the site's setting does not let this account ask, 429 past the daily limit.
 */
export async function POST(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	await refreshSiteSettings();
	const body = (await request.json().catch(() => null)) as { question?: unknown; page?: unknown; directorReply?: unknown } | null;
	const question = typeof body?.question === "string" ? body.question : "";
	if (!question.trim()) return Response.json({ error: "Type a question first." }, { status: 400 });
	if (question.length > SUPPORT_QUESTION_MAX) {
		return Response.json({ error: `Keep it under ${SUPPORT_QUESTION_MAX} characters.` }, { status: 400 });
	}
	try {
		const { id } = await askTeam(session.internalUserId, {
			question,
			page: typeof body?.page === "string" ? body.page.slice(0, 300) : null,
			directorReply: typeof body?.directorReply === "string" ? body.directorReply.slice(0, SUPPORT_CONTEXT_REPLY_MAX * 2) : null,
			site: new URL(request.url).host,
		});
		return Response.json({ id });
	} catch (err) {
		if (err instanceof AskRefused) return Response.json({ error: err.message, access: err.access }, { status: err.status });
		if (err instanceof HighLevelChatError) {
			console.error("[highlevel-chat] ask failed:", err.message);
			return Response.json({ error: "The team's inbox could not be reached. Try again in a minute." }, { status: err.status });
		}
		throw err;
	}
}
