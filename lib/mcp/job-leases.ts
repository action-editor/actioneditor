/**
 * lib/mcp/job-leases.ts — Leases in PATCH /api/worker/jobs
 * (job-routing redesign T14, routing design §3.4).
 *
 * A v2 claim (POST /api/worker/claim, lib/fleet/claim-v2.ts) hands a runner a
 * lease: an epoch, and lease_until one lane lease ahead (laneLeaseMs). The
 * holder keeps it with `renew` and ends it with a finishing write that names
 * the epoch; the RPCs that check it are in
 * supabase/schema.sql.
 *
 * renew, whatever the flags (only a runner on the v2 claim sends it, and in
 * Phase 2 it renews before JOB_LEASES is on):
 *   `{ jobId, instance_id, renew: { epoch, progress? } }` is one
 *   renew_mcp_job_lease call with no row read, and the reply is
 *   `{ ok: true, state, leaseUntil }`. state is 'ok', 'lost', 'cancelled',
 *   'done', 'error', 'paused' or 'missing'; any state but 'ok' also carries
 *   today's `skipped`, and `cancelled` or `lost`, so a loop that reads only
 *   those stops the job as it would on a refused beat. Nothing else in the
 *   body is read. The owner is instance_id (else the instanceId query), as
 *   the claim set lease_owner.
 *
 * Two flags, read at call time, both off by default. With both off the
 * route reads the same columns and writes the same update object as before
 * (withLeaseColumns and withRowExtras hand back what they were given).
 *
 * JOB_LEASES=1
 *   - The row read adds lane and the lease columns.
 *   - A write by the row's holder that leaves it running moves lease_until a
 *     lane lease on (leaseBump). A v1 claim or adoption also takes the lease
 *     (lease_owner = the caller, lease_epoch + 1), so the v2 holder it
 *     replaced reads 'lost' on its next renew. A write that puts the row back
 *     to pending clears the lease and a terminal one clears lease_until, as
 *     release_mcp_job and finish_mcp_job do (leaseWriteColumns).
 *   - An adoption (adoptFrom) waits until the holder's lease has run out,
 *     checked on the row read and again in the write's filter.
 *   - A done or error write that names `leaseEpoch` goes through only from
 *     the holder at that epoch (else 409 with state 'lost', or today's
 *     skipped reply for a row that is finished, paused or gone), and is
 *     written by finish_mcp_job. Without `leaseEpoch` it is today's write.
 *
 * JOB_RESULT_OFFLOAD_BYTES: lib/mcp/job-results.ts.
 */

import { MCP_JOB_CANCELLED } from "@/lib/mcp/job-cancelled";
import { type JobProgressBlob, mergeWorkerJobProgress } from "@/lib/mcp/job-progress";
import { type Lane, LANES, laneForTool, laneLeaseMs } from "@/lib/mcp/job-lanes";
import { withoutWorkflowStamps } from "@/lib/mcp/workflow-args";

type Env = Record<string, string | undefined>;

