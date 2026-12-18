import type { AppRequest } from "@/src/web/http";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { LearningError, listHelpFacts, listQuestionThreads, markAnswered } from "../learning";

/**
 * Admin → Questions, site owner only.
 *
 * GET — { threads, facts }: the latest "Ask our team" threads with their last
 *   question and reply, and every learned help fact.
 * POST { userId } — mark that thread answered: its question and reply become a
 *   suggested fact. Returns { fact }.
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const [threads, facts] = await Promise.all([listQuestionThreads(), listHelpFacts()]);
	return Response.json({ threads, facts }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as { userId?: unknown } | null;
	if (typeof body?.userId !== "string" || !body.userId) return Response.json({ error: "Say which thread." }, { status: 400 });
	try {
		return Response.json({ fact: await markAnswered(body.userId) });
	} catch (err) {
		if (err instanceof LearningError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
}
