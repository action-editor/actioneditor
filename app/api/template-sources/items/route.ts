import { getSessionUserForRequest } from "@/lib/auth/session";
import { listTemplateSourceItems } from "@/lib/template/sources/catalog";
import type { AppRequest } from "@/src/web/http";

/**
 * GET /api/template-sources/items?source=&q=&ratio=&cursor=
 *
 * One page of a source's items: { sourceId, items, nextCursor }, each item
 * { id, title, description, thumbnail, ratio, ratios, duration, outputType,
 * variables, requires }. Never the edit. `source` left out is the first source
 * here; `q` is words in the title; `ratio` is `W:H`; `cursor` is the
 * `nextCursor` of the page before. A page holds 24 items (48 at the very
 * most). For a signed-in account: 401 without one.
 */
export async function GET(request: AppRequest) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const params = request.nextUrl.searchParams;
	const res = await listTemplateSourceItems(auth.internalUserId, {
		sourceId: params.get("source"),
		query: params.get("q"),
		ratio: params.get("ratio"),
		cursor: params.get("cursor"),
	});
	if (!res.ok) return Response.json({ error: res.error, code: res.code }, { status: res.status });
	return Response.json({ sourceId: res.sourceId, items: res.items, nextCursor: res.nextCursor });
}