function flagOn(raw: string | undefined): boolean {
	const value = String(raw ?? "").trim().toLowerCase();
	return value === "1" || value === "true";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** JOB_LEASES=1: the jobs route keeps and reads lease_until. */
export function jobLeasesEnabled(env: Env = process.env): boolean {
	return flagOn(env.JOB_LEASES);
}

// ─── Leases ─────────────────────────────────────────────────────────────────

/** What the holder checks read from a job row (lease columns only with JOB_LEASES=1). */
export interface LeaseRow {
	status?: unknown;
	error?: unknown;
	tool?: unknown;
	args?: unknown;
	instance_id?: unknown;
	claimed_by?: unknown;
	started_at?: unknown;
	lane?: unknown;
	lease_owner?: unknown;
	lease_epoch?: unknown;
	lease_until?: unknown;
}

/** The columns JOB_LEASES=1 adds to the jobs route's row read. */
export const LEASE_ROW_COLUMNS = "lane, lease_owner, lease_epoch, lease_until";

/** The row read's columns: unchanged unless JOB_LEASES is on. */
export function withLeaseColumns(columns: string, leases: boolean): string {
	return leases ? `${columns}, ${LEASE_ROW_COLUMNS}` : columns;
}

function isLane(value: unknown): value is Lane {
	return typeof value === "string" && (LANES as readonly string[]).includes(value);
}

/**
 * The row's lease length: its lane column's, else the lane its tool maps to,
 * else the editor lane's (what mcp_job_lease_ms gives a null lane).
 */
export function leaseMsFor(row: Pick<LeaseRow, "lane" | "tool" | "args"> | null | undefined): number {
	const lane = isLane(row?.lane)
		? row.lane
		: laneForTool(typeof row?.tool === "string" ? row.tool : null, isRecord(row?.args) ? row.args : null);
	return laneLeaseMs(lane ?? "editor");
}

/** lease_until for a holder write at `now`: one lane lease ahead. */
export function leaseBump(row: Pick<LeaseRow, "lane" | "tool" | "args"> | null | undefined, now: number): string {
	return new Date(now + leaseMsFor(row)).toISOString();
}

function textOf(value: unknown): string | null {
	return typeof value === "string" && value ? value : null;
}

/**
 * The lease columns a v1 write adds with JOB_LEASES=1 (see the header):
 * nothing for a row it does not hold, claim or adopt.
 */
export function leaseWriteColumns(opts: {
	row: LeaseRow | null | undefined;
	/** The status the write sets, if any (release and question yield set pending). */
	nextStatus: unknown;
	caller: string | null | undefined;
	adoptFrom?: string | null;
	now: number;
}): Record<string, unknown> {
	const row = opts.row;
	if (!row) return {};
	const rowStatus = textOf(row.status);
	const next = textOf(opts.nextStatus) ?? rowStatus;
	if (next === "pending") return rowStatus === "running" ? { lease_owner: null, lease_until: null } : {};
	if (next === "done" || next === "error") return { lease_until: null };
	if (next !== "running") return {};
	const heldBy = textOf(row.instance_id);
	const caller = textOf(opts.caller);
	const claim = rowStatus === "pending";
	const adopting = rowStatus === "running" && Boolean(opts.adoptFrom) && opts.adoptFrom === heldBy;
	const holder = rowStatus === "running" && caller != null && caller === heldBy;
	if (!claim && !adopting && !holder) return {};
	const until = leaseBump(row, opts.now);
	if (!claim && !adopting) return { lease_until: until };
	const epoch = typeof row.lease_epoch === "number" && Number.isInteger(row.lease_epoch) ? row.lease_epoch : 0;
	return { lease_until: until, lease_owner: caller, lease_epoch: epoch + 1 };
}

/** JOB_LEASES=1: the holder's lease has not run out, so an adoption waits. */
export function leaseStillHeld(row: LeaseRow | null | undefined, now: number): boolean {
	const until = typeof row?.lease_until === "string" ? Date.parse(row.lease_until) : Number.NaN;
	return Number.isFinite(until) && until > now;
}

/** A lease epoch as the RPCs take it (a Postgres integer), or null. */
export function parseLeaseEpoch(raw: unknown): number | null {
	return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 2_147_483_647 ? raw : null;
}

/**
 * The epoch a finishing write names when it is to go through finish_mcp_job:
 * JOB_LEASES=1, a caller, status done or error, and a valid `leaseEpoch`.
 */
export function leasedFinishEpoch(
	body: { status?: unknown; leaseEpoch?: unknown },
	leases: boolean,
	caller: string | null | undefined,
): number | null {
	if (!leases || !caller) return null;
	if (body.status !== "done" && body.status !== "error") return null;
	return parseLeaseEpoch(body.leaseEpoch);
}

/** duration_ms as finish_mcp_job takes it: whole milliseconds, or null. */
export function leaseDurationMs(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
	return Math.min(2_147_483_647, Math.max(0, Math.round(raw)));
}

/** Where a holder's job stands (public.mcp_job_holder_state), plus 'ok'. */
export const HOLDER_STATES = ["ok", "lost", "cancelled", "done", "error", "paused", "missing"] as const;
export type HolderState = (typeof HOLDER_STATES)[number];

export function isHolderState(value: unknown): value is HolderState {
	return typeof value === "string" && (HOLDER_STATES as readonly string[]).includes(value);
}

/** public.mcp_job_holder_state, on a row read here. */
export function holderState(row: LeaseRow | null | undefined, owner: string | null, epoch: number): HolderState {
	const status = textOf(row?.status);
	if (!row || !status) return "missing";
	if (status === "error" && row.error === MCP_JOB_CANCELLED) return "cancelled";
	if (status === "done" || status === "error" || status === "paused") return status;
	if (status === "running" && (row.lease_owner ?? null) === owner && row.lease_epoch === epoch) return "ok";
	return "lost";
}

/**
 * Whether a finishing write that names `epoch` may go on: the caller holds
 * the lease at that epoch and the row, which is running (or paused, for done:
 * finish_mcp_job keeps a paused job's result as the v1 write does).
 */
export function finishHolderState(
	row: LeaseRow | null | undefined,
	owner: string,
	epoch: number,
	status: unknown,
): HolderState {
	if (!row || !textOf(row.status)) return "missing";
	const finishable = row.status === "running" || (row.status === "paused" && status === "done");
	if (!finishable) return holderState(row, owner, epoch);
	const heldBy = textOf(row.instance_id);
	return row.lease_owner === owner && row.lease_epoch === epoch && (!heldBy || heldBy === owner) ? "ok" : "lost";
}

/** The columns finish_mcp_job writes itself. */
const FINISH_RPC_COLUMNS = new Set([
	"status",
	"result",
	"error",
	"duration_ms",
	"finished_at",
	"lease_until",
	"updated_at",
]);

/**
 * What a leased finish writes after finish_mcp_job said 'ok': the columns of
 * the v1 write the RPC does not take (work_units, concurrency_at_start,
 * claimed_by, instance_id, progress, result_ref), so the row ends as the v1
 * write would have left it. Empty when there are none.
 */
export function finishFollowUpColumns(fields: Record<string, unknown>): Record<string, unknown> {
	const rest: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(fields)) {
		if (value !== undefined && !FINISH_RPC_COLUMNS.has(key)) rest[key] = value;
	}
	return rest;
}

