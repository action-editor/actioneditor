import type { SupabaseClient } from "@supabase/supabase-js";
import { hasExternalStamp } from "@/lib/generators/external-marker";
import { syncDomainOnJobEnd } from "@/lib/mcp/job-domain-sync";

import { MCP_JOB_CANCELLED } from "@/lib/mcp/job-cancelled";

export { isMcpJobCancelled, MCP_JOB_CANCELLED } from "@/lib/mcp/job-cancelled";

/**
 * Drop a job the caller owns before (or while) a GPU box has it.
 *
 * Pending rows never get claimed. Running rows stay error so a later worker
 * PATCH cannot mark them done. Domain rows the job held (transcripts, vision
 * index, set rooms, generation segments, Product Lab items) go failed so no
 * poll keeps showing "processing" / "generating".
 */
export async function cancelOwnedMcpJob(
	supabase: SupabaseClient,
	opts: { userId: string; jobId: string },
): Promise<{ ok: true; jobId: string; status: string } | null> {
	const now = new Date().toISOString();
	const { data, error } = await supabase
		.from("mcp_jobs")
		.update({
			status: "error",
			error: MCP_JOB_CANCELLED,
			updated_at: now,
			finished_at: now,
		})
		.eq("id", opts.jobId)
		.eq("user_id", opts.userId)
		.in("status", ["pending", "running", "paused"])
		.select("id, status, tool, args, user_id")
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) return null;
	// A job on a person's own AI account: the vendor is asked to stop it too, where it can
	// (lib/generators/external-job.ts). The row is already ended here either way.
	if (hasExternalStamp(data.args)) {
		try {
			const { cancelExternalJob } = await import("@/lib/generators/external-job");
			await cancelExternalJob(supabase, opts.jobId, opts.userId);
		} catch (e) {
			console.warn("[mcp] the AI account was not asked to cancel", opts.jobId, e instanceof Error ? e.message : e);
		}
	}
	// A Street Interview's lines on other boxes (args.__parentJobId) end with it.
	try {
		await supabase
			.from("mcp_jobs")
			.update({ status: "error", error: MCP_JOB_CANCELLED, updated_at: now, finished_at: now })
			.eq("user_id", opts.userId)
			.eq("args->>__parentJobId", opts.jobId)
			.in("status", ["pending", "running", "paused"]);
	} catch {
		// Best effort: a line left running finishes and its parent is already gone.
	}
	await syncDomainOnJobEnd(
		supabase,
		{
			id: data.id as string,
			tool: String(data.tool ?? ""),
			user_id: String(data.user_id ?? opts.userId),
			args: (data.args ?? null) as Record<string, unknown> | null,
		},
		{ status: "error", error: MCP_JOB_CANCELLED },
	);
	return { ok: true, jobId: data.id as string, status: data.status as string };
}
