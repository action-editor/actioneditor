/**
 * Core posting for the review queue:
 * schedule a clip's posts, move them, cancel them. Posting now is
 * lib/pipeline/post.ts, which uses the same receipts and publishers.
 *
 * Nothing here names a vendor. Each account's row says which publisher holds
 * it (lib/posting/publishers.ts); core resolves what to say, records the
 * intent in publish_receipts, calls the publisher once per account so each
 * destination gets its own copy, and writes the outcome to the queue row.
 *
 * Scheduling is the publisher's: it is handed the time and fires the post
 * itself, so nothing depends on our cron and a post is never fired twice.
 *
 * Server only.
 */

import { trialReelRefusal } from "@/lib/posting/trial-reels";
import { postKindOf } from "./post-kind";
import type { SupabaseClient } from "@supabase/supabase-js";
import { pipelineRulesFromSettings } from "@/lib/clip/copy-context";
import { getServiceSupabase } from "@/lib/supabase/service";
import { loadPostingAccounts, type PostingAccount, rememberExternalAccountId } from "./accounts";
import { postingContext } from "./connections";
import { CANCELLABLE_STATUSES, LIVE_STATUSES, receiptIsPosted } from "./idempotency";
import { loadPublishSettings, type PublishSettings } from "./pipeline-settings";
import { ALL_PUBLISHERS, publisherFor as registryPublisherFor } from "./publishers";
import { allHaveClip, itemReceipts, markReceipt, nextQueueReceiptKey, openReceipt, type ReceiptRow, settleReceipt } from "./receipts";
import { type AccountOverride, resolvePost } from "./resolve-post";
import {
	normalizePlatform,
	type Publisher,
	type PublisherContext,
	type PublishOutcome,
	publisherSchedules,
	publisherSupports,
} from "./types";

/** What a test swaps: the database, the publishers present, and where the pipeline's posting settings come from. */
export interface PostingDeps {
	supabase?: SupabaseClient;
	publishers?: readonly Publisher[];
	loadSettings?: (supabase: SupabaseClient, item: { pipeline_id?: string | null }) => Promise<PublishSettings | null>;
}

function publisherIn(deps: PostingDeps | undefined, id: string | null | undefined): Publisher | null {
	return registryPublisherFor(id, process.env, deps?.publishers ?? ALL_PUBLISHERS);
}

// ─── Per-item lease ──────────────────────────────────────────────────────────
//
// Two devices editing the same scheduled item can sync at the same time;
// without serialization both would cancel-then-create and produce duplicate
// posts. A short compare-and-set lease on pipeline_queue.sync_lock_until
// (advisory locks can't be held across the HTTP round-trips this makes under
// pooled connections).

const SYNC_LEASE_TTL_MS = 120_000;
const SYNC_LEASE_MAX_WAIT_MS = 30_000;

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export async function acquireSyncLease(supabase: SupabaseClient, itemId: string): Promise<boolean> {
	const start = Date.now();
	for (;;) {
		const nowIso = new Date().toISOString();
		const untilIso = new Date(Date.now() + SYNC_LEASE_TTL_MS).toISOString();
		const { data } = await supabase
			.from("pipeline_queue")
			.update({ sync_lock_until: untilIso })
			.eq("id", itemId)
			.or(`sync_lock_until.is.null,sync_lock_until.lt.${nowIso}`)
			.select("id")
			.maybeSingle();
		if (data) return true;
		if (Date.now() - start > SYNC_LEASE_MAX_WAIT_MS) {
			console.warn(`[posting] Could not acquire the lease for ${itemId} within ${SYNC_LEASE_MAX_WAIT_MS}ms`);
			return false;
		}
		await sleep(1000);
	}
}

