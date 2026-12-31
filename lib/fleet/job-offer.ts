/**
 * Calling machines: the machines that can run a new job hear of it at once, instead of at their
 * next ask.
 *
 * After a job row is written, `offerJob` calls `POST <address>/control/wake` on each machine, up to
 * OFFER_MAX of them, that is up (lib/fleet/quiet.ts lastHeardAt), enabled, of a runner kind that
 * takes the job's lane (lib/mcp/job-lanes.ts runnerKindsFor), and that may be handed this person's
 * work (lib/fleet/machine-owner.ts) by their plan (machinesThatMayRun). A pinned job is offered to its
 * machine only, and one for a page that is open to none: the page asks by itself. The machine
 * answers `received: true` at once and runs its claim loop. The claim is its answer that it has the
 * job: the lease it takes (lib/mcp/job-leases.ts) keeps every other runner off the job, so the site
 * never looks elsewhere while it runs.
 *
 * A machine that does not answer within OFFER_TIMEOUT_MS is marked unhealthy
 * (lib/fleet/registry.ts markUnhealthy). Its next heartbeat puts it back. One that answers with an
 * error is left alone: it is up, and the job waits for its next ask or for another machine. A
 * machine that was told to be silent is called twice, and counts as down after a second error too
 * (wakeMachine): it may be up all the same, but it says nothing by itself for minutes. A job that
 * was named to a machine only because it was up goes to any other then (offerJobNow), and whoever
 * names one that rests makes sure of it first (machinesStillThere).
 *
 * A failed or skipped offer costs time only: a machine that is not silent asks by itself, and
 * the upkeep pass calls the silent ones for a job that waits, those that did not answer included
 * (lib/fleet/quiet-wake.ts). Machines a
 * person's own tab is the runner for (kind `tab`) and machines with no address (a desktop app, the
 * AWS GPU panel, a RunPod pod, a Modal app) are never called. A HighLevel workflow's job is offered
 * only to the machines its stamp names, and no other job to those (lib/fleet/workflow-stamp.ts). When
 * none of them took the call, its Space is woken or its pool gets a machine, at once.
 */

import { jobsForSharedMachines } from "@/lib/fleet/entitlement-gate";
import { isUserOwnedMachine, machineMayServeUser, machineOwnedOrShared } from "@/lib/fleet/machine-owner";
import { ownMachineTakes } from "@/lib/fleet/own-gpu";
import { BROWSER_EDITOR_SESSION_TOOLS, editorScanKeepsRow } from "@/lib/fleet/pending-scan";
import { forAnOpenPage } from "@/lib/fleet/quiet";
import { getServiceSupabase } from "@/lib/supabase/service";
import { laneForTool, type RunnerKind, runnerKindForMachine, runnerKindsFor } from "@/lib/mcp/job-lanes";
import { ownCloudControlTargets, spacePassFor } from "./own-cloud";
import { OWN_CLOUD_REDIRECT, type OwnCloudTarget, ownCloudHeaders } from "./own-cloud-hosts";
import { controlAuthFor, loadMachines, markUnhealthy } from "./registry";
import { isHardPin, pinOf } from "./retry-pin";
import { type MachineView, PRESENCE_WINDOW_MS } from "./types";
import { isWorkflowMachineId, machineInWorkflowTarget, WORKFLOW_MACHINE_ARG } from "./workflow-stamp";

/** How long a machine has to say it received an offer. */
export const OFFER_TIMEOUT_MS = 4_000;
/** At most this many machines are offered one job. */
export const OFFER_MAX = 3;

export interface OfferableJob {
	id: string;
	tool: string;
	/** Whose job it is. */
	userId: string | null;
	args?: Record<string, unknown> | null;
}

export type OfferOutcome = "received" | "refused" | "no_response";

export interface OfferResult {
	instanceId: string;
	outcome: OfferOutcome;
	/** Missing when nothing was called: the machine has no address or key. */
	status?: number;
	/** This very machine answered, so the site can call it (`worker_instances.reached_at`). */
	reached?: boolean;
	/** The machine was not found there, and counts as down (wakeMachine). */
	gone?: boolean;
}

type CallableMachine = Pick<MachineView, "instanceId" | "provider" | "dedicatedUserId" | "controlUrl" | "controlToken">;

/** Whether the site has an address for this machine. A Space's is on its connection, not on its row (controlCallFor). */
export function hasAddress(m: Pick<MachineView, "instanceId" | "provider" | "controlUrl">): boolean {
	if (m.provider === "hf_space") return true;
	// A workflow's SaladCloud machine has none: loadMachines fills in that of this site's own
	// Salad group, which would be asked in its place and the machine marked unhealthy for the answer.
	return Boolean(m.controlUrl) && !(m.provider === "salad" && isWorkflowMachineId(m.instanceId));
}

