import type { AppRequest } from "@/src/web/http";
import { requireFeedEditor, getInternalUser, rssErrorResponse } from "@/lib/rss/http";
import { discoverFeed } from "@/lib/rss/poll";

export async function POST(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		const { supabase, feed } = await requireFeedEditor(id, userId);
		if (feed.paused_at) {
			return Response.json({ error: "Feed is paused" }, { status: 409 });
		}
		const discovered = await discoverFeed(supabase, feed, {
			waitForLocalMs: 12_000,
			countTowardDaily: true,
		});
		if (discovered.error && !discovered.result) {
			const status = discovered.error.includes("paused")
				? 409
				: discovered.error.includes("Wait") || discovered.error.includes("Already")
					? 429
					: 502;
			return Response.json({ error: discovered.error, via: discovered.via }, { status });
		}
		return Response.json({
			ok: true,
			via: discovered.via,
			result: discovered.result ?? null,
		});
	} catch (e) {
		return rssErrorResponse(e);
	}
}