export async function releaseSyncLease(supabase: SupabaseClient, itemId: string): Promise<void> {
	try {
		await supabase.from("pipeline_queue").update({ sync_lock_until: null }).eq("id", itemId);
	} catch {
		/* best-effort; the TTL will free it otherwise */
	}
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface PipelineQueueItem {
	id: string;
	user_id: string;
	status: string;
	source_video_url: string;
	trimmed_video_url?: string;
	clip_title?: string;
	social_meta?: Record<string, unknown>;
	selected_account_ids?: string[];
	scheduled_for?: string;
	pipeline_id?: string;
}

/** One account's outcome, as kept in pipeline_queue.post_result.results. */
export interface AccountPostResult {
	accountId: string;
	platform: string;
	publisher?: string;
	ok: boolean;
	error?: string;
	postId?: string;
	/** The same id under the name older readers use. */
	ghlPostId?: string;
}

export interface ScheduleResult {
	/** The first receipt made (publish_receipts.id). */
	receiptId: string | null;
	postId?: string;
	error?: string;
	postedImmediately?: boolean;
	partial?: boolean;
	item?: { status: string; scheduled_for: string | null; error: string | null };
	/** The names callers used when HighLevel was the only publisher. */
	ghlScheduledPostId: string | null;
	ghlPostId?: string;
}

function result(fields: Omit<ScheduleResult, "ghlScheduledPostId" | "ghlPostId">): ScheduleResult {
	return { ...fields, ghlScheduledPostId: fields.receiptId, ghlPostId: fields.postId };
}

async function readQueueSnapshot(supabase: SupabaseClient, itemId: string): Promise<ScheduleResult["item"]> {
	const { data } = await supabase.from("pipeline_queue").select("status, scheduled_for, error").eq("id", itemId).maybeSingle();
	if (!data) return undefined;
	return {
		status: data.status as string,
		scheduled_for: (data.scheduled_for as string | null) ?? null,
		error: (data.error as string | null) ?? null,
	};
}

/** Pure: whether a time is too near (or missing, or unreadable) for a publisher to schedule. */
export function insideLeadTime(scheduledFor: string | null | undefined, minLeadMs: number, now = Date.now()): boolean {
	if (!scheduledFor) return true;
	const t = new Date(scheduledFor).getTime();
	if (Number.isNaN(t)) return true;
	return t <= now + minLeadMs;
}

/** What a publisher said, as a line for the queue row. */
export function outcomeError(outcome: PublishOutcome, label: string): string | undefined {
	if (outcome.state === "failed") return outcome.message;
	if (outcome.state === "unknown") {
		return `${label} did not answer, so it is not known whether this was posted. Check the account before posting again.`;
	}
	return undefined;
}

function asDeps(value: SupabaseClient | PostingDeps | undefined): PostingDeps {
	if (!value) return {};
	return typeof (value as SupabaseClient).from === "function" ? { supabase: value as SupabaseClient } : (value as PostingDeps);
}

// ─── Cancel ──────────────────────────────────────────────────────────────────

/**
 * What became of a post that was to be taken back. "cancelled": the publisher confirms it is gone (or never had
 * it) and the receipt is closed. "out": it went out before, so there is nothing to take back. "live": the
 * receipt stays open, as the post may still go out.
 */
export type CancelOutcome = "cancelled" | "out" | "live";

/** Take one post back. */
export async function cancelReceipt(
	supabase: SupabaseClient,
	receipt: ReceiptRow,
	ctx?: PublisherContext,
	deps?: PostingDeps,
): Promise<CancelOutcome> {
	if (receipt.externalPostId || receipt.externalRequestId) {
		const publisher = publisherIn(deps, receipt.publisher);
		if (!publisher) return "live";
		const context = ctx ?? postingContext(supabase, receipt.userId);
		// A publisher that reports status is asked first: a post that already
		// went out, or failed, has nothing left to cancel and is recorded as such.
		if (publisher.reportsStatus && publisher.status) {
			const seen = await publisher.status(receipt, context).catch((): PublishOutcome => ({ state: "unknown" }));
			if (seen.state === "published" || seen.state === "failed") {
				await settleReceipt(supabase, receipt.id, seen);
				return seen.state === "published" ? "out" : "cancelled";
			}
		} else if (receipt.status === "accepted" && receipt.scheduledFor && receiptIsPosted(receipt, publisher.reportsStatus)) {
			await markReceipt(supabase, receipt.id, { status: "published" });
			return "out";
		}
		const outcome = await publisher
			.cancel(receipt, context)
			.catch((err) => {
				console.error(`[posting] cancel failed for receipt ${receipt.id}:`, err);
				return "failed" as const;
			});
		if (outcome === "failed") return "live";
	}
	// Nothing was created at the publisher, or it is gone: close the row.
	return (await markReceipt(supabase, receipt.id, { status: "cancelled" })) ? "cancelled" : "live";
}

/** What became of a clip's posts. `heldBy` names the services that kept one (empty when the history could not be read). */
export interface CancelledPosts {
	cancelled: number;
	failed: number;
	heldBy: string[];
	/** The accounts a post was waiting for and no longer is. */
	takenBack: string[];
	/** The posts that may still go out. */
	held: HeldPost[];
}

export interface HeldPost {
	/** Null: its account was removed since, or the history could not be read. */
	connectionId: string | null;
	platform: string;
	label: string;
	scheduledFor: string | null;
}

/** Whether an account may still have a post of this clip out there: it must not get another. */
export function mayHavePost({ held, takenBack }: Pick<CancelledPosts, "held" | "takenBack">, accountId: string): boolean {
	return held.some((post) => post.connectionId === accountId || (!post.connectionId && !takenBack.includes(accountId)));
}

/** What a clip says of a post that stays, beside what became of its other accounts. */
export function heldPostResult(post: HeldPost): AccountPostResult {
	const error = `${post.label} did not take the earlier post back, so that one may still go out at its time.`;
	return { accountId: post.connectionId ?? "", platform: post.platform, ok: false, error };
}

/** Cancel a queue item's open posts without touching the queue row. */
async function cancelItemReceipts(
	supabase: SupabaseClient,
	queueId: string,
	userId: string,
	deps: PostingDeps,
	ctx: PublisherContext,
): Promise<CancelledPosts> {
	let rows: ReceiptRow[];
	try {
		rows = await itemReceipts(supabase, queueId, userId, CANCELLABLE_STATUSES);
	} catch {
		// Could not read the history: say so, so nothing is posted again blind.
		return { cancelled: 0, failed: 1, heldBy: [], takenBack: [], held: [{ connectionId: null, platform: "", label: "The posting service", scheduledFor: null }] };
	}
	let cancelled = 0;
	const held: HeldPost[] = [];
	const takenBack = new Set<string>();
	for (const row of rows) {
		const outcome = await cancelReceipt(supabase, row, ctx, deps);
		if (outcome === "cancelled") {
			cancelled++;
			if (row.connectionId && (row.externalPostId || row.externalRequestId) && LIVE_STATUSES.includes(row.status)) takenBack.add(row.connectionId);
		}
		if (outcome === "live") {
			const label = publisherIn(deps, row.publisher)?.label ?? row.publisher;
			held.push({ connectionId: row.connectionId, platform: row.platform ?? "", label, scheduledFor: row.scheduledFor });
		}
	}
	for (const { connectionId } of held) if (connectionId) takenBack.delete(connectionId);
	return { cancelled, failed: held.length, heldBy: [...new Set(held.map((post) => post.label))], takenBack: [...takenBack], held };
}

/**
 * Cancel every post a publisher may still hold for a queue item. Called when
 * an item is unscheduled, deleted, or about to be posted again. `failed > 0`
 * means a post is still live: the caller must not create another or delete
 * the item.
 */
export async function cancelQueueItemPosts(
	pipelineQueueItemId: string,
	userId: string,
	supabaseOrDeps?: SupabaseClient | PostingDeps,
): Promise<CancelledPosts> {
	const deps = asDeps(supabaseOrDeps);
	const supabase = deps.supabase ?? getServiceSupabase();
	const posts = await cancelItemReceipts(supabase, pipelineQueueItemId, userId, deps, postingContext(supabase, userId));
	const { cancelled, failed } = posts;
	if (cancelled === 0 && failed === 0) return posts;

	// Keep the queue pointers when a cancel failed: those posts are still live.
	if (failed === 0) {
		await supabase
			.from("pipeline_queue")
			.update({ ghl_scheduled_post_id: null, ghl_post_id: null, updated_at: new Date().toISOString() })
			.eq("id", pipelineQueueItemId);
	}
	console.log(`[posting] Cancel for ${pipelineQueueItemId}: ${cancelled} cancelled, ${failed} failed`);
	return posts;
}

/** A clip that stays because of a post nobody could take back names only the accounts that still have one. */
export async function leaveOutTakenBack(supabase: SupabaseClient, queueId: string, userId: string, takenBack: readonly string[]): Promise<void> {
	if (takenBack.length === 0) return;
	const { data: row } = await supabase.from("pipeline_queue").select("selected_account_ids").eq("id", queueId).eq("user_id", userId).maybeSingle();
	const ids = (row?.selected_account_ids as string[] | null) ?? [];
	const { error } = await supabase
		.from("pipeline_queue")
		.update({ selected_account_ids: ids.filter((id) => !takenBack.includes(id)), updated_at: new Date().toISOString() })
		.eq("id", queueId)
		.eq("user_id", userId);
	if (error) console.error(`[posting] ${queueId} still names accounts whose post was taken back:`, error.message);
}

// ─── Reschedule ──────────────────────────────────────────────────────────────

/**
 * Move a queue item's scheduled posts to a new time in place, where each
 * publisher can. `failed > 0` (a publisher that cannot edit, a time inside its
 * lead, a post that went out, a refusal) tells the caller to cancel and schedule again instead.
 */
export async function rescheduleQueueItem(
	pipelineQueueItemId: string,
	userId: string,
	newScheduledFor: string,
	deps: PostingDeps = {},
): Promise<{ rescheduled: number; failed: number }> {
	const supabase = deps.supabase ?? getServiceSupabase();
	let rows: ReceiptRow[];
	try {
		rows = await itemReceipts(supabase, pipelineQueueItemId, userId, CANCELLABLE_STATUSES);
	} catch {
		return { rescheduled: 0, failed: 1 };
	}
	if (rows.length === 0) return { rescheduled: 0, failed: 0 };

	const ctx = postingContext(supabase, userId);
	let rescheduled = 0;
	let failed = 0;
	for (const row of rows) {
		const publisher = publisherIn(deps, row.publisher);
		if (
			!publisher?.reschedule ||
			!publisher.scheduling.edit ||
			row.status !== "accepted" ||
			receiptIsPosted(row, publisher.reportsStatus) ||
			!row.externalPostId ||
			insideLeadTime(newScheduledFor, publisher.scheduling.minLeadMs)
		) {
			failed++;
			continue;
		}
		const outcome = await publisher.reschedule(row, newScheduledFor, ctx).catch(
			(err): PublishOutcome => ({ state: "failed", code: "provider", message: err instanceof Error ? err.message : "Reschedule failed" }),
		);
		if (outcome.state === "accepted" || outcome.state === "published") {
			await markReceipt(supabase, row.id, { scheduledFor: newScheduledFor, payload: outcome.payload });
			rescheduled++;
		} else {
			failed++;
		}
	}
	console.log(`[posting] Reschedule for ${pipelineQueueItemId}: ${rescheduled} moved, ${failed} failed`);
	return { rescheduled, failed };
}

// ─── Schedule ────────────────────────────────────────────────────────────────

interface Created {
	receiptId: string;
}

/** The time a clip shows for the posts it still has out there: the first of them to go. */
function timeOf(posts: ReadonlyArray<Pick<HeldPost, "scheduledFor">>): { scheduled_for?: string } {
	const [first] = posts.flatMap((post) => post.scheduledFor ?? []).sort((a, b) => Date.parse(a) - Date.parse(b));
	return first ? { scheduled_for: first } : {};
}

/**
 * When a queue item is scheduled, hand each account's post to its publisher
 * at once with the time set. One call per account, so each destination gets
 * its own description, hashtags and platform settings. A time inside a
 * publisher's lead is posted now.
 */
export async function scheduleQueueItem(item: PipelineQueueItem, deps: PostingDeps = {}): Promise<ScheduleResult> {
	if (!item.scheduled_for) return result({ receiptId: null, error: "No scheduled_for timestamp" });
	const accountIds = item.selected_account_ids || [];
	if (accountIds.length === 0) return result({ receiptId: null, error: "No accounts selected" });

	const supabase = deps.supabase ?? getServiceSupabase();

	// Serialize concurrent syncs for this item across devices.
	const leased = await acquireSyncLease(supabase, item.id);
	if (!leased) {
		return result({ receiptId: null, error: "Another schedule update is in progress for this clip. Try again in a moment." });
	}

	// Snapshot the row version so a concurrent change (the user cancelling the
	// item) is not clobbered when the result is written at the end.
	const { data: preSync } = await supabase.from("pipeline_queue").select("updated_at, status").eq("id", item.id).maybeSingle();
	const syncStartUpdatedAt = (preSync?.updated_at as string) || null;
	const createdThisAttempt: Created[] = [];
	let persisted = false;
	const ctx = postingContext(supabase, item.user_id);

	const undoCreated = async (): Promise<boolean> => {
		let stuck = false;
		if (createdThisAttempt.length === 0) return stuck;
		const rows = await itemReceipts(supabase, item.id, item.user_id, ["accepted", "published", "unknown"]).catch(() => [] as ReceiptRow[]);
		const mine = new Set(createdThisAttempt.map((c) => c.receiptId));
		for (const row of rows) {
			if (!mine.has(row.id)) continue;
			if ((await cancelReceipt(supabase, row, ctx, deps)) === "live") stuck = true;
		}
		return stuck;
	};

	try {
		/** The posts that are out there stay as they are: the clip says why, and shows their time, not the one asked for. */
		const keepSchedule = async (why: string, posts: Array<Pick<HeldPost, "scheduledFor">>): Promise<ScheduleResult> => {
			const error = `${why} The previous schedule is still in place.`;
			await supabase.from("pipeline_queue").update({ ...timeOf(posts), error, updated_at: new Date().toISOString() }).eq("id", item.id);
			return result({ receiptId: null, error, item: await readQueueSnapshot(supabase, item.id) });
		};

		// What the pipeline says about these accounts (privacy, post type), what every post must say, and
		// the accounts themselves. Read before an existing post is taken down: without them nothing is sent.
		let publishSettings: PublishSettings | null;
		let loaded: Awaited<ReturnType<typeof loadPostingAccounts>>;
		try {
			publishSettings = await (deps.loadSettings ?? loadPublishSettings)(supabase, item);
			loaded = await loadPostingAccounts(supabase, item.user_id, accountIds);
			if (loaded.error) throw new Error(`The clip's accounts could not be read, so nothing was sent (${loaded.error}).`);
		} catch (err) {
			const live = await itemReceipts(supabase, item.id, item.user_id, LIVE_STATUSES).catch(() => null);
			if (live?.length === 0) throw err;
			return await keepSchedule(err instanceof Error ? err.message : "Unknown sync error", live ?? []);
		}

		// Cancel the item's existing posts before creating new ones. An account whose post could not be
		// taken back keeps that one and gets no second copy; the others get their new post.
		// The queue row is left alone here: it is written once, at the end, against the snapshot.
		const earlier = await cancelItemReceipts(supabase, item.id, item.user_id, deps, ctx);
		const { held } = earlier;
		const isHeld = (accountId: string) => mayHavePost(earlier, accountId);
		const nothingReplaced = () => keepSchedule("Could not cancel the existing post, so a replacement was not created.", held);
		if (held.length > 0 && accountIds.every(isHeld)) return await nothingReplaced();

		if (loaded.accounts.length === 0) return result({ receiptId: null, error: "No connections found" });

		// Accounts something here can post to: the publisher is present and takes the platform.
		const postable = loaded.accounts.filter((account) => {
			const publisher = publisherIn(deps, account.publisher);
			return !!publisher && publisherSupports(publisher, normalizePlatform(account.platform), postKindOf(item));
		});
		if (postable.length === 0 && held.length > 0) return await nothingReplaced();
		if (postable.length === 0) {
			await supabase
				.from("pipeline_queue")
				.update({
					status: "approved",
					scheduled_for: null,
					error: null,
					ghl_scheduled_post_id: null,
					ghl_post_id: null,
					post_result: { skipped: "no auto-post platform" },
					updated_at: new Date().toISOString(),
				})
				.eq("id", item.id);
			return result({ receiptId: null, item: await readQueueSnapshot(supabase, item.id) });
		}

		// An account gets a clip once. What the cancel above found already out is not made again at a new time,
		// whoever asked for one: a page left open, an AI app, a change of the text. To post the video there again, it
		// is made a clip of its own (Duplicate, New post, queue_add_video).
		const out = await itemReceipts(supabase, item.id, item.user_id, ["published"]);
		const missing = postable.filter((account) => !allHaveClip(out, [account.connectionId]));
		if (missing.length === 0) {
			const last = out[out.length - 1];
			await supabase
				.from("pipeline_queue")
				.update({ status: "posted", scheduled_for: last.scheduledFor ?? last.updatedAt, error: null, updated_at: new Date().toISOString() })
				.eq("id", item.id);
			return result({
				receiptId: null,
				error: "This clip has already been posted to its accounts, so it was not posted again.",
				item: await readQueueSnapshot(supabase, item.id),
			});
		}
		if (missing.every((account) => isHeld(account.connectionId))) return await nothingReplaced();

		if (loaded.accounts.length < accountIds.length) {
			// Ids left behind by old mock data are dropped; anything else is logged.
			const MOCK_IDS = new Set(["s1", "s2", "p1", "p2"]);
			const foundIds = new Set(loaded.accounts.map((c) => c.connectionId));
			const missingIds = accountIds.filter((id) => !foundIds.has(id));
			const unknownIds = missingIds.filter((id) => !MOCK_IDS.has(id));
			if (unknownIds.length > 0) {
				console.warn(`[posting] ${unknownIds.length} account ids not found for user ${item.user_id}:`, unknownIds);
			}
			if (missingIds.some((id) => MOCK_IDS.has(id))) {
				await supabase
					.from("pipeline_queue")
					.update({ selected_account_ids: accountIds.filter((id) => !MOCK_IDS.has(id)), updated_at: new Date().toISOString() })
					.eq("id", item.id);
			}
		}

		const meta = (item.social_meta || {}) as Record<string, unknown>;
		const platformSettings = (meta.platform_settings || {}) as Record<string, Record<string, unknown>>;
		const perAccountOverrides = (meta.per_account || {}) as Record<string, AccountOverride>;
		const requiredTextRules = pipelineRulesFromSettings(publishSettings);

		let firstReceiptId: string | null = null;
		let firstPostId: string | undefined;
		let anyPostedImmediately = false;
		const allResults: AccountPostResult[] = held.map(heldPostResult);

		for (const account of missing) {
			const publisher = publisherIn(deps, account.publisher);
			if (!publisher || isHeld(account.connectionId)) continue;
			const fail = (error: string) =>
				allResults.push({ accountId: account.connectionId, platform: account.platform, publisher: publisher.id, ok: false, error });

			const post = resolvePost(item, account.platform, platformSettings, perAccountOverrides[account.connectionId], account.connectionId, {
				requiredTextRules,
				publishSettings,
				onReadded: (texts) =>
					console.log(`[posting] Required text put back for ${account.platform} account ${account.connectionId}:`, texts),
			});
			const isImmediate = insideLeadTime(item.scheduled_for, publisher.scheduling.minLeadMs);
			const scheduledFor = isImmediate ? null : item.scheduled_for;
			// A publisher that only posts now (PublisherScheduling.supported) is not handed a later time, nor sent it early.
			if (scheduledFor && !publisherSchedules(publisher)) {
				fail(`${publisher.label} cannot schedule a post. Post to this account now instead.`);
				continue;
			}
			const noTrial = trialReelRefusal(publisher, post);
			if (noTrial) {
				fail(noTrial);
				continue;
			}

			// Intent first: no record, no post.
			let receiptId: string | null = null;
			let idempotencyKey = "";
			try {
				idempotencyKey = await nextQueueReceiptKey(supabase, item.id, account.connectionId);
				receiptId = await openReceipt(supabase, {
					userId: item.user_id,
					queueId: item.id,
					account,
					source: "queue",
					idempotencyKey,
					scheduledFor,
				});
			} catch (err) {
				console.error("[posting] could not open a receipt:", err);
			}
			if (!receiptId) {
				fail("This post could not be recorded, so it was not sent. Try again.");
				continue;
			}
			if (!firstReceiptId) firstReceiptId = receiptId;

			const outcome = await publisher
				.publish({ idempotencyKey, account, post, scheduledFor }, ctx)
				.catch(
					(err): PublishOutcome => ({
						state: "failed",
						code: "provider",
						message: err instanceof Error ? err.message : `${publisher.label} call failed`,
					}),
				);
			await settleReceipt(supabase, receiptId, outcome);

			if (outcome.state === "accepted" || outcome.state === "published") {
				if (isImmediate) anyPostedImmediately = true;
				if (outcome.accountId) await rememberExternalAccountId(supabase, account, outcome.accountId);
				if (!firstPostId) firstPostId = outcome.externalPostId;
				createdThisAttempt.push({ receiptId });
				allResults.push({
					accountId: account.connectionId,
					platform: account.platform,
					publisher: publisher.id,
					ok: true,
					postId: outcome.externalPostId,
					ghlPostId: outcome.externalPostId,
				});
			} else {
				if (outcome.state === "unknown") createdThisAttempt.push({ receiptId });
				const error = outcomeError(outcome, publisher.label) ?? `${publisher.label} did not accept this post.`;
				console.error(`[posting] ${publisher.label} refused ${account.platform} for ${item.id}:`, error);
				fail(error);
			}
		}

		const succeeded = allResults.filter((r) => r.ok).length;
		const failed = allResults.filter((r) => !r.ok).length;
		console.log(`[posting] Schedule for ${item.id}: ${succeeded} accepted, ${failed} failed of ${allResults.length} accounts`);

		const failureText = allResults
			.filter((r) => !r.ok)
			.map((r) => (r.platform ? `${r.platform}: ${r.error}` : r.error))
			.join("; ");
		const totalFailure = allResults.length === 0 || succeeded === 0;
		const partial = succeeded > 0 && failed > 0;
		const postedImmediately = anyPostedImmediately && succeeded > 0;

		const pqUpdate: Record<string, unknown> = {
			updated_at: new Date().toISOString(),
			post_result: { results: allResults },
		};
		if (totalFailure && held.length > 0) {
			// The post that is still out there is all the clip has: it shows that one's time.
			Object.assign(pqUpdate, timeOf(held), { error: failureText });
		} else if (totalFailure) {
			// No publisher accepted the post. A pinned time would not publish.
			pqUpdate.status = "approved";
			pqUpdate.scheduled_for = null;
			pqUpdate.error = failureText || "The post was not accepted.";
			pqUpdate.ghl_scheduled_post_id = null;
			pqUpdate.ghl_post_id = null;
		} else {
			if (firstReceiptId) pqUpdate.ghl_scheduled_post_id = firstReceiptId;
			if (firstPostId) pqUpdate.ghl_post_id = firstPostId;
			if (postedImmediately) {
				pqUpdate.status = failed === 0 ? "posted" : "failed";
				pqUpdate.error = partial ? failureText : null;
			} else if (partial) {
				pqUpdate.error = failureText;
			} else {
				pqUpdate.error = null;
			}
		}

		// Optimistic write: only persist if the row has not changed since the
		// start (the user did not cancel or reschedule mid-sync). If it changed,
		// take back the posts this attempt created so they do not fire.
		let pqWrite = supabase.from("pipeline_queue").update(pqUpdate).eq("id", item.id);
		if (syncStartUpdatedAt) pqWrite = pqWrite.eq("updated_at", syncStartUpdatedAt);
		const { data: written } = await pqWrite.select("id").maybeSingle();
		if (written) persisted = true;
		if (!written && syncStartUpdatedAt) {
			console.warn(`[posting] pipeline_queue ${item.id} changed during sync: taking back the posts this attempt created`);
			await undoCreated();
			return result({
				receiptId: null,
				error: "The schedule changed while it was being sent, so this update was discarded.",
				item: await readQueueSnapshot(supabase, item.id),
			});
		}

		const error = totalFailure || partial ? failureText || "The post was not accepted." : undefined;
		return result({
			receiptId: totalFailure ? null : firstReceiptId,
			postId: totalFailure ? undefined : firstPostId,
			error,
			postedImmediately: postedImmediately || undefined,
			partial: partial || undefined,
			item: await readQueueSnapshot(supabase, item.id),
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : "Unknown sync error";
		console.error("[posting] schedule error:", msg);
		if (!persisted) {
			const stuck = await undoCreated();
			await supabase
				.from("pipeline_queue")
				.update(
					stuck
						? { error: msg, updated_at: new Date().toISOString() }
						: {
								status: "approved",
								scheduled_for: null,
								error: msg,
								ghl_scheduled_post_id: null,
								ghl_post_id: null,
								updated_at: new Date().toISOString(),
							},
				)
				.eq("id", item.id);
		}
		return result({ receiptId: null, error: msg, item: await readQueueSnapshot(supabase, item.id) });
	} finally {
		await releaseSyncLease(supabase, item.id);
	}
}

export type { PostingAccount };