/** The Space or pool a HighLevel workflow's job waits for. Read as written: an offer only wakes a machine, and its claim checks the stamp's signature. */
function stampedFor(args: Record<string, unknown> | null): string | null {
	const stamp = args?.[WORKFLOW_MACHINE_ARG] as { instance?: unknown } | null | undefined;
	return typeof stamp?.instance === "string" ? stamp.instance : null;
}

/**
 * The kinds of machine a job is offered to, the ones it is meant for first. An edit tool that is the tab's alone is an
 * editor machine's as well once it names an edit: the machine opens that edit's page again, and the page runs it
 * (lib/fleet/pending-scan.ts BROWSER_EDITOR_SESSION_TOOLS).
 */
export function kindsToOffer(tool: string, args: Record<string, unknown> | null): RunnerKind[] {
	const ofAnEdit = (BROWSER_EDITOR_SESSION_TOOLS as readonly string[]).includes(tool) && editorScanKeepsRow({ tool, args });
	if (ofAnEdit && args?.__tabOnly !== true) return ["box_chrome", "box_chrome_light"];
	return runnerKindsFor(tool, args).filter((kind) => kind !== "tab");
}

/** The machines a job is offered to: up, enabled, reachable, of a kind that runs it, and not somebody else's. `args`, `userId`: the job's. */
export function machinesToOffer(
	machines: readonly MachineView[],
	kinds: readonly RunnerKind[],
	now = Date.now(),
	max = OFFER_MAX,
	lane: string | null = null,
	args: Record<string, unknown> | null = null,
	userId: string | null = null,
): MachineView[] {
	const wanted = new Set(kinds);
	const pin = pinOf(args);
	const forWorkflow = args?.[WORKFLOW_MACHINE_ARG] !== undefined;
	const target = stampedFor(args);
	return machines
		.filter((m) => {
			if (forWorkflow ? !machineInWorkflowTarget(m.instanceId, target) : isWorkflowMachineId(m.instanceId)) return false;
			if (pin && m.instanceId !== pin) return false;
			if (!machineMayServeUser(m, userId, { pinnedHere: pin !== null, workflowHere: forWorkflow })) return false;
			if (!m.enabled || !hasAddress(m)) return false;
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

/** A person's own Space, or a HighLevel workflow's: Hugging Face lets in only a call with a pass from the sign-in on its connection. */
async function spaceTarget(machine: CallableMachine, now: number): Promise<OwnCloudTarget | null> {
	const supabase = getServiceSupabase();
	const { instanceId, dedicatedUserId, controlToken } = machine;
	if (!isWorkflowMachineId(instanceId)) {
		// Up or not: the call finds out.
		const [own] = dedicatedUserId ? await ownCloudControlTargets(supabase, dedicatedUserId, now, undefined, instanceId) : [];
		return own ?? null;
	}
	const { workflowSpaceAddress } = await import("@/integrations/highlevel-workflows");
	const at = controlToken ? await workflowSpaceAddress(supabase, instanceId) : null;
	if (!at || !controlToken) return null;
	return { instanceId, url: at.url, token: controlToken, pass: await spacePassFor(instanceId, at.url, now, async () => at.token) };
}

/** How the site calls a machine's /control routes: the address, the headers and what to do with a redirect. Null for a machine it cannot call. */
export async function controlCallFor(
	machine: CallableMachine,
	now = Date.now(),
): Promise<{ url: string; headers: Record<string, string>; redirect: RequestRedirect } | null> {
	if (machine.provider === "hf_space") {
		const target = await spaceTarget(machine, now);
		return target && { url: target.url, headers: ownCloudHeaders(target), redirect: OWN_CLOUD_REDIRECT };
	}
	const token = controlAuthFor(machine);
	if (!machine.controlUrl || !hasAddress(machine) || !token) return null;
	return { url: machine.controlUrl.replace(/\/$/, ""), headers: ownCloudHeaders({ token }), redirect: "follow" };
}

/** What `work` gives, or null when it fails or takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => {
		timer = setTimeout(resolve, ms, null);
	});
	return Promise.race([work.catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** One call: the machine's answer, or no_response when it does not answer in time. `job`: what it is called for, if one job. */
export async function offerTo(
	machine: CallableMachine,
	job: Pick<OfferableJob, "id" | "tool"> | null,
	fetchImpl: typeof fetch = fetch,
	timeoutMs = OFFER_TIMEOUT_MS,
): Promise<OfferResult> {
	const { instanceId } = machine;
	const call = await within(timeoutMs, controlCallFor(machine));
	if (!call) return { instanceId, outcome: "refused" };
	try {
		const res = await fetchImpl(`${call.url}/control/wake`, {
			method: "POST",
			headers: call.headers,
			redirect: call.redirect,
			body: JSON.stringify(job ? { jobId: job.id, tool: job.tool } : {}),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return { instanceId, outcome: "refused", status: res.status };
		const body = (await res.json().catch(() => null)) as { received?: unknown; instanceId?: unknown } | null;
		if (body?.received !== true) return { instanceId, outcome: "refused", status: res.status };
		// Any machine of a SaladCloud group answers at the group's address.
		const reached = body.instanceId === instanceId && machine.provider !== "salad";
		return { instanceId, outcome: "received", status: res.status, ...(reached ? { reached } : {}) };
	} catch {
		return { instanceId, outcome: "no_response" };
	}
}

/** Whether a machine says nothing by itself now, so that only a call shows whether it is there. Not one of a SaladCloud group: any of them answers at its address. */
function isSilent(machine: Pick<MachineView, "provider" | "quietUntil">): boolean {
	return machine.provider !== "salad" && (machine.quietUntil ?? 0) > Date.now();
}

/**
 * Calls a machine and keeps on its row what the answer showed. Its own answer: the site can call it.
 * No answer: it is unhealthy. For a machine that was told to be silent any other answer (a gateway's
 * error, a sleeping Space's page) says the same, once a second call got no better one; a different
 * machine at its address says that the site cannot call it.
 */
export async function wakeMachine(
	supabase: ReturnType<typeof getServiceSupabase>,
	machine: MachineView,
	job: Pick<OfferableJob, "id" | "tool"> | null,
	fetchImpl?: typeof fetch,
): Promise<OfferResult> {
	const { instanceId, quietUntil } = machine;
	const silent = isSilent(machine);
	const failed = (r: OfferResult) => r.outcome === "no_response" || (silent && r.outcome === "refused" && r.status !== undefined);
	const call = () => offerTo(machine, job, fetchImpl);
	let r = await call();
	// Nothing else tells a silent machine: one call lost on its way is not the last.
	if (silent && failed(r)) r = await call();
	if (failed(r)) {
		const why = r.outcome === "no_response" ? "did not answer" : `gave the answer ${r.status} to`;
		await markUnhealthy(instanceId, `${why} ${job ? `a job offer for ${job.tool} (${job.id})` : "a call"}`, supabase, quietUntil).catch(() => {});
		return { ...r, gone: true };
	}
	// Missing on a database that does not have these columns yet.
	if (quietUntil === undefined) return r;
	const row = (fields: Record<string, string | null>) => supabase.from("worker_instances").update(fields).eq("instance_id", instanceId);
	if (r.reached) await row({ reached_at: new Date().toISOString() });
	else if (silent && r.outcome === "received") await row({ quiet_until: null, reached_at: null }).eq("quiet_until", new Date(quietUntil ?? 0).toISOString());
	return r;
}

/** Calls a machine that was told to be silent, so that it asks now for what was just written for it. */
export async function wakeIfSilent(supabase: ReturnType<typeof getServiceSupabase>, machine: MachineView): Promise<void> {
	if ((machine.quietUntil ?? 0) > Date.now()) await wakeMachine(supabase, machine, null);
}

/**
 * The machines without those that count as up only because they were told to be silent, and are gone. Only the one that
 * `pick` chooses is called, then its next choice, until one is there or it chooses none. For work that is given to one
 * machine by name, and for an answer that depends on whether one is up: nothing else would tell for minutes.
 */
export async function machinesStillThere(
	supabase: ReturnType<typeof getServiceSupabase>,
	machines: MachineView[],
	pick: (machines: MachineView[]) => MachineView | null | undefined,
	fetchImpl?: typeof fetch,
): Promise<MachineView[]> {
	for (let left = machines; ; ) {
		const chosen = pick(left);
		if (!chosen || !isSilent(chosen) || !(await wakeMachine(supabase, chosen, null, fetchImpl)).gone) return left;
		left = left.filter((m) => m !== chosen);
	}
}

/**
 * Takes the name of a machine that is gone off a waiting job, and offers the job to any other that may run it. Not when
 * the work belongs to that machine: an open edit or a test of it (isHardPin), a HighLevel workflow's step, or a machine
 * of the person's own (own-cloud.ts sweepOwnCloudHolds gives back what is held for one).
 */
export async function offerToOthers(job: OfferableJob, gone: MachineView, fetchImpl?: typeof fetch): Promise<OfferResult[]> {
	const args = job.args ?? {};
	if (pinOf(args) !== gone.instanceId || isHardPin(args) || args[WORKFLOW_MACHINE_ARG] !== undefined || isUserOwnedMachine(gone)) return [];
	const { __instanceId: _gone, instanceId: _named, ...rest } = args;
	const { data } = await getServiceSupabase()
		.from("mcp_jobs")
		.update({ args: rest, instance_id: null, updated_at: new Date().toISOString() })
		.eq("id", job.id)
		.eq("status", "pending")
		.select("id");
	return data?.length ? offerJobNow({ ...job, args: rest }, { fetchImpl }) : [];
}

/**
 * The machines that would be given this job when they ask. One that is not the person's own is given only what their
 * plan, credits or key cover and their own GPU machine leaves (lib/fleet/entitlement-gate.ts). A HighLevel workflow's
 * job goes by its stamp, whatever anybody's plan is.
 */
async function machinesThatMayRun(job: OfferableJob, machines: MachineView[]): Promise<MachineView[]> {
	const { id, tool, userId } = job;
	const args = job.args ?? {};
	if (!userId || stampedFor(args)) return machines;
	const given = await jobsForSharedMachines([{ id, tool, userId, args }], (j) => ownMachineTakes(machines, j, "", Date.now()));
	return given.size > 0 ? machines : machines.filter((m) => machineOwnedOrShared(m, userId));
}

/** Offer a job now and wait for the answers. Never throws. */
export async function offerJobNow(job: OfferableJob, deps: { machines?: MachineView[]; fetchImpl?: typeof fetch } = {}): Promise<OfferResult[]> {
	try {
		const args = job.args ?? null;
		const kinds = kindsToOffer(job.tool, args);
		if (!kinds.length || forAnOpenPage(job.tool, args ?? {})) return [];
		const supabase = getServiceSupabase();
		const machines = await machinesThatMayRun(job, deps.machines ?? (await loadMachines(supabase)));
		const target = stampedFor(args);
		if (!machines.length && !target) return [];
		const targets = machinesToOffer(machines, kinds, Date.now(), OFFER_MAX, laneForTool(job.tool, args), args, job.userId);
		// The kinds are the ones it is meant for. A silent machine of another kind may be given it all the same (quiet.ts takesJob).
		const look = targets.length ? null : callForNewJobs();
		const offers = await Promise.all(targets.map((m) => wakeMachine(supabase, m, job, deps.fetchImpl)));
		if (target && !offers.some((o) => o.outcome === "received")) {
			await (await import("@/integrations/highlevel-workflows")).startWorkflowMachine(supabase, target);
		}
		const gone = targets.filter((_, i) => offers[i]?.gone);
		for (const m of gone) offers.push(...(await offerToOthers(job, m, deps.fetchImpl)));
		await look;
		return offers;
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

/** A row for `mcp_jobs`. One that is not `pending` was written as ended (lib/mcp/own-machine-writing.ts). */
export interface NewJobRow {
	user_id: string;
	tool: string;
	args: Record<string, unknown>;
	status: string;
	attempts: number;
	error?: string;
	updated_at?: string;
	finished_at?: string;
}

/** How long a look waits for more jobs to be written. Tests set it lower. */
export const LOOK = { afterMs: 1_000 };

/** How often a look was asked for, and how many of those times the last one that began answers. */
let asked = 0;
let answered = 0;

/**
 * Calls the silent machines that the jobs written now are for, where many are written: one look for all that come
 * within a second. Each call waits that second itself, for the host can end the request that another one waits in, and
 * its timer with it. Never throws.
 */
export function callForNewJobs(): Promise<void> {
	const mine = ++asked;
	const look = new Promise((begin) => setTimeout(begin, LOOK.afterMs))
		.then(async () => {
			// A look that has begun since then reads this job too.
			if (answered >= mine) return;
			answered = asked;
			const { wakeQuietMachines } = await import("./quiet-wake");
			await wakeQuietMachines(getServiceSupabase(), true);
		})
		.catch((e) => console.warn("[job-offer] silent machines not called:", e instanceof Error ? e.message : e));
	void import("@/src/web/http")
		.then(({ after }) => after(() => look))
		.catch(() => {
			// Outside a request, as in offerJob.
		});
	return look;
}

/**
 * Writes a job straight into the table, for code that calls no tool and waits for no answer. Often
 * many in a row, so they are not offered one by one. Answers as the insert does.
 */
export async function insertJob(supabase: Pick<ReturnType<typeof getServiceSupabase>, "from">, row: NewJobRow) {
	const written = await supabase.from("mcp_jobs").insert(row).select("id").maybeSingle();
	if (written.data?.id && row.status === "pending") callForNewJobs();
	return written;
}
