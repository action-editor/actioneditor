import { getSessionUserForRequest } from "@/lib/auth/session";
import { listTemplateSources } from "@/lib/template/sources/catalog";
import type { AppRequest } from "@/src/web/http";

/**
 * GET /api/template-sources
 *
 * { sources }: the template sources present on this site (lib/template/sources),
 * each { id, label, capabilities: { search, ratio, starters } }. For a
 * signed-in account, as the template routes are: 401 without one.
 */
export async function GET(request: AppRequest) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const res = await listTemplateSources(auth.internalUserId);
	if (!res.ok) return Response.json({ error: res.error, code: res.code }, { status: res.status });
	return Response.json({ sources: res.sources });
}