/** The reply to a finishing write that did not go through, by state. */
export function finishStateReply(state: Exclude<HolderState, "ok">): {
	status: number;
	body: Record<string, unknown>;
} {
	if (state === "lost") {
		return {
			status: 409,
			body: { ok: false, skipped: true, lost: true, state, error: "another runner holds this job now" },
		};
	}
	return {
		status: 200,
		body: { ok: true, skipped: true, state, ...(state === "cancelled" ? { cancelled: true } : {}) },
	};
}

// ─── renew and finish ───────────────────────────────────────────────────────

/** A PostgREST rpc() call, as the route makes it. */
export type JobRpc = (
	fn: string,
	params: Record<string, unknown>,
) => PromiseLike<{ data: unknown; error: { message: string } | null }>;

export interface RenewRequest {
	epoch: number;
	progress: JobProgressBlob | null;
}

/**
 * `renew: { epoch, progress? }`. progress is a percentage or a progress blob;
 * only the fields mergeWorkerJobProgress keeps go to the row. Null when the
 * epoch is missing or not an integer.
 */
export function parseRenew(raw: unknown): RenewRequest | null {
	if (!isRecord(raw)) return null;
	const epoch = parseLeaseEpoch(raw.epoch);
	if (epoch == null) return null;
	const incoming: JobProgressBlob | null =
		typeof raw.progress === "number" && Number.isFinite(raw.progress)
			? { progress: raw.progress }
			: isRecord(raw.progress)
				? (raw.progress as JobProgressBlob)
				: null;
	const progress = incoming ? mergeWorkerJobProgress(null, incoming) : null;
	return { epoch, progress: progress && Object.keys(progress).length ? progress : null };
}

/** renew_mcp_job_lease: the state, and the new lease when it is still the caller's. */
export async function renewJobLease(
	rpc: JobRpc,
	opts: { jobId: string; owner: string; epoch: number; progress: JobProgressBlob | null },
): Promise<{ state: HolderState; leaseUntil: string | null } | { error: string }> {
	const { data, error } = await rpc("renew_mcp_job_lease", {
		p_job_id: opts.jobId,
		p_owner: opts.owner,
		p_epoch: opts.epoch,
		p_progress: opts.progress,
	});
	if (error) return { error: error.message };
	const first = Array.isArray(data) ? data[0] : data;
	const state = isRecord(first) ? first.state : null;
	if (!isHolderState(state)) return { error: "renew_mcp_job_lease gave no state" };
	const leaseUntil = state === "ok" && isRecord(first) && typeof first.lease_until === "string" ? first.lease_until : null;
	return { state, leaseUntil };
}

