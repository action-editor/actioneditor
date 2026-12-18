import type { AppRequest } from "@/src/web/http";
import {
	getWebsiteUser,
	requireWebsiteAccess,
	websiteErrorResponse,
} from "@/lib/website/http";
import { loadWebsitePages, serializeWebsitePage } from "@/lib/website/sources";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string; pageId: string }> },
) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id, pageId } = await params;
	try {
		const { supabase } = await requireWebsiteAccess(id, userId, "viewer");
		const pages = await loadWebsitePages(supabase, id);
		const page = pages.find((p) => p.id === pageId);
		if (!page)
			return Response.json({ error: "Page not found" }, { status: 404 });
		return Response.json({
			page: {
				...serializeWebsitePage(page),
				bodyText: page.body_text ?? "",
			},
		});
	} catch (e) {
		return websiteErrorResponse(e);
	}
}
