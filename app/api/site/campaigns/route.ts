import type { AppRequest } from "@/src/web/http";
import { campaignList, hideCampaign } from "@/lib/business/campaigns";
import { SiteAiError } from "@/lib/site-ai";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The campaigns that plans offer to those they suit, for the site's owner (lib/business/campaigns.ts).
 *
 * GET ?search=                  → CampaignList
 * PATCH { id, hidden, search? } → the same, after one was taken off every plan or put back
 */
async function answer(request: AppRequest, search: unknown, change?: { id: string; hidden: boolean }): Promise<Response> {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const db = getServiceSupabase();
	try {
		if (change) await hideCampaign(db, change.id, change.hidden);
		return Response.json(await campaignList(db, typeof search === "string" ? search.slice(0, 200) : ""));
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
}

export const GET = (request: AppRequest) => answer(request, new URL(request.url).searchParams.get("search"));

export async function PATCH(request: AppRequest) {
	const body = (await request.json().catch(() => null)) as { id?: unknown; hidden?: unknown; search?: unknown } | null;
	const { id, hidden } = body ?? {};
	if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id) || typeof hidden !== "boolean") return Response.json({ error: "Not a campaign." }, { status: 400 });
	return answer(request, body?.search, { id, hidden });
}
