/**
 * A resolved post as HighLevel's Social Planner wants it (v3 field names).
 * Pure: what to say was decided by core (lib/posting/resolve-post.ts); this
 * only names the fields. test/posting-highlevel-payload-golden.test.ts pins it.
 *
 * HighLevel's `tags` field takes tag ids, not hashtags, so hashtags travel in
 * the summary. Media objects need a full MIME type.
 */

import { fitTitle, titleLimitFor } from "@/lib/social/copy-text";
import { trialReelShare } from "@/lib/posting/trial-reels";
import type { ResolvedPost } from "@/lib/posting/types";

/** HighLevel refuses a scheduleDate in the past or only minutes ahead: inside this, the post goes out now. */
export const HIGHLEVEL_SCHEDULE_LEAD_MS = 5 * 60 * 1000;

export interface HighLevelPostPayload {
	accountIds: string[];
	summary: string;
	status?: string;
	media?: Array<{ type: string; url: string }>;
	scheduleDate?: string;
	type?: string; // "post" | "story" | "reel"
	facebookPostDetails?: Record<string, unknown>;
	instagramPostDetails?: Record<string, unknown>;
	youtubePostDetails?: Record<string, unknown>;
	linkedinPostDetails?: Record<string, unknown>;
	pinterestPostDetails?: Record<string, unknown>;
	gmbPostDetails?: Record<string, unknown>;
	tiktokPostDetails?: Record<string, unknown>;
	/** The HighLevel user the post is made as; without it v3 saves a draft. */
	userId?: string;
}

/** Pure: whether a time is too near (or missing, or unreadable) for HighLevel to schedule. */
export function highLevelPostsNow(scheduledFor: string | null | undefined, now = Date.now()): boolean {
	if (!scheduledFor) return true;
	const t = new Date(scheduledFor).getTime();
	if (Number.isNaN(t)) return true;
	return t <= now + HIGHLEVEL_SCHEDULE_LEAD_MS;
}

export function toHighLevelPayload(
	post: ResolvedPost,
	ghlAccountId: string,
	scheduledFor: string | null | undefined,
	now = Date.now(),
): HighLevelPostPayload {
	const payload: HighLevelPostPayload = {
		accountIds: [ghlAccountId],
		summary: post.caption,
		type: "post",
	};

	const media = post.media[0];
	if (media) payload.media = [{ type: media.mime, url: media.url }];

	if (scheduledFor && !highLevelPostsNow(scheduledFor, now)) {
		payload.scheduleDate = scheduledFor;
		payload.status = "scheduled";
	}

	const ps = post.options;
	switch (post.platform) {
		case "facebook":
			payload.type = (ps.type as string) || "post";
			payload.facebookPostDetails = { type: (ps.type as string) || "post" };
			break;
		case "instagram": {
			const trial = trialReelShare(ps);
			payload.type = (ps.type as string) || "post";
			payload.instagramPostDetails = {
				type: (ps.type as string) || "post",
				...(ps.showOnFeed != null ? { showOnFeed: ps.showOnFeed } : {}),
				...(ps.publishViaPushNotification ? { publishViaPushNotification: true, publisherNote: ps.publisherNote } : {}),
				...(trial ? { trialReel: { enabled: true, graduationStrategy: trial === "manual" ? "MANUAL" : "SS_PERFORMANCE" } } : {}),
			};
			break;
		}
		case "youtube":
			payload.type = "post";
			payload.youtubePostDetails = {
				type: (ps.type as string) === "short" ? "short" : "video",
				// Fitted to a complete sentence or clause, not cut mid-sentence.
				title: fitTitle(post.title, titleLimitFor("youtube")).text || post.title.slice(0, 100),
				privacyLevel: (ps.privacyLevel as string) || "public",
			};
			break;
		case "tiktok":
			payload.type = "reel"; // TikTok is always short-form
			payload.tiktokPostDetails = {
				privacyLevel: (ps.privacyLevel as string) || "PUBLIC_TO_EVERYONE",
				...(ps.enableComment != null ? { enableComment: ps.enableComment } : {}),
				...(ps.enableDuet != null ? { enableDuet: ps.enableDuet } : {}),
				...(ps.enableStitch != null ? { enableStitch: ps.enableStitch } : {}),
				...(ps.videoDisclosure
					? {
							videoDisclosure: true,
							promoteYourBrand: ps.promoteYourBrand || false,
							promoteOtherBrand: ps.promoteOtherBrand || false,
						}
					: {}),
			};
			break;
		case "linkedin":
			payload.linkedinPostDetails = {
				...(ps.postAsPdf ? { postAsPdf: true, pdfTitle: (ps.pdfTitle as string) || "" } : {}),
			};
			break;
		case "pinterest":
			payload.pinterestPostDetails = {
				title: fitTitle(post.title, titleLimitFor("pinterest")).text || post.title.slice(0, 100),
				...(ps.link ? { link: ps.link } : {}),
				// pinterestBoards (array of {accountId, boards[]}), not the deprecated boardIds.
				...(ps.boardId
					? { pinterestBoards: [{ accountId: ghlAccountId, boards: Array.isArray(ps.boardId) ? ps.boardId : [ps.boardId] }] }
					: {}),
			};
			break;
		case "google_business":
			payload.gmbPostDetails = {
				gmbEventType: (ps.gmbEventType as string) || (ps.topicType as string) || "STANDARD",
				...(ps.title ? { title: ps.title } : {}),
				...(ps.offerTitle ? { offerTitle: ps.offerTitle } : {}),
				...(ps.startDate ? { startDate: ps.startDate } : {}),
				...(ps.endDate ? { endDate: ps.endDate } : {}),
				...(ps.actionType && ps.actionType !== "none" ? { actionType: ps.actionType, url: ps.url } : {}),
				...(ps.couponCode ? { couponCode: ps.couponCode } : {}),
				...(ps.redeemOnlineUrl ? { redeemOnlineUrl: ps.redeemOnlineUrl } : {}),
				...(ps.termsConditions ? { termsConditions: ps.termsConditions } : {}),
			};
			break;
	}

	return payload;
}
