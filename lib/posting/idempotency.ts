/**
 * Pure rules for the post history (publish_receipts): the key that makes one
 * intent one row, and how a publisher's answer becomes a status.
 */

import type { PublishOutcome, ReceiptStatus } from "./types";

/**
 * One intent to put a queue item on an account. The generation goes up each
 * time the item's post on that account is made again (after a cancel, a
 * failure, or a reschedule that had to recreate), so a new attempt is a new
 * row and two racers at the same generation collide on the unique key.
 */
export function queueReceiptKey(queueId: string, connectionId: string, generation: number): string {
	return `${queueId}:${connectionId}:${generation}`;
}

/** A post with no queue row. The caller supplies `intentId`, so a double click is one post. */
export function directReceiptKey(intentId: string, connectionId: string): string {
	return `direct:${intentId}:${connectionId}`;
}

/** What a publisher's answer means for the receipt. */
export function receiptStatusFor(outcome: PublishOutcome): ReceiptStatus {
	if (outcome.state === "failed") return "failed";
	if (outcome.state === "unknown") return "unknown";
	return outcome.state;
}

/** Statuses that may still put a post out, or have: what a cancel has to deal with. */
export const CANCELLABLE_STATUSES: readonly ReceiptStatus[] = ["pending", "accepted", "unknown", "failed"];

/** Statuses a publisher may still be holding a scheduled post for. */
export const LIVE_STATUSES: readonly ReceiptStatus[] = ["pending", "accepted", "unknown"];

/**
 * Whether a receipt counts as posted. A publisher that reports nothing after
 * accepting (HighLevel) is taken at its word once the time has passed.
 */
export function receiptIsPosted(
	receipt: { status: ReceiptStatus; scheduledFor: string | null },
	reportsStatus: boolean,
	now = Date.now(),
): boolean {
	if (receipt.status === "published") return true;
	if (receipt.status !== "accepted" || reportsStatus) return false;
	if (!receipt.scheduledFor) return true;
	const t = new Date(receipt.scheduledFor).getTime();
	return !Number.isNaN(t) && t <= now;
}
