/**
 * lib/pipeline/post.ts — Shared "post this queue item now" logic.
 *
 * Extracted from app/api/pipeline-queue/post/route.ts so it can be driven by
 * both the HTTP route (cookie-authed UI) and the MCP queue.post_now tool
 * (API-key-authed). Given a resolved userId and queue item id, it atomically
 * claims the item, posts it to each selected social account through the
 * publisher that holds the account (lib/posting/publishers.ts), and records
 * the result on the queue row and in the post history (publish_receipts).
 */

import { trialReelRefusal } from "@/lib/posting/trial-reels";
import { pipelineRulesFromSettings } from "@/lib/clip/copy-context";
import { getServiceSupabase } from "@/lib/supabase/service";
import { loadPostingAccounts, rememberExternalAccountId } from "@/lib/posting/accounts";
import { postingContext } from "@/lib/posting/connections";
import { loadPublishSettings, type PublishSettings } from "@/lib/posting/pipeline-settings";
import { publisherFor } from "@/lib/posting/publishers";
import {
	acquireSyncLease,
	cancelQueueItemPosts,
	heldPostResult,
	mayHavePost,
	outcomeError,
	type PipelineQueueItem,
	releaseSyncLease,
} from "@/lib/posting/queue";
import { allHaveClip, itemReceipts, markReceipt, nextQueueReceiptKey, openReceipt, settleReceipt } from "@/lib/posting/receipts";
import { kindRefusal, postKindOf, postMediaUrl } from "@/lib/posting/post-kind";
import { type AccountOverride, resolvePost } from "@/lib/posting/resolve-post";
import { normalizePlatform, type PublishOutcome, publisherSupports } from "@/lib/posting/types";
import {
	planPostNowResume,
	POSTING_RECLAIM_MS,
	POST_NOW_UNKNOWN_ERROR,
	POST_NOW_UNRECORDED_ERROR,
	readPostNowProgress,
	type PostNowDone,
} from "@/lib/pipeline/post-progress";

export interface PostQueueItemResult {
	ok: boolean;
	status: "posted" | "failed";
	results: Array<{ accountId: string; ok: boolean; error?: string; publisher?: string; postId?: string; ghlPostId?: string }>;
}

export class PipelinePostError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "PipelinePostError";
		this.status = status;
	}
}

/**
 * Post an approved/scheduled pipeline_queue item immediately. Throws
 * PipelinePostError for not-found / already-posting (409) conditions.
 */
