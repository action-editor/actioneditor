/**
 * The job check behind the data routes a browser machine calls while it runs
 * a queued job (`/api/clip-ideas/job`, `/api/social-meta/job`):
 * the job must be the signed-in
 * account's, of the route's own tool, and still running. Whatever the job is
 * about (its file, its clip) is then read from the row, never from the request.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export class RunningJobError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

export type RunningJobRow = { id: string; user_id: string; tool: string; status: string; args: Record<string, unknown> | null };

export async function runningJobFor(db: SupabaseClient, userId: string, jobId: unknown, tool: string): Promise<RunningJobRow> {
	if (typeof jobId !== "string" || !jobId) throw new RunningJobError("jobId is required", 400);
	const { data } = await db.from("mcp_jobs").select("id, user_id, tool, status, args").eq("id", jobId).maybeSingle();
	const row = data as RunningJobRow | null;
	if (!row || row.user_id !== userId || row.tool !== tool) throw new RunningJobError("This job is not yours to run.", 403);
	if (row.status !== "running") throw new RunningJobError("This job was cancelled or already finished.", 409);
	return row;
}
