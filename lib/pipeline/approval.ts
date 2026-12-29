/**
 * Only approved posts go out. A clip leaves review when a person approves it, or
 * when Publish settings → After videos is an automatic choice and Auto post finds
 * nothing to hold it back for (lib/pipeline/agent/auto-post.ts whyItWaits). What an
 * AI app may let out is lib/mcp/approval.ts. No imports: the app's own chat reads this too.
 */

/** The answer for a post that was to get a time before anyone approved it. */
export const IN_REVIEW_MESSAGE = "This post is still in review, so it got no time. Approve it first.";

const APPROVED: ReadonlySet<unknown> = new Set(["approved", "scheduled", "posting", "posted"]);

/** It was let out before. A failed post counts once a posting service answered for it: without an answer, it is its render that failed. */
export function wasApproved(row: { status?: unknown; post_result?: unknown }): boolean {
	return APPROVED.has(row.status) || (row.status === "failed" && row.post_result != null);
}

const NOT_APPROVED = "Nobody has approved clip ";

/** What an AI app is told when it wanted to let out a clip that waits for a person. */
export function notApprovedMessage(id: string, why: string): string {
	return `${NOT_APPROVED}${id} yet, so nothing was changed (${why}). Show the user the clip and its text and ask whether it may go out. Only when they say yes, send this call again with userApproved: true. They can also approve it themselves in the app, under To review.`;
}

export function saysNotApproved(message: string): boolean {
	return message.startsWith(NOT_APPROVED);
}
