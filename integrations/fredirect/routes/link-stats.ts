/** GET /api/fredirect/links/<id>/stats?from&to&fredirect → the link's clicks, sales and sign-ups by day. */
import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { fredirectLinkStats } from "../api";
import { errorResponse, fredirectParam, NO_STORE, sessionUserId } from "./shared";

export async function GET(request: AppRequest, context: { params: Promise<{ id: string }> }) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	const { id } = await context.params;
	try {
		const stats = await fredirectLinkStats(getServiceSupabase(), auth.userId, id, {
			from: request.nextUrl.searchParams.get("from") ?? undefined,
			to: request.nextUrl.searchParams.get("to") ?? undefined,
		}, fredirectParam(request));
		return Response.json({ stats }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}
