/**
 * An account's published posts from HighLevel's Social Planner (POST …/posts/list, under
 * socialplanner/post.readonly, which every linked location has granted). Each has its likes,
 * comments and shares; HighLevel gives no views. Server only.
 */
import { ghlFetchForPosting } from "@/lib/ghl";
import { count, idText, moment, webAddress, words } from "@/lib/posting/post-fields";
import type { AccountPost } from "@/lib/posting/types";

const WINDOW_MS = 180 * 86_400_000;

/** Pure: the posts in HighLevel's answer. */
export function highLevelPosts(body: unknown): AccountPost[] {
	const posts = (body as { results?: { posts?: unknown } } | null)?.results?.posts;
	return (Array.isArray(posts) ? posts : []).flatMap((p: Record<string, unknown> | null) => {
		const postId = idText(p?.postId) || idText(p?._id);
		if (!p || !postId || p.status !== "published") return [];
		const n = (p.insights ?? {}) as Record<string, unknown>;
		return [{ postId, url: webAddress(p.previewLink), text: words(p.summary), postedAt: moment(p.publishedAt) ?? moment(p.displayDate), views: null, likes: count(n.like), comments: count(n.comment), shares: count(n.share) }];
	});
}

/** `accountId` must be of an account already known to be the person's. */
export async function readHighLevelPosts(actAs: string, locationId: string, accountId: string, limit: number): Promise<AccountPost[]> {
	const now = Date.now();
	const res = await ghlFetchForPosting(actAs, locationId, `/social-media-posting/${encodeURIComponent(locationId)}/posts/list`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		// HighLevel refuses numbers here: both are text.
		body: JSON.stringify({ type: "published", accounts: accountId, skip: "0", limit: String(limit), fromDate: new Date(now - WINDOW_MS).toISOString(), toDate: new Date(now).toISOString(), includeUsers: "false" }),
	});
	if (!res.ok) throw new Error(`HighLevel answered ${res.status} for the posts`);
	return highLevelPosts(await res.json());
}
