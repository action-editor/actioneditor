import type { SupabaseClient } from "@supabase/supabase-js";
import { callForNewJobs } from "@/lib/fleet/job-offer";
import { isHouseMachineId, workflowMachineOf } from "@/lib/fleet/workflow-stamp";
import { hasExternalStamp } from "@/lib/generators/external-marker";

export type OwnedJobResult = { ok: true; jobId: string; status: string };

function nowIso(): string {
	return new Date().toISOString();
}

async function loadOwned(
	supabase: SupabaseClient,
	opts: { userId: string; jobId: string },
): Promise<{ id: string; status: string; external: boolean; paidRun: boolean } | null> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, status, args")
		.eq("id", opts.jobId)
		.eq("user_id", opts.userId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) return null;
	return {
		id: data.id as string,
		status: data.status as string,
		external: hasExternalStamp(data.args),
		paidRun: isHouseMachineId(workflowMachineOf(data.args, opts.userId)),
	};
}

/**
 * Hold a pending or running job. Same row / jobId. Running work is not
 * checkpointed — resume starts the tool over.
 */
export async function pauseOwnedMcpJob(
	supabase: SupabaseClient,
	opts: { userId: string; jobId: string },
): Promise<OwnedJobResult | null> {
	const existing = await loadOwned(supabase, opts);
	if (!existing) return null;
	if (existing.status === "paused") {
		return { ok: true, jobId: existing.id, status: "paused" };
	}
	if (existing.status !== "pending" && existing.status !== "running") {
		return null;
	}
	// A job on a person's own AI account runs at the vendor: there is nothing here to hold,
	// and a resume would put the row in the queue for a box or a tab to claim.
	if (existing.external) return null;
	// A paid workflow run (integrations/highlevel-workflows/paid.ts) has one price: started over, its work is done twice for it.
	if (existing.paidRun) return null;
	const { data, error } = await supabase
		.from("mcp_jobs")
		.update({
			status: "paused",
			claimed_by: null,
			instance_id: null,
			started_at: null,
			updated_at: nowIso(),
		})
		.eq("id", opts.jobId)
		.eq("user_id", opts.userId)
		.in("status", ["pending", "running"])
		.select("id, status")
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) {
		const again = await loadOwned(supabase, opts);
		if (again?.status === "paused") {
			return { ok: true, jobId: again.id, status: "paused" };
		}
		return null;
	}
	return { ok: true, jobId: data.id as string, status: data.status as string };
}

export async function resumeOwnedMcpJob(
	supabase: SupabaseClient,
	opts: { userId: string; jobId: string },
): Promise<OwnedJobResult | null> {
	const existing = await loadOwned(supabase, opts);
	if (!existing) return null;
	if (existing.status === "pending") {
		return { ok: true, jobId: existing.id, status: "pending" };
	}
	if (existing.status !== "paused") return null;
	// The unclaimed reaper counts from __requeuedAt, so a job paused for an hour
	// is not expired the moment it is resumed.
	const { data: paused } = await supabase
		.from("mcp_jobs")
		.select("args")
		.eq("id", opts.jobId)
		.eq("user_id", opts.userId)
		.maybeSingle();
	const args = (paused?.args as Record<string, unknown> | null) ?? {};
	const { data, error } = await supabase
		.from("mcp_jobs")
		.update({
			status: "pending",
			args: { ...args, __requeuedAt: Date.now() },
			updated_at: nowIso(),
		})
		.eq("id", opts.jobId)
		.eq("user_id", opts.userId)
		.eq("status", "paused")
		.select("id, status")
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) {
		const again = await loadOwned(supabase, opts);
		if (again?.status === "pending") {
			return { ok: true, jobId: again.id, status: "pending" };
		}
		return null;
	}
	// It waits again, and a machine that was told to be quiet knows nothing of it.
	callForNewJobs();
	return { ok: true, jobId: data.id as string, status: data.status as string };
}

export async function pauseAllOwnedMcpJobs(
	supabase: SupabaseClient,
	opts: { userId: string },
): Promise<{ ok: true; jobIds: string[]; count: number }> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id")
		.eq("user_id", opts.userId)
		.in("status", ["pending", "running"]);
	if (error) throw new Error(error.message);
	const ids = (data ?? []).map((r) => r.id as string);
	const jobIds: string[] = [];
	for (const jobId of ids) {
		const res = await pauseOwnedMcpJob(supabase, { userId: opts.userId, jobId });
		if (res) jobIds.push(res.jobId);
	}
	return { ok: true, jobIds, count: jobIds.length };
}

export async function resumeAllOwnedMcpJobs(
	supabase: SupabaseClient,
	opts: { userId: string },
): Promise<{ ok: true; jobIds: string[]; count: number }> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id")
		.eq("user_id", opts.userId)
		.eq("status", "paused");
	if (error) throw new Error(error.message);
	const ids = (data ?? []).map((r) => r.id as string);
	const jobIds: string[] = [];
	for (const jobId of ids) {
		const res = await resumeOwnedMcpJob(supabase, { userId: opts.userId, jobId });
		if (res) jobIds.push(res.jobId);
	}
	return { ok: true, jobIds, count: jobIds.length };
}
