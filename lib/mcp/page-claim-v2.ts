/**
 * lib/mcp/page-claim-v2.ts — The v2 claim for Chrome pages (routing design §5
 * T13): a user's own tab and a browser-editor box's pages claim through
 * claim_mcp_jobs_v2 with p_page = true, hold a lease they renew once a minute
 * through PATCH /api/mcp/jobs { renew }, and hear a cancel in the renew reply
 * instead of reading the row every 5 s.
 *
 * JOB_CLAIM_V2_FAMILIES (lib/fleet/claim-v2-flags.ts) decides who is on it:
 * `tab` puts the user's tabs there; `box_chrome`, `box_chrome_light` or
 * `browser-editor` puts a box's pages there (the same names put that box's
 * own loop on v2). Empty is nobody: the route reads nothing more and answers
 * every page as it does today. A bundle from before T13 sends no `claimV2`
 * and keeps the v1 claim whatever the flag says.
 *
 * A vision replica's page is a worker page too, so a
 * box page's kind comes from its worker_instances row (runnerKindForMachine),
 * never from the page's say-so; anything but a browser-editor box stays on v1.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { ClaimRpcRow } from "@/lib/fleet/claim-v2";
import { claimV2Configured, claimV2Enabled, claimV2EnabledFor, loadRunnerMachine } from "@/lib/fleet/claim-v2-flags";
import {
	type Lane,
	LANE_LEASE_MS,
	LANES,
	laneLeaseMs,
	lanesForRunner,
	type RunnerKind,
	type RunnerMachine,
	runnerKindForMachine,
} from "@/lib/mcp/job-lanes";
import {
	isBlockedByDependency,
	isLiveJobStatus,
	type JobQueueItem,
	jobQueueItemFromRow,
	sortJobQueue,
} from "@/lib/mcp/job-queue";
import { onlyWorkFor } from "@/lib/mcp/job-queue-server";

type Env = Record<string, string | undefined>;

/** How often a page renews its lease: once a minute, half the shortest lease (§3.2). */
export const PAGE_RENEW_MS = 60_000;

/** The runner kinds a Chrome page claims as. */
export type PageRunnerKind = Extract<RunnerKind, "tab" | "box_chrome" | "box_chrome_light">;

/** The JOB_CLAIM_V2_FAMILIES names that can put a box's page on v2. */
const BOX_PAGE_TOKENS = ["box_chrome", "box_chrome_light", "browser-editor"] as const;

/** What the page says about itself: `worker` false from a user's tab, true from a box page with its instance. */
export interface PageIdentity {
	worker?: unknown;
	instanceId?: unknown;
	deviceId?: unknown;
}

/** A page on v2: its kind, its box (null for a tab), its device and the lanes it asks for. */
export interface PageClaimer {
	kind: PageRunnerKind;
	instanceId: string | null;
	deviceId: string | null;
	lanes: Lane[];
}

/** The pending reply's `claimV2` for a page: who the server takes it for. */
export interface PageClaimV2Field {
	enabled: true;
	runnerKind: PageRunnerKind;
	lanes: Lane[];
}

/** The lease a v2 claim hands the page: what it renews, how long it lasts, how often to renew. */
export interface PageLease {
	owner: string;
	epoch: number;
	ms: number;
	until: string | null;
	renewMs: number;
}

/** A holder's reference to its lease: `renew: { epoch, owner? }`, or `lease: { owner, epoch }` on a write. */
export interface LeaseRef {
	owner: string | null;
	epoch: number;
}

/** What renew_mcp_job_lease says (mcp_job_holder_state). */
export const RENEW_STATES = ["ok", "lost", "cancelled", "done", "error", "paused", "missing"] as const;
export type RenewState = (typeof RENEW_STATES)[number];

export interface RenewReply {
	ok: true;
	state: RenewState;
	leaseUntil: string | null;
	/** True when the X on the row cancelled it, as every PATCH reply says it. */
	cancelled: boolean;
}

/** The RPC as the route calls it (supabase.rpc, with the error flattened). */
export type PageRpc = (
	fn: string,
	params: Record<string, unknown>,
) => Promise<{ data: unknown; error: { message: string } | null }>;

