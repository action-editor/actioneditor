/**
 * The names the queue's callers used when HighLevel was the only publisher.
 *
 * Posting is core now (lib/posting): what to say, the post history
 * (publish_receipts) and the queue's rules, with each publisher as a plugin
 * (integrations/highlevel, integrations/upload-post). These exports keep the
 * old names working; new code imports from lib/posting.
 */

import { highLevelPostsNow, type HighLevelPostPayload, toHighLevelPayload } from "@/integrations/highlevel";
import {
	cancelQueueItemPosts,
	type PipelineQueueItem,
	rescheduleQueueItem,
	scheduleQueueItem,
	type ScheduleResult,
} from "@/lib/posting/queue";
import { resolvePost, type ResolvePostOptions } from "@/lib/posting/resolve-post";

export { fetchLiveGhlAccountMap, resolveGhlNativeUserId, resolveStoredGhlAccountId } from "@/integrations/highlevel";
export { acquireSyncLease, type PipelineQueueItem, releaseSyncLease } from "@/lib/posting/queue";

export type GhlPayloadOptions = ResolvePostOptions;
export type SyncScheduleResult = ScheduleResult;

/**
 * The Social Planner payload for ONE account: what to say is core's
 * (lib/posting/resolve-post.ts), the field names are HighLevel's
 * (integrations/highlevel). A time inside HighLevel's five-minute lead is
 * sent without a scheduleDate, so the post goes out now.
 */
export function buildGhlPayloadForAccount(
	item: PipelineQueueItem,
	ghlAccountId: string,
	platform: string,
	platformSettings: Record<string, Record<string, unknown>>,
	/** Per-account content override for this specific account (keyed by local connection id) */
	accountOverride?: { content?: string; hashtags?: string; settings?: Record<string, unknown> },
	/** Local social-connection id, used to look up an AI-aware per-account variant. */
	localAccountId?: string,
	opts?: GhlPayloadOptions,
): HighLevelPostPayload {
	const post = resolvePost(item, platform, platformSettings, accountOverride, localAccountId, opts);
	if (item.scheduled_for && highLevelPostsNow(item.scheduled_for)) {
		const deltaMin = ((new Date(item.scheduled_for).getTime() - Date.now()) / 60_000).toFixed(1);
		console.warn(`[posting] ${item.scheduled_for} is only ${deltaMin}min away (HighLevel needs more than 5): posting now instead`);
	}
	return toHighLevelPayload(post, ghlAccountId, item.scheduled_for);
}

/** Schedule a queue item's posts, whichever publisher holds each account. */
export function syncScheduleToGhl(item: PipelineQueueItem): Promise<SyncScheduleResult> {
	return scheduleQueueItem(item);
}

/** Move a queue item's scheduled posts in place. `failed > 0`: cancel and schedule again. */
export function rescheduleGhlPosts(
	pipelineQueueItemId: string,
	userId: string,
	newScheduledFor: string,
): Promise<{ rescheduled: number; failed: number }> {
	return rescheduleQueueItem(pipelineQueueItemId, userId, newScheduledFor);
}

/** Cancel every post a publisher may still hold for a queue item. */
export function cancelAllGhlPostsForItem(
	pipelineQueueItemId: string,
	userId: string,
): Promise<{ cancelled: number; failed: number }> {
	return cancelQueueItemPosts(pipelineQueueItemId, userId);
}
