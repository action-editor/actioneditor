/**
 * Sending a new job to the machines that can run it, instead of waiting for
 * their next poll.
 *
 * After a job row is written, `offerJob` calls `POST <controlUrl>/control/wake`
 * on each machine, up to OFFER_MAX of them, that is up (seen within the
 * presence window), enabled, and of a runner kind that takes the job's lane
 * (lib/mcp/job-lanes.ts runnerKindsFor). The machine answers `received: true`
 * at once and runs its claim loop. The claim is its answer that it has the job:
 * the lease it takes (lib/mcp/job-leases.ts) keeps every other runner off the
 * job, so the site never looks elsewhere while it runs.
 *
 * A machine that does not answer within OFFER_TIMEOUT_MS is marked unhealthy
 * (lib/fleet/registry.ts markUnhealthy). Its next heartbeat puts it back. A
 * machine that answers with an error is left alone: it is up, and the job
 * waits for its poll or for another machine.
 *
 * The polls stay as they are: an offer only makes a machine look sooner, so a
 * failed or skipped offer costs nothing but latency. Machines a person's own
 * tab is the runner for (kind `tab`) and machines with no control address
 * (a desktop app, the AWS GPU panel) are never called.
 */

import { isUserOwnedMachine } from "@/lib/fleet/machine-owner";
import { getServiceSupabase } from "@/lib/supabase/service";
import { laneForTool, type RunnerKind, runnerKindForMachine, runnerKindsFor } from "@/lib/mcp/job-lanes";
import { controlAuthFor, loadMachines, markUnhealthy } from "./registry";
import { type MachineView, PRESENCE_WINDOW_MS } from "./types";

/** How long a machine has to say it received an offer. */
export const OFFER_TIMEOUT_MS = 4_000;
/** At most this many machines are offered one job. */
export const OFFER_MAX = 3;

export interface OfferableJob {
	id: string;
	tool: string;
	args?: Record<string, unknown> | null;
}

export type OfferOutcome = "received" | "refused" | "no_response";

export interface OfferResult {
	instanceId: string;
	outcome: OfferOutcome;
	status?: number;
}

/** The machines a job is offered to: up, enabled, reachable, and of a kind that runs it. */
export function machinesToOffer(
	machines: readonly MachineView[],
	kinds: readonly RunnerKind[],
	now = Date.now(),
	max = OFFER_MAX,
	lane: string | null = null,
): MachineView[] {
	const wanted = new Set(kinds);
	return machines
		.filter((m) => {
			if (!m.enabled || !m.controlUrl) return false;
			if (m.status !== "ready" && m.status !== "degraded") return false;
			if (now - m.lastSeenAt > PRESENCE_WINDOW_MS) return false;
			// Not offered a kind of work it got stuck on (lib/fleet/lane-holds.ts).
			if (lane && m.heldLanes?.includes(lane)) return false;
			const kind = runnerKindForMachine(m);
			// A room or bake wakes only a light editor that is a person's own Space with Blender
			// (studio-space-blender.md stage 4); the relay holds the job for its owner's (holdForOwnCloud).
			if (lane === "blender" && kind === "box_chrome_light" && !(isUserOwnedMachine(m) && m.features?.comfy_set_cuboid === "pass")) return false;
			return kind != null && kind !== "tab" && wanted.has(kind);
		})
		.sort((a, b) => a.contexts - b.contexts || b.lastSeenAt - a.lastSeenAt)
		.slice(0, max);
}

/** One offer: the machine's answer, or no_response when it does not answer in time. */
export async function offerTo(
	machine: Pick<MachineView, "instanceId" | "controlUrl" | "controlToken">,
	job: OfferableJob,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = OFFER_TIMEOUT_MS,
): Promise<OfferResult> {
	const token = controlAuthFor(machine);
	if (!machine.controlUrl || !token) return { instanceId: machine.instanceId, outcome: "refused" };
	try {
		const res = await fetchImpl(`${machine.controlUrl.replace(/\/$/, "")}/control/wake`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
			body: JSON.stringify({ jobId: job.id, tool: job.tool }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return { instanceId: machine.instanceId, outcome: "refused", status: res.status };
		const body = (await res.json().catch(() => null)) as { received?: unknown } | null;
		return { instanceId: machine.instanceId, outcome: body?.received === true ? "received" : "refused", status: res.status };
	} catch {
		return { instanceId: machine.instanceId, outcome: "no_response" };
	}
}

/** Offer a job now and wait for the answers. Never throws. */
export async function offerJobNow(job: OfferableJob, deps: { machines?: MachineView[]; fetchImpl?: typeof fetch } = {}): Promise<OfferResult[]> {
	try {
		const kinds = runnerKindsFor(job.tool, job.args ?? null).filter((k) => k !== "tab");
		if (!kinds.length) return [];
		const supabase = getServiceSupabase();
		const machines = deps.machines ?? (await loadMachines(supabase));
		const targets = machinesToOffer(machines, kinds, Date.now(), OFFER_MAX, laneForTool(job.tool, job.args ?? null));
		const results = await Promise.all(targets.map((m) => offerTo(m, job, deps.fetchImpl)));
		for (const r of results) {
			if (r.outcome === "no_response") {
				await markUnhealthy(r.instanceId, `did not answer a job offer for ${job.tool} (${job.id})`, supabase).catch(() => {});
			}
		}
		return results;
	} catch (e) {
		console.warn("[job-offer] failed:", e instanceof Error ? e.message : e);
		return [];
	}
}

/** Offer a job after the reply is sent, so the caller never waits on a machine. */
export function offerJob(job: OfferableJob | null | undefined): void {
	if (!job?.id || !job.tool) return;
	const work = offerJobNow(job);
	void import("@/src/web/http")
		.then(({ after }) => after(() => work))
		.catch(() => {
			// Outside a request (a script, a test): the offer runs on as it is.
		});
}
