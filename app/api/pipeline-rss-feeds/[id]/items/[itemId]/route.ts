import type { AppRequest } from "@/src/web/http";
import { storedMediaUrl } from "@/lib/rss/copied-media";
import { requireFeedAccess, requireFeedEditor, getInternalUser, rssErrorResponse } from "@/lib/rss/http";
import { saveCopiedFeedMedia } from "@/lib/rss/ingest";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string; itemId: string }> },
) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id, itemId } = await params;
	try {
		const { supabase } = await requireFeedAccess(id, userId, "viewer");
		const { data, error } = await supabase
			.from("pipeline_rss_items")
			.select(
				"id, guid, title, item_url, published_at, enclosure_url, enclosure_type, status, skip_reason, hosted_url, media_item_id, body_text",
			)
			.eq("feed_id", id)
			.eq("id", itemId)
			.maybeSingle();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		if (!data) return Response.json({ error: "Item not found" }, { status: 404 });
		return Response.json({
			item: {
				id: data.id,
				guid: data.guid,
				title: data.title,
				itemUrl: data.item_url,
				publishedAt: data.published_at,
				enclosureUrl: data.enclosure_url,
				enclosureType: data.enclosure_type,
				status: data.status,
				skipReason: data.skip_reason,
				hostedUrl: data.hosted_url,
				mediaItemId: data.media_item_id,
				bodyText: data.body_text ?? "",
			},
		});
	} catch (e) {
		return rssErrorResponse(e);
	}
}

/**
 * The tab or desktop app that read the feed copied this item's media into the
 * owner's storage and says where it went.
 */
export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string; itemId: string }> },
) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id, itemId } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const hostedUrl = storedMediaUrl(body.hostedUrl);
	if (!hostedUrl) return Response.json({ error: "hostedUrl is required" }, { status: 400 });
	try {
		const { supabase, feed } = await requireFeedEditor(id, userId);
		const saved = await saveCopiedFeedMedia(supabase, {
			feed,
			itemId,
			hostedUrl,
			contentType: typeof body.contentType === "string" ? body.contentType : null,
		});
		if (!saved) return Response.json({ error: "Item not found" }, { status: 404 });
		return Response.json({ ok: true });
	} catch (e) {
		return rssErrorResponse(e);
	}
}
