/**
 * Lane holds: a machine that got stuck on one kind of work (a lane,
 * lib/mcp/job-lanes.ts) is not given that kind again until the site owner
 * clears it in Admin → Machines. It still takes its other lanes.
 *
 * A hold is put on when:
 *   - a job it held went quiet while the machine itself still answered
 *     (lib/mcp/job-staleness.ts resolveStalledJob: alive, but not working);
 *   - it kept checking in on a job whose step did not move for the job's own
 *     window (sweepStuckSteps);
 *   - it failed {@link LANE_FAILS_TO_HOLD} jobs of one lane in a row
 *     (recordLaneOutcome, from PATCH /api/worker/jobs). A job that failed
 *     because its page ran an older build than the site serves (a publish
 *     removed a script file the page asked for) is not counted: the machine
 *     did nothing wrong, and its next page loads the current build.
 *
 * A machine that does not answer at all is marked unhealthy instead, which
 * keeps every lane from it.
 *
 * On a person's own machine (their Space, pod, desktop app or GPU) a hold ends
 * by itself after {@link OWN_MACHINE_HOLD_MS}. Its owner never sees Admin →
 * Machines and no other machine does their work, so a hold that waited for the
 * site owner left their jobs waiting for good. The failure count stays, so one
 * more failure holds the lane again. A hold on a HighLevel workflow machine
 * ends the same way: only that scope's own machines may run its steps.
 *
 * Stored on worker_instances (held_lanes, lane_failures). Pure helpers first.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isStaleDeployError } from "@/lib/util/stale-deploy-reload";
import { isUserOwnedMachine } from "./machine-owner";
import { isWorkflowMachineId } from "./workflow-stamp";

export const LANE_FAILS_TO_HOLD = 3;

/** How long a kind of work is kept from a person's own machine, or a HighLevel workflow machine, that got stuck on it. */
export const OWN_MACHINE_HOLD_MS = 30 * 60_000;

/** The job's own text or file is at fault, and every machine would say so: translate-local.mjs, lib/clip/ideas-run.ts. */
const NOTHING_TO_WORK_WITH = /Translation came back empty|This file has no speech\b/;

/**
 * Whether a failed job says something about the machine. A publish does not: the page asked for a
 * code file the site had not finished serving, or the page reloaded onto the new site mid-job. Three
 * of those in a row held a person's own Space off its clip ideas (2026-12-22). Nor does a job that
 * had nothing to work with: a machine that serves many customers would be kept from all of them.
 */
export function failureCountsAgainstMachine(error: string | null | undefined): boolean {
	if (!error) return true;
	if (isStaleDeployError(new Error(error))) return false;
	return !/execution context was destroyed/i.test(error) && !NOTHING_TO_WORK_WITH.test(error);
}

export type HoldReason = "stalled" | "step_stuck" | "failed_in_a_row";

export interface LaneHold {
	lane: string;
	reason: HoldReason;
	jobId: string | null;
	tool: string | null;
	/** Epoch ms. */
	at: number;
	/** A line for the admin page. */
	detail?: string;
}

const REASONS: readonly HoldReason[] = ["stalled", "step_stuck", "failed_in_a_row"];

/** Pure: the holds a held_lanes value names, each checked. */
export function parseLaneHolds(raw: unknown): LaneHold[] {
	if (!Array.isArray(raw)) return [];
	const out: LaneHold[] = [];
	for (const h of raw) {
		if (!h || typeof h !== "object") continue;
		const r = h as Record<string, unknown>;
		if (typeof r.lane !== "string" || !r.lane) continue;
		if (out.some((o) => o.lane === r.lane)) continue;
		out.push({
			lane: r.lane,
			reason: REASONS.includes(r.reason as HoldReason) ? (r.reason as HoldReason) : "stalled",
			jobId: typeof r.jobId === "string" ? r.jobId : null,
			tool: typeof r.tool === "string" ? r.tool : null,
			at: typeof r.at === "number" && Number.isFinite(r.at) ? r.at : 0,
			...(typeof r.detail === "string" && r.detail ? { detail: r.detail.slice(0, 300) } : {}),
		});
	}
	return out;
}

/** The machine a held_lanes value belongs to, and the time it is read at. */
export interface HeldMachine {
	instanceId: string;
	provider?: string | null;
	now?: number;
}

/** Pure: the holds in force. One on a person's own machine or a HighLevel workflow machine ends after {@link OWN_MACHINE_HOLD_MS}. */
export function holdsInForce(raw: unknown, machine: HeldMachine): LaneHold[] {
	const holds = parseLaneHolds(raw);
	if (!isUserOwnedMachine(machine) && !isWorkflowMachineId(machine.instanceId)) return holds;
	const now = machine.now ?? Date.now();
	return holds.filter((h) => now - h.at < OWN_MACHINE_HOLD_MS);
}

