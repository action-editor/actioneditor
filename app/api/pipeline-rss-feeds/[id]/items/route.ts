import type { AppRequest } from "@/src/web/http";
import { requireFeedAccess, getInternalUser, rssErrorResponse } from "@/lib/rss/http";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		const { supabase } = await requireFeedAccess(id, userId, "viewer");
		const { data, error } = await supabase
			.from("pipeline_rss_items")
			.select(
				"id, guid, title, item_url, published_at, enclosure_url, enclosure_type, status, skip_reason, hosted_url, media_item_id, body_text",
			)
			.eq("feed_id", id)
			.order("published_at", { ascending: false, nullsFirst: false })
			.limit(200);
		if (error) return Response.json({ error: error.message }, { status: 500 });
		return Response.json({
			items: (data ?? []).map((row) => ({
				id: row.id,
				guid: row.guid,
				title: row.title,
				itemUrl: row.item_url,
				publishedAt: row.published_at,
				enclosureUrl: row.enclosure_url,
				enclosureType: row.enclosure_type,
				status: row.status,
				skipReason: row.skip_reason,
				hostedUrl: row.hosted_url,
				mediaItemId: row.media_item_id,
				hasText:
					(typeof row.body_text === "string" && row.body_text.trim().length > 0) ||
					(typeof row.title === "string" && row.title.trim().length > 0),
				bodyPreview:
					typeof row.body_text === "string"
						? row.body_text.slice(0, 280)
						: "",
			})),
		});
	} catch (e) {
		return rssErrorResponse(e);
	}
}
