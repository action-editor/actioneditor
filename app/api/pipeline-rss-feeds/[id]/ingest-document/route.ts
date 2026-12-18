import type { AppRequest } from "@/src/web/http";
import { ingestFeedDocument } from "@/lib/rss/ingest";
import { requireFeedEditor, getInternalUser, rssErrorResponse } from "@/lib/rss/http";
import { feedMaxBytes, feedTooLargeMessage } from "@/lib/rss/types";

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const xml = typeof body.xml === "string" ? body.xml : "";
	const notModified = body.notModified === true;
	if (!xml && !notModified) {
		return Response.json({ error: "xml is required" }, { status: 400 });
	}
	try {
		const { supabase, feed } = await requireFeedEditor(id, userId);
		// The feed's own size setting. On our host a request over 4.5 MB never
		// arrives, which is why the tab sends the newest items of a larger feed.
		const maxBytes = feedMaxBytes(feed.max_feed_mb);
		if (xml && new TextEncoder().encode(xml).length > maxBytes) {
			return Response.json({ error: feedTooLargeMessage(maxBytes) }, { status: 413 });
		}
		const result = await ingestFeedDocument(supabase, {
			feed,
			xml,
			via: "browser",
			etag: typeof body.etag === "string" ? body.etag : null,
			lastModified: typeof body.lastModified === "string" ? body.lastModified : null,
			notModified,
			countTowardDaily: body.countTowardDaily === true,
		});
		return Response.json({ ok: true, result });
	} catch (e) {
		return rssErrorResponse(e);
	}
}
