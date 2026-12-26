/**
 * lib/job/poll.ts — shared rules for client loops that poll an mcp_jobs row.
 *
 * Two mistakes these exist to stop:
 *
 * - Polling a fixed id after the server moved the work. Poll endpoints that follow
 *   a retry report the job they actually describe as `jobId`; a client that keeps
 *   polling the original id reads the dead browser attempt forever.
 * - Giving up while the server still has the job. A client deadline shorter than
 *   the server's stall window reports "failed — try again" on a job that is still
 *   running, and the retry starts a duplicate.
 */

/**
 * The job id to poll next: the response's `jobId` when it is a non-empty string
 * different from the one being polled, otherwise the current id.
 */
export function adoptPolledJobId(current: string, payload: unknown): string {
	if (!payload || typeof payload !== "object") return current;
	const reported = (payload as Record<string, unknown>).jobId;
	return typeof reported === "string" && reported.trim() && reported !== current
		? reported
		: current;
}

/** A job as GET /api/mcp/jobs/[jobId] answers it. */
interface PolledJob {
	status?: string;
	done?: boolean;
	failed?: boolean;
	/** It failed, and the machine that ran it is about to run it once more under a new id (lib/mcp/retry-chain.ts runsAgainSoon). */
	retrying?: boolean;
}

/** Nothing more comes of it: finished, or failed for good. While it is about to run again its poller goes on, and then follows the new job. */
export function jobIsOver(job: PolledJob): boolean {
	if (job.failed || job.status === "error") return job.retrying !== true;
	return job.done === true || job.status === "done";
}

/** Statuses the server still owns: the job may yet finish. */
export function isLiveJobStatus(status: unknown): boolean {
	return status === "pending" || status === "running" || status === "paused";
}

/**
 * Transcription can legitimately sit quiet for hours (TRANSCRIBE_STALE_AFTER_MS is
 * 6h), so a client waits that long while the row stays live before it stops.
 */
export const TRANSCRIBE_CLIENT_CEILING_MS = 6 * 60 * 60_000;

/**
 * An unclaimed job is cut off server-side after an hour; a client waiting on one
 * (social copy, whose answer may exist only on the row) waits at least as long.
 */
export const UNCLAIMED_CLIENT_CEILING_MS = 65 * 60_000;
