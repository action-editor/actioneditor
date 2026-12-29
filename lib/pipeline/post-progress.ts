/**
 * What a "post now" run has already sent, kept on the queue row while the run
 * is going (`pipeline_queue.post_result.post_now_progress`).
 *
 * A post goes to one account at a time. The run writes the account it is
 * about to send to, then the outcome. A run that dies between the two leaves
 * that account "in flight": HighLevel may or may not have the post. The next
 * run reads this record, so an account already sent to is not sent to again,
 * and an in-flight account is reported instead of being posted to blind.
 *
 * Pure: no database, no network.
 */

/** A row "posting" for longer than this was left behind by a run that stopped: it can be posted again. */
export const POSTING_RECLAIM_MS = 10 * 60 * 1000;

export interface PostNowDone {
	accountId: string;
	ghlPostId?: string;
}

export interface PostNowProgress {
	done: PostNowDone[];
	/** The account a request was being sent to when the record was last written. */
	inFlight: string | null;
}

export const POST_NOW_UNKNOWN_ERROR =
	"An earlier attempt to post this clip stopped while sending to this account, so HighLevel may already have it. Check the Social Planner, then post again if it is not there.";

export const POST_NOW_UNRECORDED_ERROR =
	"Could not record the attempt, so nothing was sent to this account. Try again.";

/** The progress record inside a stored `post_result`, or null when there is none. */
export function readPostNowProgress(postResult: unknown): PostNowProgress | null {
	if (!postResult || typeof postResult !== "object") return null;
	const raw = (postResult as Record<string, unknown>).post_now_progress;
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const done: PostNowDone[] = [];
	if (Array.isArray(rec.done)) {
		for (const entry of rec.done) {
			if (!entry || typeof entry !== "object") continue;
			const accountId = (entry as Record<string, unknown>).accountId;
			if (typeof accountId !== "string" || !accountId) continue;
			const ghlPostId = (entry as Record<string, unknown>).ghlPostId;
			done.push(typeof ghlPostId === "string" && ghlPostId ? { accountId, ghlPostId } : { accountId });
		}
	}
	const inFlight = typeof rec.inFlight === "string" && rec.inFlight ? rec.inFlight : null;
	if (done.length === 0 && !inFlight) return null;
	return { done, inFlight };
}

export interface PostNowResumePlan {
	/** Accounts an earlier run sent to: count as posted, do not send again. */
	alreadySent: Map<string, PostNowDone>;
	/** The account whose outcome is unknown: report it, do not send. */
	unknown: string | null;
}

/**
 * What to skip for this run. Only accounts still selected count; an account
 * recorded as sent is never also unknown.
 */
export function planPostNowResume(accountIds: readonly string[], progress: PostNowProgress | null): PostNowResumePlan {
	const alreadySent = new Map<string, PostNowDone>();
	if (!progress) return { alreadySent, unknown: null };
	const selected = new Set(accountIds);
	for (const entry of progress.done) {
		if (selected.has(entry.accountId)) alreadySent.set(entry.accountId, entry);
	}
	const unknown =
		progress.inFlight && selected.has(progress.inFlight) && !alreadySent.has(progress.inFlight)
			? progress.inFlight
			: null;
	return { alreadySent, unknown };
}
