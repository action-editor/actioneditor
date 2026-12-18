import type { AppRequest } from "@/src/web/http";
import {
	getWebsiteUser,
	requireWebsiteAccess,
	websiteErrorResponse,
} from "@/lib/website/http";
import { saveCopiedWebsiteMedia } from "@/lib/website/ingest";
import { loadWebsitePages, serializeWebsitePage } from "@/lib/website/sources";
import { storedMediaUrl } from "@/lib/rss/copied-media";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		const { supabase } = await requireWebsiteAccess(id, userId, "viewer");
		const pages = await loadWebsitePages(supabase, id);
		return Response.json({ pages: pages.map(serializeWebsitePage) });
	} catch (e) {
		return websiteErrorResponse(e);
	}
}

/**
 * The tab or desktop app that read the pages copied one media file into the
 * owner's storage and says where it went.
 */
export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pageId = typeof body.pageId === "string" ? body.pageId : "";
	const originalUrl = typeof body.originalUrl === "string" ? body.originalUrl : "";
	const hostedUrl = storedMediaUrl(body.hostedUrl);
	if (!pageId || !originalUrl || !hostedUrl) {
		return Response.json({ error: "pageId, originalUrl and hostedUrl are required" }, { status: 400 });
	}
	try {
		const { supabase, source } = await requireWebsiteAccess(id, userId);
		const saved = await saveCopiedWebsiteMedia(supabase, {
			source,
			pageId,
			originalUrl,
			hostedUrl,
			contentType: typeof body.contentType === "string" ? body.contentType : null,
		});
		if (!saved) return Response.json({ error: "Media not found on this website" }, { status: 404 });
		return Response.json({ ok: true });
	} catch (e) {
		return websiteErrorResponse(e);
	}
}
