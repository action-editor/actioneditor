/** GET /api/fredirect/links?fredirect= → { links }; POST { domainId, destinationUrl, slug?, title?, fredirect? } → { link }. */
import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { createFredirectLink, listFredirectLinks } from "../api";
import { errorResponse, fredirectParam, NO_STORE, sessionUserId } from "./shared";

export async function GET(request: AppRequest) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	try {
		return Response.json({ links: await listFredirectLinks(getServiceSupabase(), auth.userId, fredirectParam(request)) }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}

export async function POST(request: AppRequest) {
	const auth = await sessionUserId(request);
	if (!auth.ok) return auth.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const domainId = typeof body?.domainId === "string" ? body.domainId : "";
	const destinationUrl = typeof body?.destinationUrl === "string" ? body.destinationUrl.trim() : "";
	if (!domainId || !destinationUrl) return Response.json({ error: "Choose a domain and an address" }, { status: 400 });
	try {
		const link = await createFredirectLink(
			getServiceSupabase(),
			auth.userId,
			{
				domainId,
				destinationUrl,
				slug: typeof body?.slug === "string" ? body.slug.trim() : undefined,
				title: typeof body?.title === "string" ? body.title.trim() : undefined,
			},
			typeof body?.fredirect === "string" && body.fredirect.trim() ? body.fredirect.trim() : fredirectParam(request),
		);
		return Response.json({ link }, { status: 201, headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}