/** Pure: the lanes held, for routing. */
export function heldLanesOf(raw: unknown, machine: HeldMachine): string[] {
	return holdsInForce(raw, machine).map((h) => h.lane);
}

/** Pure: the holds with one more (a lane already held keeps its first reason). */
export function withHold(holds: readonly LaneHold[], hold: LaneHold): LaneHold[] {
	return holds.some((h) => h.lane === hold.lane) ? [...holds] : [...holds, hold];
}

/** Pure: the holds without `lane` (all of them with null). */
export function withoutHold(holds: readonly LaneHold[], lane: string | null): LaneHold[] {
	return lane ? holds.filter((h) => h.lane !== lane) : [];
}

/**
 * Pure: the failure counts after one more finished job of `lane`, and whether
 * that lane is now to be held (a finished job resets its count).
 */
export function nextLaneFailures(
	raw: unknown,
	lane: string,
	ok: boolean,
): { failures: Record<string, number>; hold: boolean } {
	const failures: Record<string, number> = {};
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
			if (typeof v === "number" && Number.isFinite(v) && v > 0) failures[k] = Math.floor(v);
		}
	}
	if (ok) {
		delete failures[lane];
		return { failures, hold: false };
	}
	failures[lane] = (failures[lane] ?? 0) + 1;
	return { failures, hold: failures[lane] >= LANE_FAILS_TO_HOLD };
}

type Db = Pick<SupabaseClient, "from">;

interface HoldsRow {
	provider?: string | null;
	held_lanes: unknown;
	lane_failures: unknown;
}

async function readRow(db: Db, instanceId: string): Promise<HoldsRow | null> {
	const { data } = await db
		.from("worker_instances")
		.select("provider, held_lanes, lane_failures")
		.eq("instance_id", instanceId)
		.maybeSingle();
	return (data as HoldsRow | null) ?? null;
}

/** Hold `lane` on the machine. Never throws. */
export async function holdLane(db: Db, instanceId: string, hold: Omit<LaneHold, "at"> & { at?: number }): Promise<boolean> {
	try {
		const row = await readRow(db, instanceId);
		if (!row) return false;
		const holds = holdsInForce(row.held_lanes, { instanceId, provider: row.provider });
		if (holds.some((h) => h.lane === hold.lane)) return false;
		const next = withHold(holds, { ...hold, at: hold.at ?? Date.now() });
		await db.from("worker_instances").update({ held_lanes: next }).eq("instance_id", instanceId);
		console.warn(`[fleet] ${instanceId}: ${hold.lane} held (${hold.reason})`);
		return true;
	} catch {
		return false;
	}
}

/** Clear one lane's hold, or every hold with lane null, and its failure count. */
export async function clearLaneHold(db: Db, instanceId: string, lane: string | null): Promise<boolean> {
	const row = await readRow(db, instanceId);
	if (!row) return false;
	const failures = lane ? nextLaneFailures(row.lane_failures, lane, true).failures : {};
	const { error } = await db
		.from("worker_instances")
		.update({ held_lanes: withoutHold(parseLaneHolds(row.held_lanes), lane), lane_failures: failures })
		.eq("instance_id", instanceId);
	return !error;
}

/** A machine finished a job of `lane`: count a failure (holding at the limit) or reset. Never throws. */
export async function recordLaneOutcome(
	db: Db,
	instanceId: string,
	lane: string,
	outcome: { ok: boolean; jobId?: string | null; tool?: string | null; error?: string | null },
): Promise<void> {
	// Neither a failure of the machine nor a job it finished: the count stays as it is.
	if (!outcome.ok && outcome.error && isStaleDeployError({ message: outcome.error })) return;
	try {
		const row = await readRow(db, instanceId);
		if (!row) return;
		const { failures, hold } = nextLaneFailures(row.lane_failures, lane, outcome.ok);
		const before = JSON.stringify(row.lane_failures ?? {});
		const holds = holdsInForce(row.held_lanes, { instanceId, provider: row.provider });
		const nextHolds =
			hold && !holds.some((h) => h.lane === lane)
				? withHold(holds, {
						lane,
						reason: "failed_in_a_row",
						jobId: outcome.jobId ?? null,
						tool: outcome.tool ?? null,
						at: Date.now(),
						...(outcome.error ? { detail: String(outcome.error).slice(0, 300) } : {}),
					})
				: null;
		if (!nextHolds && JSON.stringify(failures) === before) return;
		await db
			.from("worker_instances")
			.update({ lane_failures: failures, ...(nextHolds ? { held_lanes: nextHolds } : {}) })
			.eq("instance_id", instanceId);
		if (nextHolds) console.warn(`[fleet] ${instanceId}: ${lane} held after ${LANE_FAILS_TO_HOLD} failed jobs in a row`);
	} catch {
		/* routing never waits on this */
	}
}
