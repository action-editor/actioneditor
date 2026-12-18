import type { AppRequest } from "@/src/web/http";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { createRssFeed, RssFeedError, serializeFeed } from "@/lib/rss/feeds";
import { getInternalUser, rssErrorResponse } from "@/lib/rss/http";
import { assertPublicHttpUrl } from "@/lib/rss/public-url";
import { discoverFeed, loadFeed } from "@/lib/rss/poll";
import { getServiceSupabase } from "@/lib/supabase/service";

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	if (!pipelineId) {
		return Response.json({ error: "pipelineId required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "viewer");
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
	const { data: feeds, error } = await supabase
		.from("pipeline_rss_feeds")
		.select("*")
		.eq("pipeline_id", pipelineId)
		.order("created_at", { ascending: true });
	if (error) return Response.json({ error: error.message }, { status: 500 });
	const ids = (feeds ?? []).map((f) => f.id as string);
	const pendingByFeed = new Map<string, number>();
	const totalByFeed = new Map<string, number>();
	if (ids.length > 0) {
		const { data: items } = await supabase
			.from("pipeline_rss_items")
			.select("feed_id, status")
			.in("feed_id", ids);
		for (const item of items ?? []) {
			const id = item.feed_id as string;
			totalByFeed.set(id, (totalByFeed.get(id) ?? 0) + 1);
			if (item.status === "pending") {
				pendingByFeed.set(id, (pendingByFeed.get(id) ?? 0) + 1);
			}
		}
	}
	return Response.json({
		feeds: (feeds ?? []).map((f) =>
			serializeFeed(f as Parameters<typeof serializeFeed>[0], {
				pendingCount: pendingByFeed.get(f.id as string) ?? 0,
				itemCount: totalByFeed.get(f.id as string) ?? 0,
			}),
		),
	});
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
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
		return Response.json({ error: "pipelineId and url are required" }, { status: 400 });
	}
	try {
		assertPublicHttpUrl(url);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : String(e) },
			{ status: 422 },
		);
	}
	const supabase = getServiceSupabase();
	try {
		const membership = await assertPipelineAccess(
			supabase,
			pipelineId,
			userId,
			"editor",
		);
		const feed = await createRssFeed(supabase, {
			pipelineId,
			userId: membership.ownerId,
			url,
			title: typeof body.title === "string" ? body.title : null,
			body,
		});
		const discovered = await discoverFeed(supabase, feed, {
			waitForLocalMs: 12_000,
			countTowardDaily: false,
			catchUp: true,
		});
		const latest = (await loadFeed(supabase, feed.id)) ?? feed;
		return Response.json(
			{
				feed: serializeFeed(latest),
				check: discovered.result ?? null,
				via: discovered.via,
				error: discovered.error ?? null,
			},
			{ status: 201 },
		);
	} catch (e) {
		if (e instanceof RssFeedError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return rssErrorResponse(e);
	}
}