/** A holder's `release: { epoch, notBeforeMs?, argsPatch? }` (claim-v2-client.mjs release()). */
export type ReleaseRequest = { epoch: number; notBeforeMs: number; argsPatch: Record<string, unknown> | null };

/**
 * A release given as an object, or null when the epoch is missing. The
 * clip-idea put-back (`release: true`) is not this and never reaches it.
 */
export function parseRelease(raw: unknown): ReleaseRequest | null {
	if (!isRecord(raw)) return null;
	const epoch = parseLeaseEpoch(raw.epoch);
	if (epoch == null) return null;
	const hold = raw.notBeforeMs;
	const notBeforeMs =
		typeof hold === "number" && Number.isFinite(hold) && hold > 0 ? Math.min(2_147_483_647, Math.round(hold)) : 0;
	// Not a HighLevel workflow's stamps: without them the job would be anybody's to run (workflow-args.ts).
	const argsPatch = isRecord(raw.argsPatch) ? withoutWorkflowStamps(raw.argsPatch as Record<string, unknown>) : null;
	return { epoch, notBeforeMs, argsPatch };
}

/** release_mcp_job: 'released' when the job went back to pending, else where it stands. */
export async function releaseJobLease(
	rpc: JobRpc,
	opts: { jobId: string; owner: string } & ReleaseRequest,
): Promise<{ state: HolderState | "released" } | { error: string }> {
	const { data, error } = await rpc("release_mcp_job", {
		p_job_id: opts.jobId,
		p_owner: opts.owner,
		p_epoch: opts.epoch,
		p_not_before_ms: opts.notBeforeMs,
		p_args_patch: opts.argsPatch,
	});
	if (error) return { error: error.message };
	const state = Array.isArray(data) ? data[0] : data;
	if (state === "released" || isHolderState(state)) return { state };
	return { error: "release_mcp_job gave no state" };
}

/** The reply to a release. */
export function releaseReply(state: HolderState | "released"): Record<string, unknown> {
	if (state === "released") return { ok: true, state, released: true };
	return { ok: true, state, skipped: true, ...(state === "cancelled" ? { cancelled: true } : {}), ...(state === "lost" ? { lost: true } : {}) };
}

/** The reply to a renew. */
export function renewReply(state: HolderState, leaseUntil: string | null): Record<string, unknown> {
	return {
		ok: true,
		state,
		leaseUntil,
		...(state === "ok" ? {} : { skipped: true }),
		...(state === "cancelled" ? { cancelled: true } : {}),
		...(state === "lost" ? { lost: true } : {}),
	};
}

/** finish_mcp_job: 'ok' when the write landed, else where the job stands. */
export async function finishJobLease(
	rpc: JobRpc,
	opts: {
		jobId: string;
		owner: string;
		epoch: number;
		status: "done" | "error";
		result: unknown;
		error: string | null;
		durationMs: number | null;
	},
): Promise<{ state: HolderState } | { error: string }> {
	const { data, error } = await rpc("finish_mcp_job", {
		p_job_id: opts.jobId,
		p_owner: opts.owner,
		p_epoch: opts.epoch,
		p_status: opts.status,
		p_result: opts.result === undefined ? null : opts.result,
		p_error: opts.error,
		p_duration_ms: opts.durationMs,
	});
	if (error) return { error: error.message };
	const state = Array.isArray(data) ? data[0] : data;
	if (!isHolderState(state)) return { error: `finish_mcp_job gave ${JSON.stringify(state ?? null)}` };
	return { state };
}

// ─── The row write ──────────────────────────────────────────────────────────

/** The update the route writes: `update` itself unless a flag added columns. */
export function withRowExtras(
	update: Record<string, unknown>,
	extras: Record<string, unknown>,
): Record<string, unknown> {
	return Object.keys(extras).length ? { ...update, ...extras } : update;
}
