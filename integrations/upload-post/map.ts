/**
 * Upload-Post's field names and answers (docs.upload-post.com, read
 * 2026-12-01). Pure: what to say was decided by core
 * (lib/posting/resolve-post.ts); this names the fields and reads the replies.
 * test/posting-upload-post.test.ts pins it.
 *
 * Upload-Post addresses an account by profile and platform: one account per
 * platform per profile. Our external account id is "<profile>:<platform>".
 */

import { trialReelShare } from "@/lib/posting/trial-reels";
import type { ExternalAccount, PlatformSupport, PublishErrorCode, PublishOutcome, ResolvedPost } from "@/lib/posting/types";

export const UPLOAD_POST_API_BASE = "https://api.upload-post.com/api";

/**
 * The platforms Upload-Post posts to, what each takes and its cap per account
 * in 24 hours (docs.upload-post.com, read 2026-12-16). The one list: the
 * publisher, the accounts import and the field mapping all read it.
 *
 * Reddit is left out on purpose: Upload-Post lists it and answers every post
 * with 503 `reddit_unavailable`. WhatsApp and Twitch are not for posting.
 */
export const UPLOAD_POST_SUPPORT: readonly PlatformSupport[] = [
	{ platform: "tiktok", kinds: ["video", "image"], dailyCap: 15, aiDisclosure: true },
	{ platform: "instagram", kinds: ["video", "image", "story"], dailyCap: 50, aiDisclosure: true, trialReels: true },
	{ platform: "youtube", kinds: ["video"], titleMax: 100, dailyCap: 30, aiDisclosure: true },
	{ platform: "facebook", kinds: ["video", "image", "text", "story"], dailyCap: 25 },
	{ platform: "linkedin", kinds: ["video", "image", "text"], dailyCap: 150 },
	{ platform: "x", kinds: ["video", "image", "text"], dailyCap: 10 },
	{ platform: "threads", kinds: ["video", "image", "text"], dailyCap: 50 },
	{ platform: "pinterest", kinds: ["video", "image"], titleMax: 100, dailyCap: 20 },
	{ platform: "bluesky", kinds: ["video", "image", "text"], dailyCap: 50 },
	{ platform: "google_business", kinds: ["video", "image", "text"] },
	{ platform: "discord", kinds: ["video", "image", "text"], dailyCap: 25 },
	{ platform: "telegram", kinds: ["video", "image", "text"], dailyCap: 25 },
	{ platform: "mastodon", kinds: ["video", "image", "text"], dailyCap: 50 },
	{ platform: "wordpress", kinds: ["video", "image", "text"], titleMax: 200, dailyCap: 25 },
	{ platform: "lemmy", kinds: ["image", "text"], titleMax: 200, dailyCap: 25 },
	{ platform: "slack", kinds: ["text"], dailyCap: 25 },
	{ platform: "nostr", kinds: ["text"], dailyCap: 50 },
	{ platform: "devto", kinds: ["text"], titleMax: 128, dailyCap: 25 },
	{ platform: "hashnode", kinds: ["text"], titleMax: 250, dailyCap: 25 },
	{ platform: "whop", kinds: ["text"], titleMax: 200, dailyCap: 25 },
	{ platform: "listmonk", kinds: ["text"], titleMax: 500, dailyCap: 25 },
];

/** Platform ids we store. */
export const UPLOAD_POST_PLATFORMS: readonly string[] = UPLOAD_POST_SUPPORT.map((p) => p.platform);

/**
 * Where a post has a title of its own beside the body: the field that carries
 * it, and the longest it takes. The body goes in `title`, as everywhere else.
 */
const TITLE_FIELDS: Record<string, { field: string; max: number }> = {
	wordpress: { field: "wordpress_title", max: 200 },
	lemmy: { field: "lemmy_title", max: 200 },
	devto: { field: "devto_title", max: 128 },
	hashnode: { field: "hashnode_title", max: 250 },
	whop: { field: "whop_title", max: 200 },
	listmonk: { field: "listmonk_title", max: 500 },
};

export type UploadPostEndpoint = "/upload" | "/upload_photos" | "/upload_text";

/** Pure: which upload a post is. */
export function uploadPostEndpoint(post: ResolvedPost): UploadPostEndpoint {
	const media = post.media[0];
	if (!media) return "/upload_text";
	return media.kind === "image" ? "/upload_photos" : "/upload";
}

