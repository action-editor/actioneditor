/**
 * Posting one thing to one account, now or at a time, outside the review
 * queue (the social board, the Social page's composer): the same core path as
 * the queue. The account's row names its
 * publisher, what to say is resolved by core, the intent is recorded in the
 * post history before the publisher is called, and the outcome after.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";
import { loadPostingAccounts, rememberExternalAccountId } from "./accounts";
import { postingContext } from "./connections";
import { directReceiptKey } from "./idempotency";
import { ALL_PUBLISHERS, publisherFor } from "./publishers";
import { openReceipt, type ReceiptSource, settleReceipt } from "./receipts";
import { type PostSourceItem, resolvePost } from "./resolve-post";
import { normalizePlatform, type Publisher, type PublishOutcome, publisherSchedules, publisherSupports } from "./types";

export interface DirectPostInput {
	userId: string;
	/** user_social_connections.id: must be the user's own. */
	connectionId: string;
	source: ReceiptSource;
	/** What to post, in the queue item's shape (media, title, social_meta). */
	item: PostSourceItem;
	/** One per press of the button: the same id is never posted twice. */
	intentId: string;
	/** When to post (ISO). Absent, or inside the publisher's lead time, posts now. */
	scheduledFor?: string | null;
}

export interface DirectPostResult {
	outcome: PublishOutcome;
	receiptId: string | null;
	publisher: string | null;
}

function failed(message: string, code: "not_configured" | "unsupported" | "provider" = "not_configured"): PublishOutcome {
	return { state: "failed", code, message };
}

export async function postToAccountNow(
	input: DirectPostInput,
	deps: { supabase?: SupabaseClient; publishers?: readonly Publisher[] } = {},
): Promise<DirectPostResult> {
	const supabase = deps.supabase ?? getServiceSupabase();
	const loaded = await loadPostingAccounts(supabase, input.userId, [input.connectionId]);
	const account = loaded.accounts[0];
	if (!account) return { outcome: failed(loaded.error || "No connected page for this channel"), receiptId: null, publisher: null };
	const publisher = publisherFor(account.publisher, process.env, deps.publishers ?? ALL_PUBLISHERS);
	if (!publisher) {
		return {
			outcome: failed("The service this account posts through is not available on this site."),
			receiptId: null,
			publisher: account.publisher,
		};
	}
	if (!publisherSupports(publisher, normalizePlatform(account.platform))) {
		return { outcome: failed(`${publisher.label} cannot post to this platform.`, "unsupported"), receiptId: null, publisher: publisher.id };
	}

	const post = resolvePost(input.item, account.platform, {}, undefined, account.connectionId);
	const scheduledFor =
		input.scheduledFor && Date.parse(input.scheduledFor) > Date.now() + publisher.scheduling.minLeadMs
			? new Date(input.scheduledFor).toISOString()
			: null;
	// A publisher that only posts now is not handed a later time, nor sent it early.
	if (scheduledFor && !publisherSchedules(publisher)) {
		return {
			outcome: failed(`${publisher.label} cannot schedule a post. Post to this account now instead.`, "unsupported"),
			receiptId: null,
			publisher: publisher.id,
		};
	}
	const idempotencyKey = directReceiptKey(input.intentId, account.connectionId);
	const receiptId = await openReceipt(supabase, {
		userId: input.userId,
		queueId: null,
		account,
		source: input.source,
		idempotencyKey,
		scheduledFor,
	});
	if (!receiptId) {
		return {
			outcome: failed("This post could not be recorded, so it was not sent. Try again.", "provider"),
			receiptId: null,
			publisher: publisher.id,
		};
	}
	const outcome = await publisher
		.publish({ idempotencyKey, account, post, scheduledFor }, postingContext(supabase, input.userId))
		.catch((err): PublishOutcome => ({ state: "failed", code: "provider", message: err instanceof Error ? err.message : "Post failed" }));
	await settleReceipt(supabase, receiptId, outcome);
	if ((outcome.state === "accepted" || outcome.state === "published") && outcome.accountId) {
		await rememberExternalAccountId(supabase, account, outcome.accountId);
	}
	return { outcome, receiptId, publisher: publisher.id };
}
