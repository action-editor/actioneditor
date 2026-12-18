import type { AppRequest } from "@/src/web/http";
import { deleteRssFeed, serializeFeed, updateRssFeed } from "@/lib/rss/feeds";
import { requireFeedEditor, getInternalUser, rssErrorResponse } from "@/lib/rss/http";
import { discoverFeed } from "@/lib/rss/poll";

export async function PATCH(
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
	try {
		const { supabase, feed } = await requireFeedEditor(id, userId);
		const wasPaused = !!feed.paused_at;
		const next = await updateRssFeed(supabase, feed, body);
		let check = null;
		let via = null;
		let error = null;
		if (wasPaused && body.paused === false) {
			const discovered = await discoverFeed(supabase, next, {
					waitForLocalMs: 12_000,
				countTowardDaily: false,
				catchUp: true,
			});
			check = discovered.result ?? null;
			via = discovered.via;
			error = discovered.error ?? null;
		}
		return Response.json({ feed: serializeFeed(next), check, via, error });
	} catch (e) {
		return rssErrorResponse(e);
	}
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		const { supabase, feed } = await requireFeedEditor(id, userId);
		await deleteRssFeed(supabase, feed);
		return Response.json({ ok: true });
	} catch (e) {
		return rssErrorResponse(e);
	}
}
