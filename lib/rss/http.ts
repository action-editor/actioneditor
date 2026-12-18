import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import { RssFeedError } from "./feeds";
import type { RssFeedRow } from "./types";

export async function getInternalUser(): Promise<string | null> {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

export async function requireFeedAccess(
	feedId: string,
	userId: string,
	role: "viewer" | "editor" = "editor",
) {
	const supabase = getServiceSupabase();
	const { data: feed, error } = await supabase
		.from("pipeline_rss_feeds")
		.select("*")
		.eq("id", feedId)
		.maybeSingle();
	if (error) throw new RssFeedError(error.message, 500);
	if (!feed) throw new RssFeedError("Feed not found", 404);
	const row = feed as RssFeedRow;
	try {
		const membership = await assertPipelineAccess(
			supabase,
			row.pipeline_id,
			userId,
			role,
		);
		return {
			supabase,
			feed: row,
			membership,
		};
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			throw new RssFeedError(e.message, e.status);
		}
		throw e;
	}
}

export async function requireFeedEditor(feedId: string, userId: string) {
	return requireFeedAccess(feedId, userId, "editor");
}

export function rssErrorResponse(e: unknown): Response {
	if (e instanceof RssFeedError) {
		return Response.json({ error: e.message }, { status: e.status });
	}
	if (e instanceof PipelineAccessError) {
		return Response.json({ error: e.message }, { status: e.status });
	}
	const message = e instanceof Error ? e.message : String(e);
	return Response.json({ error: message }, { status: 500 });
}