export function pageRpcFor(supabase: SupabaseClient): PageRpc {
	return async (fn, params) => {
		const { data, error } = await supabase.rpc(fn, params);
		return { data, error: error ? { message: error.message } : null };
	};
}

function text(v: unknown): string | null {
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isJobUuid(v: unknown): v is string {
	return typeof v === "string" && UUID_RE.test(v);
}

/** The GET's query: `?worker=0` from a user's tab, `?worker=1&instanceId=…` from a box page. */
export function pageIdentityFromSearch(params: URLSearchParams): PageIdentity {
	const worker = params.get("worker");
	return {
		worker: worker === "1" || worker === "true" ? true : worker === "0" || worker === "false" ? false : undefined,
		instanceId: params.get("instanceId"),
	};
}

// ─── Who is on v2 ───────────────────────────────────────────────────────────

/** A box's machine row changes rarely; a box page asks every 10 s. */
const MACHINE_CACHE_MS = 60_000;
const MACHINE_CACHE_MAX = 500;
const machineCache = new Map<string, { at: number; machine: RunnerMachine | null }>();

type LoadMachine = (supabase: SupabaseClient, instanceId: string) => Promise<RunnerMachine | null>;

async function cachedMachine(
	supabase: SupabaseClient,
	instanceId: string,
	load: LoadMachine,
	now: number,
): Promise<RunnerMachine | null> {
	const hit = machineCache.get(instanceId);
	if (hit && now - hit.at < MACHINE_CACHE_MS) return hit.machine;
	let machine: RunnerMachine | null;
	try {
		machine = await load(supabase, instanceId);
	} catch {
		// Not cached: the next request reads again. Until then the page stays on v1.
		return null;
	}
	machineCache.set(instanceId, { at: now, machine });
	if (machineCache.size > MACHINE_CACHE_MAX) {
		const oldest = machineCache.keys().next().value;
		if (oldest !== undefined) machineCache.delete(oldest);
	}
	return machine;
}

/** For tests: forget the machines read so far. */
export function clearPageMachineCache(): void {
	machineCache.clear();
}

/** The lanes a box's page asks for: its kind's, less the Blender lane its machine's loop claims. */
export function pageLanesFor(kind: RunnerKind): Lane[] {
	return lanesForRunner(kind).filter((lane) => lane !== "blender");
}

/**
 * The page's v2 claimer, or null for the v1 claim: nobody on v2, a tab while
 * `tab` is not listed, a worker page that is not a browser-editor box (or
 * whose box the flag leaves out), or a page that says neither. Reads nothing
 * while the flag is empty, and a box's row only when a box token is listed.
 *
 * The lanes are every lane the kind serves (lanesForRunner without the
 * machine): a v1 page claims whatever its user's queue holds that it can
 * run, whatever state the box reports, so the box's state (an llm gpu_mode,
 * a feature still loading) narrows nothing here.
 */
export async function resolvePageClaimer(
	supabase: SupabaseClient,
	ident: PageIdentity,
	opts: { env?: Env; loadMachine?: LoadMachine; now?: number } = {},
): Promise<PageClaimer | null> {
	const env = opts.env ?? process.env;
	if (!claimV2Configured(env)) return null;
	const deviceId = text(ident.deviceId);
	if (ident.worker === false) {
		if (!claimV2Enabled("tab", env)) return null;
		return { kind: "tab", instanceId: null, deviceId, lanes: lanesForRunner("tab") };
	}
	const instanceId = text(ident.instanceId);
	if (ident.worker !== true || !instanceId) return null;
	if (!BOX_PAGE_TOKENS.some((token) => claimV2Enabled(token, env))) return null;
	const machine = await cachedMachine(supabase, instanceId, opts.loadMachine ?? loadRunnerMachine, opts.now ?? Date.now());
	if (!machine) return null;
	const kind = runnerKindForMachine(machine);
	if (kind !== "box_chrome" && kind !== "box_chrome_light") return null;
	if (!claimV2EnabledFor(machine, kind, env)) return null;
	// Never the Blender lane: a light Space runs it in its loop (studio-space-blender.md stage 4).
	return { kind, instanceId, deviceId, lanes: pageLanesFor(kind) };
}

/** Who holds the lease: the box for a box page, the device for a tab (the RPC's coalesce(p_instance_id, p_claimed_by)). */
export function pageLeaseOwner(claimer: PageClaimer): string | null {
	return claimer.instanceId ?? claimer.deviceId;
}

export function pageClaimV2Reply(claimer: PageClaimer): PageClaimV2Field {
	return { enabled: true, runnerKind: claimer.kind, lanes: [...claimer.lanes] };
}

// ─── The list (GET) ─────────────────────────────────────────────────────────

/** The lane columns of one live row (the lanes migration's trigger keeps them). */
export interface PageJobColumns {
	lane: string | null;
	runnerKinds: string[] | null;
	notBefore: string | null;
	waitOnJobId: string | null;
}

type PageQueueRow = {
	id: string;
	tool: string;
	status: string;
	args: Record<string, unknown> | null;
	queue_position: number | null;
	created_at: string;
	lane?: unknown;
	runner_kinds?: unknown;
	not_before?: unknown;
	wait_on_job_id?: unknown;
};

export function pageJobColumnsOf(row: {
	lane?: unknown;
	runner_kinds?: unknown;
	not_before?: unknown;
	wait_on_job_id?: unknown;
}): PageJobColumns {
	return {
		lane: text(row.lane),
		runnerKinds: Array.isArray(row.runner_kinds)
			? row.runner_kinds.filter((k): k is string => typeof k === "string")
			: null,
		notBefore: text(row.not_before),
		waitOnJobId: text(row.wait_on_job_id),
	};
}

/** loadLiveJobQueue (lib/mcp/job-queue-server.ts) for a page on `onMachine`, with the lane columns beside each row. */
export async function loadPageJobQueue(
	supabase: SupabaseClient,
	userId: string,
	onMachine: string,
): Promise<{ items: JobQueueItem[]; columns: Map<string, PageJobColumns> }> {
	const live = supabase
		.from("mcp_jobs")
		.select(
			"id, tool, status, args, progress, queue_position, created_at, updated_at, started_at, lane, runner_kinds, not_before, wait_on_job_id",
		)
		.eq("user_id", userId)
		.in("status", ["pending", "running", "paused"]);
	const { data, error } = await onlyWorkFor(live, onMachine).limit(100);
	if (error) throw new Error(error.message);
	const rows = (data ?? []) as PageQueueRow[];
	const columns = new Map<string, PageJobColumns>();
	for (const row of rows) columns.set(row.id, pageJobColumnsOf(row));
	return { items: sortJobQueue(rows.map((row) => jobQueueItemFromRow(row))), columns };
}

/**
 * The pending rows a page may ask for, in queue order: a prerequisite still
 * live holds a row back, as do the v2 columns (not_before in the future, a
 * wait_on_job_id still live in this queue). No one-render-per-user rule: the
 * v2 claim has none (owner decision, 2026-11-07). Who may take each row
 * (lane, runner_kinds, pins) is the page's and the RPC's to read.
 */
export function pageClaimable(
	items: JobQueueItem[],
	columns: ReadonlyMap<string, PageJobColumns>,
	now: number,
): JobQueueItem[] {
	const live = new Set(items.filter((s) => isLiveJobStatus(s.status)).map((s) => s.id));
	return sortJobQueue(
		items.filter((j) => {
			if (j.status !== "pending" || isBlockedByDependency(j, items)) return false;
			const c = columns.get(j.id);
			if (c?.notBefore) {
				const at = Date.parse(c.notBefore);
				if (Number.isFinite(at) && at > now) return false;
			}
			if (c?.waitOnJobId && c.waitOnJobId !== j.id && live.has(c.waitOnJobId)) return false;
			return true;
		}),
	);
}

// ─── The claim (POST) ───────────────────────────────────────────────────────

/** claim_mcp_jobs_v2 for one row by id, as this page: no grace, no adoption, every pin honoured. */
export function pageClaimParams(claimer: PageClaimer, userId: string, jobId: string): Record<string, unknown> {
	return {
		p_runner_kind: claimer.kind,
		p_instance_id: claimer.instanceId,
		p_lanes: [...claimer.lanes],
		p_limit: 1,
		p_user_id: userId,
		p_grace: null,
		p_adopt: false,
		p_page: true,
		p_skip_user_ids: null,
		p_exclude_ids: null,
		p_job_ids: [jobId],
		p_peek: false,
		p_claimed_by: claimer.deviceId,
	};
}

/**
 * Claim one row. The caller reads the row under this user first: the RPC
 * lets a box page take a row pinned to its box whoever owns it (its user
 * rule gives way to the pin), so the route's user-scoped read is what keeps
 * another user's job out. Should one come back anyway, it is put back.
 */
export async function claimPageJob(
	rpc: PageRpc,
	claimer: PageClaimer,
	userId: string,
	jobId: string,
): Promise<{ row: ClaimRpcRow | null; error: string | null }> {
	const { data, error } = await rpc("claim_mcp_jobs_v2", pageClaimParams(claimer, userId, jobId));
	if (error) return { row: null, error: error.message || "claim_mcp_jobs_v2 failed" };
	const rows = Array.isArray(data) ? (data as ClaimRpcRow[]) : [];
	const owner = pageLeaseOwner(claimer);
	for (const stray of rows.filter((r) => r && r.user_id !== userId)) {
		console.warn(`[mcp/jobs] page claim of ${stray.job_id} returned another user's row; putting it back`);
		await rpc("release_mcp_job", { p_job_id: stray.job_id, p_owner: owner, p_epoch: stray.lease_epoch }).catch(() => null);
	}
	return { row: rows.find((r) => r?.job_id === jobId && r.user_id === userId) ?? null, error: null };
}

function isLane(v: unknown): v is Lane {
	return typeof v === "string" && (LANES as readonly string[]).includes(v);
}

export function pageLeaseFor(row: Pick<ClaimRpcRow, "lane" | "lease_epoch" | "lease_until">, owner: string): PageLease {
	return {
		owner,
		epoch: row.lease_epoch,
		ms: isLane(row.lane) ? laneLeaseMs(row.lane) : LANE_LEASE_MS,
		until: row.lease_until ?? null,
		renewMs: PAGE_RENEW_MS,
	};
}

// ─── Renew and the write fence (PATCH) ──────────────────────────────────────

/** `renew: { epoch, owner? }` or `lease: { owner, epoch }`. Null when the epoch is not a whole number. */
export function parseLeaseRef(v: unknown): LeaseRef | null {
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	const o = v as Record<string, unknown>;
	const epoch = o.epoch;
	if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0 || epoch > 2_147_483_647) return null;
	return { owner: text(o.owner), epoch };
}

