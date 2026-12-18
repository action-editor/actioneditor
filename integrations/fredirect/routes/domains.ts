/** GET /api/fredirect/domains?fredirect= → { domains }: the domains one of the person's fRedirects can make links on. */
import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { listFredirectDomains } from "../api";
import { errorResponse, fredirectParam, NO_STORE, sessionUserId } from "./shared";

export async function GET(request: AppRequest) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	try {
		return Response.json({ domains: await listFredirectDomains(getServiceSupabase(), auth.userId, fredirectParam(request)) }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}