export async function postPipelineQueueItem(
	userId: string,
	id: string,
	supabase: ReturnType<typeof getServiceSupabase> = getServiceSupabase(),
): Promise<PostQueueItemResult> {
	const nowIso = new Date().toISOString();

	// Atomically claim: only if currently "approved" or "scheduled".
	let { data: item, error: claimErr } = await supabase
		.from("pipeline_queue")
		.update({ status: "posting", updated_at: nowIso })
		.eq("id", id)
		.eq("user_id", userId)
		.in("status", ["approved", "scheduled"])
		.select("*")
		.maybeSingle();

	if (claimErr) throw new PipelinePostError(claimErr.message, 500);

	// A crashed post leaves status "posting". Reclaim it only after 10 minutes
	// and only when the sync lease is free, so a slow in-flight post is not stolen.
	if (!item) {
		const staleBefore = new Date(Date.now() - POSTING_RECLAIM_MS).toISOString();
		const reclaimed = await supabase
			.from("pipeline_queue")
			.update({ status: "posting", updated_at: new Date().toISOString() })
			.eq("id", id)
			.eq("user_id", userId)
			.eq("status", "posting")
			.lt("updated_at", staleBefore)
			.or(`sync_lock_until.is.null,sync_lock_until.lt.${nowIso}`)
			.select("*")
			.maybeSingle();
		claimErr = reclaimed.error;
		item = reclaimed.data;
	}

	if (claimErr) throw new PipelinePostError(claimErr.message, 500);
	if (!item) {
		throw new PipelinePostError(
			"Item not found or already being posted",
			409,
		);
	}

	const scheduledFor = (item.scheduled_for as string | null) ?? null;
	const restoreStatus: "approved" | "scheduled" =
		scheduledFor && new Date(scheduledFor).getTime() > Date.now() ? "scheduled" : "approved";

	const restore = async (error: string) => {
		await supabase
			.from("pipeline_queue")
			.update({
				status: restoreStatus,
				error,
				updated_at: new Date().toISOString(),
			})
			.eq("id", id);
	};

	const accountIds = (item.selected_account_ids || []) as string[];
	const mediaUrl = postMediaUrl(item);
	const postKind = postKindOf(item);

	// What an earlier run that never finished already sent (a crash leaves the
	// row "posting" and it is reclaimed above). Those accounts are not sent to
	// again, and the one that was mid-request is reported, not posted to blind.
	const resume = planPostNowResume(accountIds, readPostNowProgress(item.post_result));

	// A past pin that a publisher already accepted for its accounts must not be published again. (One that an account
	// never got goes on: the accounts that have it are left out below.)
	if (scheduledFor && new Date(scheduledFor).getTime() <= Date.now()) {
		const accepted = await itemReceipts(supabase, id, userId, ["accepted", "published"]).catch(() => null);
		if (accepted === null) {
			const message = "Could not check whether this clip was already posted, so it was not posted again.";
			await restore(message);
			throw new PipelinePostError(message, 502);
		}
		if (allHaveClip(accepted, accountIds)) {
			await supabase
				.from("pipeline_queue")
				.update({ status: "posted", error: null, updated_at: new Date().toISOString() })
				.eq("id", id);
			throw new PipelinePostError(
				"This clip was already handed to the publisher and its scheduled time has passed.",
				409,
			);
		}
	}

	try {
		const { assertPipelineAvatarUniqueness } = await import("@/lib/avatar/post-ledger");
		await assertPipelineAvatarUniqueness({
			supabase,
			pipelineId: (item.pipeline_id as string | null) ?? null,
			outputUrl: String(mediaUrl ?? ""),
			accountIds,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : "Avatar uniqueness blocked this post";
		await restore(message);
		throw new PipelinePostError(message, 409);
	}

	// What the pipeline says about these accounts (privacy, post type) and what every post must say: without it nothing is sent.
	let publishSettings: PublishSettings | null;
	try {
		publishSettings = await loadPublishSettings(supabase, item as { pipeline_id?: string | null });
	} catch (err) {
		const message = err instanceof Error ? err.message : "Could not read the pipeline's settings";
		await restore(message);
		throw new PipelinePostError(message, 502);
	}

	const leased = await acquireSyncLease(supabase, id);
	if (!leased) {
		await restore("Another schedule update is in progress for this clip. Try again in a moment.");
		throw new PipelinePostError(
			"Another schedule update is in progress for this clip. Try again in a moment.",
			409,
		);
	}

	// A run that died mid-request left its receipt pending: nobody knows whether
	// that post went out. Mark it so, before the cancel below closes open rows.
	const stale = await itemReceipts(supabase, id, userId, ["pending"]).catch(() => []);
	for (const row of stale) {
		if (row.mode === "now") await markReceipt(supabase, row.id, { status: "unknown", lastError: POST_NOW_UNKNOWN_ERROR });
	}

	// Cancel any existing scheduled posts only after uniqueness and the lease.
	const earlierPosts = await cancelQueueItemPosts(id, userId, supabase);
	if (earlierPosts.held.length > 0 && accountIds.every((accountId) => mayHavePost(earlierPosts, accountId))) {
		const message = "Could not cancel the existing scheduled post, so this clip was not posted again.";
		await restore(message);
		await releaseSyncLease(supabase, id);
		throw new PipelinePostError(message, 502);
	}
	// An account gets a clip once: after a run in which another account failed, the ones that have it are not sent it again.
	const out = await itemReceipts(supabase, id, userId, ["published"]).catch(() => null);
	if (!out) {
		const message = "Could not check whether this clip was already posted, so it was not posted again.";
		await restore(message);
		await releaseSyncLease(supabase, id);
		throw new PipelinePostError(message, 502);
	}
	for (const { connectionId, externalPostId } of out) {
		if (!connectionId || !accountIds.includes(connectionId) || resume.alreadySent.has(connectionId)) continue;
		resume.alreadySent.set(connectionId, { accountId: connectionId, ...(externalPostId ? { ghlPostId: externalPostId } : {}) });
	}
	// An account whose earlier post stays gets no second one; the others are posted to.
	const results: PostQueueItemResult["results"] = earlierPosts.held.map(heldPostResult);
	const sent: PostNowDone[] = [...resume.alreadySent.values()];
	// Written before each request (the account about to be sent to) and after
	// each answer, so a run that dies in between leaves a record. It also moves
	// updated_at, which keeps a long run from being reclaimed as stale.
	const saveProgress = async (inFlight: string | null): Promise<boolean> => {
		const { error } = await supabase
			.from("pipeline_queue")
			.update({
				post_result: { results, post_now_progress: { done: sent, inFlight } },
				updated_at: new Date().toISOString(),
			})
			.eq("id", id)
			.eq("status", "posting");
		if (error) console.warn("[pipeline-post] could not save post progress:", error.message);
		return !error;
	};
	try {
		const queueItem: PipelineQueueItem = {
			id: item.id as string,
			user_id: item.user_id as string,
			status: "posting",
			source_video_url: item.source_video_url as string,
			trimmed_video_url: (item.trimmed_video_url as string | null) ?? undefined,
			clip_title: (item.clip_title as string | null) ?? undefined,
			social_meta: (item.social_meta || {}) as Record<string, unknown>,
			selected_account_ids: accountIds,
			pipeline_id: (item.pipeline_id as string | null) ?? undefined,
		};
		const meta = queueItem.social_meta || {};
		const platformSettings = (meta.platform_settings || {}) as Record<string, Record<string, unknown>>;
		const perAccountOverrides = (meta.per_account || {}) as Record<string, AccountOverride>;

		const loaded = await loadPostingAccounts(supabase, userId, accountIds);
		const byId = new Map(loaded.accounts.map((a) => [a.connectionId, a]));
		// The pipeline's required text: re-applied to what is posted, whatever was saved.
		const requiredTextRules = pipelineRulesFromSettings(publishSettings);
		const ctx = postingContext(supabase, userId);

		for (const accountId of accountIds) {
			const earlier = resume.alreadySent.get(accountId);
			if (earlier) {
				results.push({ accountId, ok: true, postId: earlier.ghlPostId, ghlPostId: earlier.ghlPostId });
				continue;
			}
			if (mayHavePost(earlierPosts, accountId)) continue;
			if (resume.unknown === accountId) {
				results.push({ accountId, ok: false, error: POST_NOW_UNKNOWN_ERROR });
				continue;
			}
			try {
				const account = byId.get(accountId);
				if (!account) {
					results.push({ accountId, ok: false, error: "This social account is no longer connected." });
					continue;
				}
				const publisher = publisherFor(account.publisher);
				if (!publisher) {
					results.push({ accountId, ok: false, error: "The service this account posts through is not available on this site." });
					continue;
				}
				if (!publisherSupports(publisher, normalizePlatform(account.platform))) {
					results.push({ accountId, ok: false, publisher: publisher.id, error: `${publisher.label} cannot post to this platform.` });
					continue;
				}
				if (!publisherSupports(publisher, normalizePlatform(account.platform), postKind)) {
					results.push({ accountId, ok: false, publisher: publisher.id, error: kindRefusal(postKind, account.platform) });
					continue;
				}
				const post = resolvePost(queueItem, account.platform, platformSettings, perAccountOverrides[accountId], accountId, {
					requiredTextRules,
					publishSettings,
					onReadded: (texts) => console.log(`[pipeline-post] Required text put back for account ${accountId}:`, texts),
				});
				const noTrial = trialReelRefusal(publisher, post);
				if (noTrial) {
					results.push({ accountId, ok: false, publisher: publisher.id, error: noTrial });
					continue;
				}

				if (!(await saveProgress(accountId))) {
					results.push({ accountId, ok: false, publisher: publisher.id, error: POST_NOW_UNRECORDED_ERROR });
					continue;
				}
				// Intent first: no record in the history, no post.
				const idempotencyKey = await nextQueueReceiptKey(supabase, id, accountId);
				const receiptId = await openReceipt(supabase, {
					userId,
					queueId: id,
					account,
					source: "queue",
					idempotencyKey,
					scheduledFor: null,
				});
				if (!receiptId) {
					results.push({ accountId, ok: false, publisher: publisher.id, error: POST_NOW_UNRECORDED_ERROR });
					await saveProgress(null);
					continue;
				}

				const outcome = await publisher
					.publish({ idempotencyKey, account, post, scheduledFor: null }, ctx)
					.catch(
						(err): PublishOutcome => ({
							state: "failed",
							code: "provider",
							message: err instanceof Error ? err.message : "Unknown error",
						}),
					);
				await settleReceipt(supabase, receiptId, outcome);

				if (outcome.state !== "accepted" && outcome.state !== "published") {
					results.push({
						accountId,
						ok: false,
						publisher: publisher.id,
						error: outcomeError(outcome, publisher.label) ?? `${publisher.label} did not accept this post.`,
					});
					await saveProgress(null);
					continue;
				}
				if (outcome.accountId) await rememberExternalAccountId(supabase, account, outcome.accountId);

				const postId = outcome.externalPostId;
				results.push({ accountId, ok: true, publisher: publisher.id, postId, ghlPostId: postId });
				sent.push(postId ? { accountId, ghlPostId: postId } : { accountId });
				await saveProgress(null);
			} catch (err) {
				const msg = err instanceof Error ? err.message : "Unknown error";
				results.push({ accountId, ok: false, error: msg });
			}
		}

		const allOk = results.length > 0 && results.every((r) => r.ok);
		const finalStatus: "posted" | "failed" = allOk ? "posted" : "failed";
		const errorMsg = allOk ? null : results.filter((r) => !r.ok).map((r) => r.error).join("; ");

		await supabase
			.from("pipeline_queue")
			.update({
				status: finalStatus,
				post_result: { results },
				error: errorMsg,
				updated_at: new Date().toISOString(),
			})
			.eq("id", id);

		if (allOk && mediaUrl) {
			try {
				const { recordAvatarQueuePosts } = await import("@/lib/avatar/post-ledger");
				await recordAvatarQueuePosts({
					supabase,
					pipelineId: (item.pipeline_id as string | null) ?? null,
					queueId: id,
					outputUrl: String(mediaUrl),
					sourceUrl: (item.source_video_url as string | null) ?? null,
					accountIds,
					okAccountIds: results.filter((r) => r.ok).map((r) => r.accountId),
				});
			} catch (err) {
				console.warn("[pipeline-post] avatar ledger failed:", err);
			}
		}

		return { ok: allOk, status: finalStatus, results };
	} finally {
		await releaseSyncLease(supabase, id);
	}
}
