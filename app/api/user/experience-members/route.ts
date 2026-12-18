import { searchShareablePeople } from "@/lib/experience/member-search";
import { OfferAccessError, assertOfferAccess } from "@/lib/product-lab/access";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * GET /api/user/experience-members?q=&pipelineId=&offerId=
 *
 * People the share dialog offers while someone types. Cookie-auth. A complete
 * email address finds that account, however its owner signed in; a few
 * letters search only the caller's team and the people they already share
 * with (lib/experience/member-search.ts). When `pipelineId` or `offerId` is
 * sent, the caller must be an editor of it. An `experienceId` in the query is
 * ignored.
 */
export async function GET(request: Request) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const url = new URL(request.url);
	const q = url.searchParams.get("q") ?? "";
	const pipelineId = url.searchParams.get("pipelineId")?.trim() ?? "";
	const offerId = url.searchParams.get("offerId")?.trim() ?? "";

	const supabase = getServiceSupabase();
	try {
		if (pipelineId) {
			await assertPipelineAccess(supabase, pipelineId, userId, "editor");
		}
		if (offerId) {
			await assertOfferAccess(supabase, offerId, userId, "editor");
		}
	} catch (e) {
		if (
			e instanceof PipelineAccessError ||
			e instanceof OfferAccessError
		) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	const members = await searchShareablePeople(supabase, userId, q);
	return Response.json({ members });
}