/** Pure: the account id we store for a profile's platform, and back. */
export function uploadPostAccountId(profile: string, platform: string): string {
	return `${profile}:${platform}`;
}

export function uploadPostProfileOf(account: { externalWorkspaceId: string | null; externalAccountId: string }): string {
	if (account.externalWorkspaceId) return account.externalWorkspaceId;
	const i = account.externalAccountId.lastIndexOf(":");
	return i > 0 ? account.externalAccountId.slice(0, i) : account.externalAccountId;
}

const TIKTOK_PRIVACY = new Set(["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]);
const YOUTUBE_PRIVACY = new Set(["public", "unlisted", "private"]);

/**
 * Pure: the multipart fields of one post to one platform, in order. A list of
 * pairs, since `platform[]`, `photos[]` and `tags[]` repeat. Returns an error
 * when the platform needs something the post does not have.
 */
export function toUploadPostFields(
	post: ResolvedPost,
	profile: string,
	scheduledFor: string | null,
): { fields: Array<[string, string]> } | { error: string } {
	const platform = post.platform;
	const ps = post.options;
	const endpoint = uploadPostEndpoint(post);
	const kind = endpoint === "/upload" ? "video" : endpoint === "/upload_photos" ? "image" : "text";
	const support = UPLOAD_POST_SUPPORT.find((p) => p.platform === platform);
	if (!support?.kinds.includes(kind)) {
		return { error: `Upload-Post cannot post ${kind === "text" ? "text on its own" : kind === "image" ? "pictures" : "videos"} to this platform.` };
	}
	const fields: Array<[string, string]> = [
		["user", profile],
		["platform[]", platform],
	];
	const add = (name: string, value: unknown) => {
		if (value === undefined || value === null || value === "") return;
		fields.push([name, typeof value === "boolean" ? String(value) : String(value)]);
	};

	if (endpoint === "/upload") add("video", post.media[0].url);
	if (endpoint === "/upload_photos") for (const m of post.media) add("photos[]", m.url);

	// `title` is the caption everywhere except where a platform has a real title.
	if (platform === "youtube") {
		add("title", post.title.slice(0, 100));
		add("description", post.caption);
		const privacy = String(ps.privacyLevel ?? ps.privacyStatus ?? "public").toLowerCase();
		// Not taken for "public": someone meant to limit who sees it.
		if (!YOUTUBE_PRIVACY.has(privacy)) return { error: `This account's privacy is set to "${privacy}", which YouTube does not have. Choose Public, Unlisted or Private and post again.` };
		add("privacyStatus", privacy);
		for (const tag of post.hashtags) add("tags[]", tag.replace(/^#/, ""));
		if (post.aiGenerated) add("containsSyntheticMedia", true);
		const category = Number(ps.categoryId);
		if (Number.isInteger(category) && category > 0) add("categoryId", category);
		// Unset leaves it to YouTube, which guesses the spoken language.
		add("defaultLanguage", languageTag(ps.defaultLanguage));
		add("defaultAudioLanguage", languageTag(ps.defaultAudioLanguage));
	} else if (platform === "pinterest") {
		const board = Array.isArray(ps.boardId) ? ps.boardId[0] : ps.boardId;
		if (!board) return { error: "Choose a Pinterest board for this account before posting." };
		add("title", post.title.slice(0, 100));
		add("pinterest_description", post.caption);
		add("pinterest_board_id", board);
		add("pinterest_link", ps.link);
	} else {
		add("title", post.caption);
	}

	if (platform === "tiktok") {
		const privacy = String(ps.privacyLevel ?? "");
		if (TIKTOK_PRIVACY.has(privacy)) add("privacy_level", privacy);
		if (ps.enableComment === false) add("disable_comment", true);
		if (ps.enableDuet === false) add("disable_duet", true);
		if (ps.enableStitch === false) add("disable_stitch", true);
		if (ps.videoDisclosure) {
			if (ps.promoteYourBrand) add("brand_organic_toggle", true);
			if (ps.promoteOtherBrand) add("brand_content_toggle", true);
		}
		if (post.aiGenerated) add("is_aigc", true);
	}
	if (platform === "instagram") {
		const type = String(ps.type ?? "").toLowerCase();
		if (type === "story") add("media_type", "STORIES");
		else if (endpoint === "/upload") add("media_type", "REELS");
		const trial = endpoint === "/upload" ? trialReelShare(ps) : null;
		if (trial) add("share_mode", trial === "manual" ? "TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS" : "TRIAL_REELS_SHARE_TO_FOLLOWERS_IF_LIKED");
		else if (ps.showOnFeed === false) add("share_to_feed", false);
		if (post.aiGenerated) add("is_ai_generated", true);
	}
	if (platform === "facebook") {
		add("facebook_page_id", ps.pageId);
		const type = String(ps.type ?? "").toLowerCase();
		if (endpoint === "/upload" && (type === "story" || type === "reel")) {
			add("facebook_media_type", type === "story" ? "STORIES" : "REELS");
		}
	}
	if (platform === "linkedin") add("target_linkedin_page_id", ps.pageId);
	const titled = TITLE_FIELDS[platform];
	if (titled) add(titled.field, post.title.slice(0, titled.max));
	// Upload-Post stops at 20 MB unless told otherwise; the Discord server's own limit still applies.
	if (platform === "discord" && endpoint === "/upload") add("discord_max_file_mb", 500);
	// Telegram captions end at 1,024 characters: the rest follows as a reply instead of the post being refused.
	if (platform === "telegram" && endpoint !== "/upload_text") add("telegram_caption_overflow", "split");
	if (platform === "devto") {
		const tags = post.hashtags.map((t) => t.replace(/^#/, "")).filter((t) => /^[A-Za-z0-9]{1,30}$/.test(t));
		add("devto_tags", tags.slice(0, 4).join(","));
	}

	if (scheduledFor) {
		add("scheduled_date", scheduledFor);
		add("timezone", "UTC");
	} else if (endpoint !== "/upload_text") {
		// Answer at once with a request id; the outcome is read from /uploadposts/status.
		add("async_upload", true);
	}
	return { fields };
}

/** Pure: a well-formed BCP-47 tag as given (e.g. "es-419"), or undefined. */
export function languageTag(v: unknown): string | undefined {
	if (typeof v !== "string" || !v.trim()) return undefined;
	try {
		Intl.getCanonicalLocales(v.trim());
		return v.trim();
	} catch {
		return undefined;
	}
}

function str(v: unknown): string {
	return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

/** Pure: the connected social accounts in a reply from GET /uploadposts/users. */
export function parseUploadPostAccounts(reply: unknown): ExternalAccount[] {
	const profiles = (reply as { profiles?: unknown } | null)?.profiles;
	if (!Array.isArray(profiles)) return [];
	const out: ExternalAccount[] = [];
	for (const p of profiles) {
		const profile = str((p as Record<string, unknown>)?.username);
		const accounts = (p as Record<string, unknown>)?.social_accounts;
		if (!profile || !accounts || typeof accounts !== "object") continue;
		for (const [platform, raw] of Object.entries(accounts as Record<string, unknown>)) {
			// Not connected is "", null or absent. An account connected with a webhook or a key
			// (Discord, Telegram, Slack…) may be only its name.
			const named = typeof raw === "string" ? raw.trim() : "";
			if (!named && (!raw || typeof raw !== "object")) continue;
			const a = (named ? { username: named, handle: named } : raw) as Record<string, unknown>;
			const handle = str(a.handle) || str(a.display_name) || str(a.username);
			out.push({
				platform,
				externalAccountId: uploadPostAccountId(profile, platform),
				externalWorkspaceId: profile,
				displayName: handle || `${platform} account`,
				avatarUrl: str(a.social_images) || null,
				originId: str(a.username) || uploadPostAccountId(profile, platform),
				needsReconnect: a.reauth_required === true,
			});
		}
	}
	return out;
}

/** Pure: what a refused request means to core. Branches on status and error_code, never on message text alone. */
export function uploadPostErrorCode(status: number, body: unknown): PublishErrorCode {
	const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	const code = str(b.error_code).toLowerCase();
	if (status === 401) return "needs_reconnect";
	if (status === 429) {
		if (b.cap !== undefined || Array.isArray(b.violations)) return "daily_cap";
		if (b.usage !== undefined || code === "scheduled_posts_limit") return "plan";
		return "rate_limited";
	}
	if (status === 403) return code === "api_key_ip_not_allowed" ? "not_configured" : "plan";
	if (code === "profile_not_found" || code === "profile_platform_mapping_invalid" || b.invalid_platforms !== undefined) {
		return "needs_reconnect";
	}
	return "provider";
}

export function uploadPostMessage(body: unknown, fallback: string): string {
	const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	return (str(b.message) || str(b.error) || fallback).slice(0, 500);
}

/** Pure: the outcome of a create, from its HTTP status and body. */
export function uploadPostCreateOutcome(status: number, body: unknown, platform: string, payload: unknown): PublishOutcome {
	const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	if (status === 409 && str(b.error_code || b.code).toUpperCase() === "IDEMPOTENCY_KEY_IN_USE") {
		return { state: "unknown", message: "Upload-Post is already handling this post.", payload };
	}
	if (status < 200 || status >= 300 || b.success === false) {
		return {
			state: "failed",
			code: uploadPostErrorCode(status, body),
			message: uploadPostMessage(body, `Upload-Post answered ${status}`),
			payload,
			response: body,
		};
	}
	// Scheduled: 202 with a job id.
	if (str(b.job_id)) return { state: "accepted", externalPostId: str(b.job_id), payload, response: body };
	// Background upload: a request id to ask about later.
	if (str(b.request_id) && !b.results) return { state: "accepted", requestId: str(b.request_id), payload, response: body };
	// Answered in full: one result per platform. `success: true` at the top does not mean the platform took it.
	const result = (b.results as Record<string, unknown> | undefined)?.[platform] as Record<string, unknown> | undefined;
	if (!result) return { state: "unknown", message: "Upload-Post did not say what happened on this platform.", payload };
	if (result.success === true) {
		return {
			state: "published",
			externalPostId: str(result.post_id) || str(result.publish_id) || undefined,
			postUrl: str(result.url) || undefined,
			payload,
			response: body,
		};
	}
	return {
		state: "failed",
		code: uploadPostErrorCode(200, result),
		message: uploadPostMessage(result, "Upload-Post could not post to this platform."),
		payload,
		response: body,
	};
}

const WAITING = new Set(["pending", "queued", "processing", "in_progress", "retryable"]);

/**
 * Pure: the outcome a status reply reports for one platform. "accepted" means
 * still waiting; "unknown" means Upload-Post has no record of it.
 */
export function uploadPostStatusOutcome(status: number, body: unknown, platform: string, scheduledInFuture: boolean): PublishOutcome {
	const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	const top = str(b.status).toLowerCase();
	if (status === 404 || top === "not_found") {
		// A scheduled job that has not fired yet has nothing to report.
		return scheduledInFuture ? { state: "accepted" } : { state: "unknown", message: "Upload-Post has no record of this post." };
	}
	if (status < 200 || status >= 300) return { state: "unknown", message: uploadPostMessage(body, `Upload-Post answered ${status}`) };
	const results = Array.isArray(b.results) ? (b.results as Array<Record<string, unknown>>) : [];
	const mine = results.find((r) => str(r.platform).toLowerCase() === platform);
	if (mine) {
		const state = str(mine.status).toLowerCase();
		if (mine.success === true) {
			return {
				state: "published",
				externalPostId: undefined,
				postUrl: str(mine.post_url) || undefined,
				response: body,
			};
		}
		if (!WAITING.has(state) && (mine.success === false || state === "failed" || state === "skipped")) {
			return {
				state: "failed",
				code: uploadPostErrorCode(200, mine),
				message: uploadPostMessage(mine, "Upload-Post could not post to this platform."),
				response: body,
			};
		}
	}
	if (top === "failed") {
		return { state: "failed", code: "provider", message: uploadPostMessage(b, "Upload-Post reported this post as failed."), response: body };
	}
	return { state: "accepted" };
}

/**
 * Pure: the line the post history shows for a payload this plugin stored on a
 * receipt (`{ endpoint, fields }`, the fields as [name, value] pairs): the
 * description, or the title when there is none.
 */
export function uploadPostSummary(payload: unknown): string {
	if (!payload || typeof payload !== "object") return "";
	const fields = (payload as { fields?: unknown }).fields;
	if (!Array.isArray(fields)) return "";
	const pick = (name: string) => {
		const hit = fields.find((f) => Array.isArray(f) && f[0] === name) as [string, unknown] | undefined;
		return typeof hit?.[1] === "string" ? hit[1] : "";
	};
	return pick("description") || pick("title");
}
