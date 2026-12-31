/**
 * Admin → Machines (src/routes/api/setup/machines.ts): every machine with
 * what it is held from (lib/fleet/lane-holds.ts) and its health, and the jobs
 * machines failed lately, so the owner sees what got stuck and clears a
 * machine once it is fixed.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { holdsInForce, type LaneHold } from "./lane-holds";
import { lastHeardAt } from "./quiet";

export interface AdminMachine {
	instanceId: string;
	provider: string | null;
	status: string | null;
	notes: string | null;
	gpuModel: string | null;
	lastSeenAt: string | null;
	holds: LaneHold[];
	/** Failed jobs in a row per lane, below the hold. */
	failures: Record<string, number>;
}

export interface AdminFailedJob {
	id: string;
	tool: string;
	machine: string;
	error: string | null;
	at: string;
}

/** How far back the failed jobs go. */
export const FAILED_JOBS_WINDOW_MS = 24 * 60 * 60_000;
const FAILED_JOBS_LIMIT = 50;

function failuresOf(raw: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "number" && v > 0) out[k] = v;
	}
	return out;
}

/** Pure: a worker_instances row as the admin page shows it. */
export function adminMachineFromRow(row: Record<string, unknown>, now = Date.now()): AdminMachine {
	const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
	const heard = lastHeardAt(row, now);
	return {
		instanceId: String(row.instance_id ?? ""),
		provider: text(row.provider),
		status: text(row.status),
		notes: text(row.notes),
		gpuModel: text(row.gpu_model),
		lastSeenAt: heard ? new Date(heard).toISOString() : null,
		holds: holdsInForce(row.held_lanes, { instanceId: String(row.instance_id ?? ""), provider: text(row.provider) }),
		failures: failuresOf(row.lane_failures),
	};
}

/** Held, unhealthy or failing machines first, then the rest by when they were last seen. */
export function sortAdminMachines(machines: AdminMachine[]): AdminMachine[] {
	const trouble = (m: AdminMachine) =>
		(m.holds.length ? 4 : 0) + (m.status === "unhealthy" ? 2 : 0) + (Object.keys(m.failures).length ? 1 : 0);
	return [...machines].sort(
		(a, b) => trouble(b) - trouble(a) || String(b.lastSeenAt ?? "").localeCompare(String(a.lastSeenAt ?? "")),
	);
}

export async function loadAdminMachines(
	db: Pick<SupabaseClient, "from">,
	now = Date.now(),
): Promise<{ machines: AdminMachine[]; failedJobs: AdminFailedJob[] }> {
	const { data: rows, error } = await db
		.from("worker_instances")
		.select("*")
		.neq("status", "terminated")
		.limit(200);
	if (error) throw new Error(error.message);
	const { data: jobs } = await db
		.from("mcp_jobs")
		.select("id, tool, claimed_by, error, updated_at")
		.eq("status", "error")
		.gte("updated_at", new Date(now - FAILED_JOBS_WINDOW_MS).toISOString())
		.not("claimed_by", "is", null)
		.not("claimed_by", "like", "dev_%")
		.order("updated_at", { ascending: false })
		.limit(FAILED_JOBS_LIMIT);
	return {
		machines: sortAdminMachines((rows ?? []).map((r) => adminMachineFromRow(r as Record<string, unknown>, now))),
		failedJobs: (jobs ?? []).map((j) => ({
			id: String(j.id),
			tool: String(j.tool),
			machine: String(j.claimed_by),
			error: typeof j.error === "string" ? j.error.slice(0, 500) : null,
			at: String(j.updated_at),
		})),
	};
}
