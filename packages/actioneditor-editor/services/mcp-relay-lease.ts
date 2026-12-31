/**
 * mcp-relay-lease.ts — The relay's side of the v2 page claim (routing design
 * §5 T13; the server is lib/mcp/page-claim-v2.ts): the lease a claim hands
 * this page, how often to renew it, what a renew reply means, which writes
 * carry the lease, and whether a pending row's lane columns let this page
 * take it. Pure and import-free, so it runs in the bundle, in tests, and as
 * the reading public/mcp/job-heartbeat-worker.js mirrors.
 */

/** The lease a v2 claim returns beside the job (lib/mcp/page-claim-v2.ts pageLeaseFor). */
export interface JobLease {
	owner: string;
	epoch: number;
	/** The lease's length on the server (the lane's: 2 min, 3 for a transcript). */
	ms: number;
	until: string | null;
	/** How often the server asks for a renew. */
	renewMs: number;
}

/** What a renew and a holder's write send back: who holds it, at which claim. */
export interface LeaseRef {
	owner: string;
	epoch: number;
}

/** The job list's `claimV2`: the server takes this page for this runner kind and these lanes. */
export interface PageClaimV2 {
	runnerKind: string;
	lanes: string[];
}

/** Once a minute (§3.2). */
export const RELAY_RENEW_INTERVAL_MS = 60_000;
/** Never more often than this, whatever a short lease says. */
export const RELAY_RENEW_MIN_MS = 15_000;
const DEFAULT_LEASE_MS = 120_000;

function positive(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** The claim reply's `lease`, or null when the claim was v1 (no lease to renew). */
export function parseJobLease(v: unknown): JobLease | null {
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	const o = v as Record<string, unknown>;
	const owner = typeof o.owner === "string" ? o.owner.trim() : "";
	const epoch = o.epoch;
	if (!owner || typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 0) return null;
	return {
		owner,
		epoch,
		ms: positive(o.ms) ?? DEFAULT_LEASE_MS,
		until: typeof o.until === "string" ? o.until : null,
		renewMs: positive(o.renewMs) ?? RELAY_RENEW_INTERVAL_MS,
	};
}

export function leaseRef(lease: Pick<JobLease, "owner" | "epoch">): LeaseRef {
	return { owner: lease.owner, epoch: lease.epoch };
}

/**
 * How often to renew: the server's cadence, at most half the lease (so one
 * lost renew never lets it lapse), at most once a minute and at least every
 * 15 s.
 */
export function leaseRenewIntervalMs(lease: Pick<JobLease, "ms" | "renewMs">): number {
	const base = Math.min(positive(lease.renewMs) ?? RELAY_RENEW_INTERVAL_MS, RELAY_RENEW_INTERVAL_MS);
	const half = Math.floor((positive(lease.ms) ?? DEFAULT_LEASE_MS) / 2);
	return Math.max(RELAY_RENEW_MIN_MS, Math.min(base, half));
}

/** The job list's `claimV2`, or null when the server keeps this page on v1. */
export function parsePageClaimV2(v: unknown): PageClaimV2 | null {
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	const o = v as Record<string, unknown>;
	if (o.enabled !== true || typeof o.runnerKind !== "string" || !o.runnerKind || !Array.isArray(o.lanes)) return null;
	return { runnerKind: o.runnerKind, lanes: o.lanes.filter((l): l is string => typeof l === "string") };
}

/**
 * The lane columns' answer for a pending row: true or false when the server
 * has this page on v2 and the row carries its lane and runner kinds (the
 * lanes migration's trigger fills them from the tool and the stamps); null
 * otherwise, and the stamps decide as they always have.
 */
export function columnsAllowJob(
	job: { lane?: unknown; runner_kinds?: unknown },
	claim: PageClaimV2 | null | undefined,
): boolean | null {
	if (!claim) return null;
	const lane = typeof job.lane === "string" && job.lane ? job.lane : null;
	if (!lane || !Array.isArray(job.runner_kinds)) return null;
	return job.runner_kinds.includes(claim.runnerKind) && claim.lanes.includes(lane);
}

/**
 * What a renew reply means for the work: `cancelled` (the X on its row),
 * `lost` (another holder has it, it finished or failed under this page, or
 * it is gone), or `keep` (renewed, paused, or no answer: a network blip is
 * not a reason to stop).
 */
export type RenewVerdict = "keep" | "cancelled" | "lost";

export function renewVerdict(reply: unknown): RenewVerdict {
	if (!reply || typeof reply !== "object") return "keep";
	const o = reply as { state?: unknown; cancelled?: unknown };
	if (o.cancelled === true || o.state === "cancelled") return "cancelled";
	if (o.state === "lost" || o.state === "done" || o.state === "error" || o.state === "missing") return "lost";
	return "keep";
}

/** A holder's write to its row: progress, a result, an error or a status (not a renew). */
export function isHolderWrite(body: Record<string, unknown>): boolean {
	if (body.renew !== undefined) return false;
	return (
		body.progress !== undefined || body.result !== undefined || body.error !== undefined || body.status !== undefined
	);
}

/** A held lease rides on every holder write, so a page that lost the row writes nothing over the new holder. */
export function withLeaseFence(
	body: Record<string, unknown>,
	lease: Pick<JobLease, "owner" | "epoch"> | null | undefined,
): Record<string, unknown> {
	if (!lease || body.lease !== undefined || !isHolderWrite(body)) return body;
	return { ...body, lease: leaseRef(lease) };
}

/** Waits between the tries of a finish the site did not answer, as a machine's own (workers/ai-image-video/src/wake-cadence.mjs). */
const FINISH_AGAIN_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];

/** The waits for work that took this long. A wait longer than the work took is left out: doing it again is quicker. */
export function finishAgainMs(tookMs: number): number[] {
	return FINISH_AGAIN_MS.filter((ms, i) => i === 0 || ms <= tookMs);
}

/** The site neither took nor refused a write: no answer (0), too many at once, or a fault of its own. */
export function siteDidNotAnswer(status: number): boolean {
	return status === 0 || status === 408 || status === 429 || status >= 500;
}

/** The job list this page asks for: the server reads who is asking to decide v1 or v2. */
export function relayJobsUrl(page: { worker: boolean; instanceId?: string | null }): string {
	const params = new URLSearchParams({ worker: page.worker ? "1" : "0" });
	const instanceId = typeof page.instanceId === "string" ? page.instanceId.trim() : "";
	if (page.worker && instanceId) params.set("instanceId", instanceId);
	return `/api/mcp/jobs?${params.toString()}`;
}
