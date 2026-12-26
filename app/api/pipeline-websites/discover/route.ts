import type { AppRequest } from "@/src/web/http";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { assertPublicHttpUrl } from "@/lib/rss/public-url";
import { getServiceSupabase } from "@/lib/supabase/service";
import { discoverWebsitePages } from "@/lib/website/discover-pages";
import { getWebsiteUser, websiteErrorResponse } from "@/lib/website/http";
import { noWebsiteReader, ownMachineReader } from "@/lib/website/own-machine";

export async function POST(request: AppRequest) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = String(body.pipelineId ?? "");
	const url = String(body.url ?? "").trim();
	if (!pipelineId || !url) {
		return Response.json(
			{ error: "pipelineId and url are required" },
			{ status: 400 },
		);
	}
	try {
		assertPublicHttpUrl(url);
		const supabase = getServiceSupabase();
		const membership = await assertPipelineAccess(supabase, pipelineId, userId, "editor");
		// Our server reads no site. The editor asks the tab first
		// (discoverPagesInTab) and comes here after: the pipeline owner's own
		// machine reads it, when one is up (one asleep is asked to start).
		const read = await ownMachineReader(supabase, membership.ownerId);
		if (!read) {
			return Response.json({ error: await noWebsiteReader(supabase, membership.ownerId) }, { status: 409 });
		}
		const found = await discoverWebsitePages(url, read);
		return Response.json(found);
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return websiteErrorResponse(e);
	}
}
