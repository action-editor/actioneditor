/**
 * The person's post history as the Upcoming bar's History tab lists it
 * (app/api/posting/history): every receipt, whatever service and wherever the
 * post was made. Pure, but server only: it reads the publishers' declarations.
 */

import { publisherLabel, summarizePostPayload } from "@/lib/posting/publishers";
import type { LegacyScheduledPost } from "@/lib/posting/receipts";

/**
 * Pure (tested): the text a history row shows, from any service's stored
 * payload. A payload with a `summary` says it itself; otherwise the publisher
 * that stored it reads its own shape (Publisher.summarizePost). `publisher`
 * is the receipt's; without it each publisher is asked.
 */
export function postSummaryOf(payload: unknown, publisher?: string | null): string {
	return summarizePostPayload(payload, publisher);
}

export interface SocialPlannerPost {
	id: string;
	/** The account, as the history recorded it ("ContentRewardAI · x"). */
	accountLabel: string;
	source: string;
	summary: string;
	scheduledFor: string;
	status: string;
	attempts: number;
	lastError: string | null;
	postUrl: string | null;
	createdAt: string;
}

/** Pure (tested): a history row as the page lists it. */
export function toPlannerPost(r: LegacyScheduledPost): SocialPlannerPost {
	const name = r.account_label || "";
	return {
		id: r.id,
		accountLabel: [name, r.platform].filter(Boolean).join(" · ") || (r.location_id ?? ""),
		source: publisherLabel(r.publisher),
		summary: postSummaryOf(r.payload, r.publisher),
		scheduledFor: r.scheduled_for ?? r.created_at,
		status: r.status,
		attempts: r.attempts,
		lastError: r.last_error,
		postUrl: r.post_url,
		createdAt: r.created_at,
	};
}
