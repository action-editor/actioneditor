/**
 * A pipeline's posts between Approve and Past posts: what Publish → Approved lists, and what the
 * review window says of a post that left review. Pure.
 *
 * Approving gives a post a time only where the pipeline has posting times. Everywhere else it waits
 * for a person, and the pipeline showed it nowhere; neither did it show a post its service refused.
 */

import { POSTING_RECLAIM_MS } from "@/lib/pipeline/post-progress";
import { isQueueItemPaused } from "@/lib/pipeline/queue-pause";

/** The parts of a pipeline_queue row that say where a post stands. */
export interface ApprovedRow {
	status?: unknown;
	scheduled_for?: unknown;
	updated_at?: unknown;
	social_meta?: unknown;
	post_result?: unknown;
	error?: unknown;
}

/**
 * - `waiting`: approved, no time: nothing sends it by itself
 * - `paused`: the same, taken off the calendar by a person
 * - `scheduled`: it goes out at its time
 * - `posting`: being sent now; `stuck`: that never finished
 * - `failed`: an account did not get it
 * - `posted`: gone out, so it is listed under Past posts
 */
export type ApprovedState = "waiting" | "paused" | "scheduled" | "posting" | "stuck" | "failed" | "posted";

const msOf = (v: unknown): number | null => {
	const ms = typeof v === "string" ? Date.parse(v) : Number.NaN;
	return Number.isFinite(ms) ? ms : null;
};

/** Where a post stands, or null while it is in review or its video is not made. */
export function approvedState(row: ApprovedRow, now = Date.now()): ApprovedState | null {
	switch (row.status) {
		case "approved":
			return isQueueItemPaused(row) ? "paused" : "waiting";
		case "scheduled": {
			const at = msOf(row.scheduled_for);
			if (at === null) return "waiting";
			if (at > now) return "scheduled";
			// The service sent it at its time and the row stays "scheduled" (app/api/pipeline-queue/posted).
			return postedTo(row.post_result).failed.length > 0 ? "failed" : "posted";
		}
		case "posting":
			return now - (msOf(row.updated_at) ?? now) > POSTING_RECLAIM_MS ? "stuck" : "posting";
		case "failed":
			// Without an answer from a posting service it is its video that failed (wasApproved in ./approval.ts).
			return row.post_result == null ? null : "failed";
		case "posted":
			return "posted";
		default:
			return null;
	}
}

/** The states listed, in order: what needs a person comes first. */
const LISTED: readonly ApprovedState[] = ["failed", "stuck", "posting", "waiting", "paused", "scheduled"];

/** A pipeline's posts that are approved and not out yet: what needs a person first, then by time, else in the order given. */
export function approvedPosts<T extends ApprovedRow>(rows: readonly T[], now = Date.now()): Array<{ row: T; state: ApprovedState }> {
	return rows
		.flatMap((row, index) => {
			const state = approvedState(row, now);
			const place = state ? LISTED.indexOf(state) : -1;
			return state && place >= 0 ? [{ row, state, index, place, at: state === "scheduled" ? (msOf(row.scheduled_for) ?? 0) : 0 }] : [];
		})
		.sort((a, b) => a.place - b.place || a.at - b.at || a.index - b.index)
		.map(({ row, state }) => ({ row, state }));
}

/** What the last try came to, account by account. */
export interface PostedTo {
	/** The accounts that have the post, or whose service took it. */
	sent: string[];
	/** The accounts that did not get it, each with its service's own words ("" when it gave none). */
	failed: Array<{ accountId: string; error: string }>;
}

/** Reads the `results` of a post_result, or of what POST /api/pipeline-queue/post answers. */
export function postedTo(postResult: unknown): PostedTo {
	const results = (postResult as { results?: unknown } | null | undefined)?.results;
	const out: PostedTo = { sent: [], failed: [] };
	for (const r of Array.isArray(results) ? results : []) {
		const { accountId, ok, error } = (r ?? {}) as { accountId?: unknown; ok?: unknown; error?: unknown };
		if (typeof accountId !== "string" || !accountId) continue;
		if (ok === true) out.sent.push(accountId);
		else out.failed.push({ accountId, error: typeof error === "string" ? error : "" });
	}
	return out;
}

/** The accounts a post went out to: those whose service took it, else the ones it was given a time for. */
export function wentOutTo(row: ApprovedRow & { selected_account_ids?: string[] | null }): string[] {
	const { sent } = postedTo(row.post_result);
	return sent.length > 0 ? sent : (row.selected_account_ids ?? []);
}

/** When a post went out: its time, or the moment it was sent when that was sooner (Post now on a scheduled one). */
export function wentOutAt(row: ApprovedRow): string | null {
	const planned = msOf(row.scheduled_for);
	const written = msOf(row.updated_at);
	if (planned === null) return written === null ? null : (row.updated_at as string);
	return written !== null && row.status === "posted" && written < planned ? (row.updated_at as string) : (row.scheduled_for as string);
}