export function parseRenewState(v: unknown): RenewState | null {
	return typeof v === "string" && (RENEW_STATES as readonly string[]).includes(v) ? (v as RenewState) : null;
}

/**
 * Renew this user's lease on a row. The row is read under the user first
 * (renew_mcp_job_lease checks the holder, not the user). Without an owner in
 * the request the row's own holder is taken, so the epoch alone fences it;
 * a row nobody holds is not this page's to renew.
 */
export async function renewPageLease(
	supabase: SupabaseClient,
	rpc: PageRpc,
	opts: { jobId: string; userId: string; lease: LeaseRef },
): Promise<{ status: number; body: RenewReply | { error: string } }> {
	const { data: row, error: readError } = await supabase
		.from("mcp_jobs")
		.select("id, lease_owner")
		.eq("id", opts.jobId)
		.eq("user_id", opts.userId)
		.maybeSingle();
	if (readError) return { status: 500, body: { error: readError.message } };
	if (!row) return { status: 200, body: { ok: true, state: "missing", leaseUntil: null, cancelled: false } };
	const owner = opts.lease.owner ?? text((row as { lease_owner?: unknown }).lease_owner);
	if (!owner) return { status: 200, body: { ok: true, state: "lost", leaseUntil: null, cancelled: false } };
	const { data, error } = await rpc("renew_mcp_job_lease", {
		p_job_id: opts.jobId,
		p_owner: owner,
		p_epoch: opts.lease.epoch,
	});
	if (error) return { status: 500, body: { error: error.message } };
	const first = (Array.isArray(data) ? data[0] : data) as { state?: unknown; lease_until?: unknown } | null | undefined;
	const state = parseRenewState(first?.state) ?? "missing";
	return {
		status: 200,
		body: {
			ok: true,
			state,
			leaseUntil: state === "ok" ? text(first?.lease_until) : null,
			cancelled: state === "cancelled",
		},
	};
}
