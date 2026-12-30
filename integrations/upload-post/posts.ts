/**
 * An account's posts from Upload-Post: the list (GET /uploadposts/media), then each post's numbers
 * (GET /uploadposts/post-analytics, 100 requests in 5 minutes). Both cover posts made elsewhere.
 * Server only.
 */
import { count, idText, moment, webAddress, words } from "@/lib/posting/post-fields";
import type { AccountPost, FetchLike } from "@/lib/posting/types";
import { uploadPostCall } from "./api";

const AT_ONCE = 5;
/** Posts of one account in one reading: each one's numbers are a request of their own, out of those 100. */
const MOST = 16;

/** Pure: the posts in the list, without numbers. */
export function uploadPostMedia(body: unknown): AccountPost[] {
	const media = (body as { media?: unknown } | null)?.media;
	return (Array.isArray(media) ? media : []).flatMap((m: Record<string, unknown> | null) => {
		// Bluesky's `id` is not the one its numbers are asked by.
		const postId = idText(m?.post_id) || idText(m?.id);
		return m && postId ? [{ postId, url: webAddress(m.permalink), text: words(m.caption), postedAt: moment(m.timestamp), views: null, likes: null, comments: null, shares: null }] : [];
	});
}

/** Pure: a post with the numbers in its analytics. Each platform names them its own way. */
export function withUploadPostNumbers(post: AccountPost, platform: string, body: unknown): AccountPost {
	const n = (body as { platforms?: Record<string, { post_metrics?: Record<string, unknown> | null } | undefined> } | null)?.platforms?.[platform]?.post_metrics;
	if (!n) return post;
	return { ...post, views: count(n.views, n.impressions), likes: count(n.likes, n.reactions), comments: count(n.comments, n.replies), shares: count(n.shares, n.shares_count, n.reposts) };
}

export async function readUploadPostPosts(apiKey: string, profile: string, platform: string, asked: number, fetchImpl?: FetchLike): Promise<AccountPost[]> {
	const limit = Math.min(asked, MOST);
	const list = await uploadPostCall(apiKey, "/uploadposts/media", { query: { platform, user: profile, limit: String(limit) } }, fetchImpl);
	if (list.status !== 200) throw new Error(`Upload-Post answered ${list.status} for the posts`);
	const posts = uploadPostMedia(list.body).slice(0, limit);
	const out: AccountPost[] = [];
	for (let i = 0; i < posts.length; i += AT_ONCE) {
		out.push(
			...(await Promise.all(
				posts.slice(i, i + AT_ONCE).map(async (post) => {
					// A post whose numbers cannot be read is still one of theirs.
					const got = await uploadPostCall(apiKey, "/uploadposts/post-analytics", { query: { platform_post_id: post.postId, platform, user: profile } }, fetchImpl).catch(() => null);
					return got?.status === 200 ? withUploadPostNumbers(post, platform, got.body) : post;
				}),
			)),
		);
	}
	return out;
}
