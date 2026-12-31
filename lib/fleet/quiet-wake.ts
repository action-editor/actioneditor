/**
 * Idle machines that send nothing for a while, the half that reads, writes and calls. The rules
 * are in lib/fleet/quiet.ts. Server only.
 *
 * A machine is told how long when it asks and nothing waits for it (grantQuiet), and its next ask
 * that is answered otherwise takes that back (endQuiet). Meanwhile a new job is offered to it like
 * to any other (lib/fleet/job-offer.ts), and the upkeep pass calls it for a job that waits without
 * having been offered, or whose offer got lost (wakeQuietMachines). The site must have reached it
 * once for that: a machine it cannot call is quiet for a minute only.
 */

import type { getServiceSupabase } from "@/lib/supabase/service";
import { splitOwnKeyJobs } from "@/lib/llm/own-keys/job-gate";
import { ownKeyUseForTool } from "@/lib/llm/own-keys/job-tools";
import { failedJobsToRunAgain, runFailedJobsAgain } from "@/lib/mcp/job-staleness";
import { runnerKindForMachine } from "@/lib/mcp/job-lanes";
import { siteSettings } from "@/lib/site/settings";
import { failRefusedJobs, jobsForSharedMachines, tabCanRun, uncoveredJobs } from "./entitlement-gate";
import { hasAddress, kindsToOffer, type OfferableJob, OFFER_MAX, offerTo, offerToOthers, wakeMachine } from "./job-offer";
import { filterRowsForMachine, isUserOwnedMachine, machineOwnedOrShared } from "./machine-owner";
import { ownMachineTakes } from "./own-gpu";
import { rowInScans, toolInScans } from "./pending-scan";
import { type JobRow, QUIET_MS, type QuietMachine, quietMsFor, reachedSinceStart, scansOf, takesJob, tabsTurnIsOver, waitsFor } from "./quiet";
import { asMachine, loadMachines } from "./registry";
import { pinOf } from "./retry-pin";
import { withSpaceBorrowers } from "./shared-space";
import { SALAD_TRANSCRIBE_TOOLS } from "./transcribe-replica";
import { type MachineView, type PendingJob, PRESENCE_WINDOW_MS } from "./types";
import { orphanSaladJobs, type RunningJobRow, SALAD_VISION_TOOLS, VISION_ORPHAN_AFTER_MS } from "./vision-replica";
import { hasWorkflowMachineArg, isWorkflowMachineId } from "./workflow-stamp";

type Supabase = ReturnType<typeof getServiceSupabase>;

const iso = (ms: number) => new Date(ms).toISOString();

// ─── A machine that asks ────────────────────────────────────────────────────

/**
 * Lets a machine be quiet and answers for how long (ms), or null when it is to go on asking. The
 * caller has made sure that nothing waits for it. `upMs`: how long ago the machine started.
 */
export async function grantQuiet(supabase: Supabase, machine: MachineView, upMs: number, now: number): Promise<number | null> {
	// A database without the columns, or the site's owner has every machine go on asking.
	if (machine.quietUntil === undefined || !siteSettings().quietMachines) return null;
	// Run later calls start on traffic (lib/fleet/upkeep.ts), and this machine's next ask may be the only one.
	const { data: due, error: unread } = await supabase
		.from("scheduled_tool_calls")
		.select("scheduled_for")
		.eq("status", "scheduled")
		.order("scheduled_for", { ascending: true })
		.limit(1);
	if (unread) return null;
	const reached = reachedSinceStart(machine, upMs, now);
	const nextDueAt = due?.[0] ? Date.parse(String(due[0].scheduled_for)) : null;
	// One that is turned off is called for nothing, yet it is still given some work when it asks: the
	// edits it holds, and the transcripts of a transcription machine.
	const quietMs = quietMsFor({ reached: reached && machine.enabled, nextDueAt, now });
	const { data: granted, error } = await supabase
		.from("worker_instances")
		// A claim writes no report of its own (lib/fleet/claim-v2.ts).
		.update({ quiet_until: iso(now + quietMs), last_seen_at: iso(now) })
		.eq("instance_id", machine.instanceId)
		.in("status", ["ready", "degraded"])
		.select("instance_id");
	if (error || !granted?.length) return null;
	if (!reached) callAfterReply(supabase, machine, upMs, now);
	return quietMs;
}

/**
 * A machine that was quiet asks again and is not told to be quiet once more: it counts by its reports
 * from now on, so one that dies with a job is seen to be gone as fast as ever. `machine`: as its row
 * was when it asked. Costs nothing for a machine that was not quiet. Never throws.
 */
export async function endQuiet(supabase: Supabase, machine: Pick<MachineView, "instanceId" | "quietUntil">, now: number): Promise<void> {
	if (!machine.quietUntil || machine.quietUntil <= now) return;
	try {
		await supabase.from("worker_instances").update({ quiet_until: null, last_seen_at: iso(now) }).eq("instance_id", machine.instanceId);
	} catch (e) {
		console.warn("[quiet] not taken back:", e instanceof Error ? e.message : e);
	}
}

/** A machine that does not answer its first call is not called again sooner than this. */
const CALL_AGAIN_MS = 10 * 60_000;
/** When this process last called a machine to see whether it can. */
const calledAt = new Map<string, number>();

/** Calls a machine the site has not reached since it started, once the reply is sent. */
function callAfterReply(supabase: Supabase, machine: MachineView, upMs: number, now: number): void {
	if (machine.provider === "salad" || !hasAddress(machine)) return;
	// A free Space falls asleep only while nobody calls it: this call belongs to its start.
	if (machine.provider === "hf_space" && upMs > CALL_AGAIN_MS) return;
	if ((calledAt.get(machine.instanceId) ?? 0) > now - Math.min(upMs, CALL_AGAIN_MS)) return;
	calledAt.set(machine.instanceId, now);
	const call = async () => {
		const { reached } = await offerTo(machine, null);
		if (reached) await supabase.from("worker_instances").update({ reached_at: iso(Date.now()) }).eq("instance_id", machine.instanceId);
	};
	void import("@/src/web/http")
		.then(({ after }) => after(call))
		// Outside a request (a script, a test).
		.catch(call);
}

// ─── What waits ─────────────────────────────────────────────────────────────

/** Waiting jobs looked at in one read, the last touched first: what a machine is quiet for has changed since. The oldest may be jobs that no machine is given and that nothing ends. */
const WAITING_LIMIT = 500;
/** Of those, the ones whose arguments are read. */
const ARGS_LIMIT = 100;

/** The rows as they are, those marked that their person's own AI key answers and that person's own machine could take. */
async function withOwnKeys<T extends JobRow>(supabase: Supabase, rows: readonly T[], machines: readonly QuietMachine[]): Promise<T[]> {
	const own = machines.filter(isUserOwnedMachine);
	const jobs = rows
		.filter((row) => ownKeyUseForTool(String(row.tool ?? "")) !== null && own.some((m) => filterRowsForMachine(m, [row]).length > 0))
		.map((row) => ({ row, userId: String(row.user_id ?? ""), tool: String(row.tool), args: (row.args ?? {}) as Record<string, unknown> }));
	const answered = new Set(jobs.length > 0 ? [...(await splitOwnKeyJobs(jobs, supabase)).keyed].map((job) => job.row) : []);
	return rows.map((row) => (answered.has(row) ? { ...row, ownKeyAnswers: true } : row));
}

/**
 * The rows as they are, those marked that only a machine of their person's own is given: this site does not run that
 * kind of work, neither a plan nor credits nor a key of theirs covers it, or their own GPU machine is up and takes it.
 */
async function withPlans<T extends JobRow>(rows: readonly T[], machines: readonly QuietMachine[], fleet: () => Promise<MachineView[]>, now: number): Promise<T[]> {
	const shared = machines.filter((m) => !isWorkflowMachineId(m.instanceId));
	const jobs = rows
		.filter((row) => shared.some((m) => !machineOwnedOrShared(m, String(row.user_id ?? "")) && waitsFor(m, row, now)))
		.map((row) => ({ row, id: String(row.id ?? ""), userId: String(row.user_id ?? ""), tool: String(row.tool), args: (row.args ?? {}) as Record<string, unknown> }));
	if (jobs.length === 0) return [...rows];
	const all = await fleet().catch(() => []);
	const given = await jobsForSharedMachines(jobs, (job) => ownMachineTakes(all, job, "", now));
	const others = new Set(jobs.filter((job) => !given.has(job)).map((job) => job.row));
	return rows.map((row) => (others.has(row) ? { ...row, ownMachinesOnly: true } : row));
}

/** The rows with what the rules of quiet.ts need besides them, for these machines. `fleet`: every machine there is. */
export async function withMarks<T extends JobRow>(supabase: Supabase, rows: readonly T[], machines: readonly QuietMachine[], fleet: () => Promise<MachineView[]>, now: number): Promise<T[]> {
	return withPlans(await withOwnKeys(supabase, rows, machines), machines, fleet, now);
}

/** The waiting jobs these machines' scans bring, touched `since` then if it is given. Null when they could not be read. */
async function waitingRows(
	supabase: Supabase,
	machines: readonly QuietMachine[],
	fleet: () => Promise<MachineView[]>,
	now: number,
	since?: number,
): Promise<Array<JobRow & { id: string }> | null> {
	const waiting = supabase.from("mcp_jobs").select("id, tool, tab_only:args->>__tabOnly").eq("status", "pending");
	const { data, error } = await (since === undefined ? waiting : waiting.gt("updated_at", iso(since)))
		.order("updated_at", { ascending: false })
		.limit(WAITING_LIMIT);
	if (error || !data) return null;
	const scans = machines.map(scansOf);
	const ids = data.filter((r) => r.tab_only !== "true" && scans.some((s) => toolInScans(s, String(r.tool ?? "")))).map((r) => String(r.id));
	if (ids.length === 0) return [];
	const { data: rows, error: unread } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, created_at")
		.in("id", ids.slice(0, ARGS_LIMIT))
		.eq("status", "pending");
	return unread ? null : withMarks(supabase, (rows ?? []) as Array<JobRow & { id: string }>, machines, fleet, now);
}

/** A job of the scheduler's lists, as the rules of quiet.ts read it. */
export function rowOf(job: Pick<PendingJob, "userId" | "tool" | "args">): JobRow {
	return { user_id: job.userId, tool: job.tool, args: job.args };
}

/** Running transcriptions and vision jobs that look dead: a machine that asks is given them (orphanSaladJobs). Null when they could not be read. */
async function deadJobs(supabase: Supabase, fleet: () => Promise<MachineView[]>, now: number): Promise<Array<JobRow & { id: string }> | null> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, instance_id, created_at, updated_at, queue_position")
		.eq("status", "running")
		.in("tool", [...SALAD_TRANSCRIBE_TOOLS, ...SALAD_VISION_TOOLS])
		.lt("updated_at", iso(now - VISION_ORPHAN_AFTER_MS))
		.limit(60);
	if (error || !data) return null;
	if (data.length === 0) return [];
	const { transcribe, vision } = orphanSaladJobs(data as unknown as RunningJobRow[], await fleet(), now);
	return [...transcribe, ...vision].map((j) => ({ ...rowOf(j), id: j.id ?? "" }));
}

/** Whether nothing waits for this machine: for a claim, which reads only the jobs it may take at this moment (lib/fleet/claim-v2.ts). */
export async function nothingWaitsFor(supabase: Supabase, machine: MachineView, machines: MachineView[], now: number): Promise<boolean> {
	const rows = await waitingRows(supabase, [machine], async () => machines, now);
	if (!rows || rows.some((r) => waitsFor(machine, r, now))) return false;
	const dead = await deadJobs(supabase, async () => machines, now);
	return dead !== null && !dead.some((r) => takesJob(machine, r));
}

// ─── The upkeep pass ────────────────────────────────────────────────────────

/** Machines called side by side. */
const CALLS_AT_ONCE = 10;
/**
 * A machine is told to be quiet when nothing waits for it, and for QUIET_MS at most. So it knows of every job that
 * nobody has touched for longer than this, or asks for it soon.
 */
const LOOK_BACK_MS = 2 * QUIET_MS;

/**
 * Ends the waiting jobs that no plan, credit or key of their person covers and that only a machine can run, so that the
 * person hears of it. The ask of any machine whose look brings such a job ends it (failRefusedJobs in
 * app/api/worker/pending/route.ts), also of one that does not run that kind of work, but not of one of the person's own:
 * that one needs no plan. It is not called for the job, and while it is quiet its ask is minutes away. `machines`: the
 * quiet ones that are up.
 */
async function endUncovered(supabase: Supabase, rows: ReadonlyArray<JobRow & { id: string }>, machines: readonly QuietMachine[], fleet: () => Promise<MachineView[]>, now: number): Promise<void> {
	const jobs = rows
		.map((row) => ({ row, id: row.id, userId: String(row.user_id ?? ""), tool: String(row.tool ?? ""), args: (row.args ?? {}) as Record<string, unknown> }))
		.filter(({ tool, args }) => !tabCanRun(tool, args) && pinOf(args) === null)
		.filter(({ row, userId }) => machines.some((m) => !machineOwnedOrShared(m, userId) && rowInScans(scansOf(m), row) && filterRowsForMachine(m, [row]).length > 0));
	if (jobs.length === 0) return;
	const all = await fleet();
	// A machine of the person's own that is up and takes it gets it at its next ask.
	const own = (m: MachineView, userId: string) => m.enabled && machineOwnedOrShared(m, userId) && now - m.lastSeenAt <= PRESENCE_WINDOW_MS;
	const left = jobs.filter(({ row, userId }) => !all.some((m) => own(m, userId) && takesJob(m, row)));
	await failRefusedJobs(supabase, await uncoveredJobs(left, (job) => ownMachineTakes(all, job, "", now)));
}

/**
 * Queues failed jobs once more, which is otherwise done when a machine asks for work (app/api/worker/pending/route.ts): those
 * that one of these machines may take, and every step of a HighLevel workflow. Such a step may have lost the only machine there
 * was, and its pool or its Space starts one for a step that waits. `up`: the quiet machines that are up.
 */
async function runFailedAgain(supabase: Supabase, up: readonly MachineView[], now: number): Promise<void> {
	const failed = (await failedJobsToRunAgain(supabase, now, up.length === 0)).filter(
		(j) => hasWorkflowMachineArg(j.args) || up.some((m) => !isUserOwnedMachine(m) || filterRowsForMachine(m, [j]).length > 0),
	);
	if (failed.length > 0) await runFailedJobsAgain(supabase, failed, now);
}

/**
 * Calls the quiet machines that a waiting job is for, at most OFFER_MAX for one job. It finds the jobs
 * that no offer went out for, and those whose time for a tab has passed since. A machine that is
 * called asks at once, and is not quiet again while the job waits (waitsFor), so the next pass does
 * not call it. Failed jobs are queued once more too, which is otherwise done when a machine asks;
 * those are offered like new ones.
 *
 * `justWritten`: the look for jobs that were written a moment ago without an offer (callForNewJobs). It may be the
 * only one, so it calls for a job that a tab may take first as well, as an offer does: the machine goes on asking.
 *
 * A machine that a call did not find counts as down, but it may be up and silent, and then it knows of
 * nothing: it is called as well, after the others, for as long as it can still be silent.
 */
export async function wakeQuietMachines(supabase: Supabase, justWritten = false): Promise<void> {
	const now = Date.now();
	const { data, error } = await supabase
		.from("worker_instances")
		.select("*")
		.or(
			`and(quiet_until.gt.${iso(now)},reached_at.not.is.null,status.in.(ready,degraded)),` +
				`and(status.eq.unhealthy,last_seen_at.gt.${iso(now - QUIET_MS)})`,
		);
	// An error too: a database without the columns has no quiet machine.
	if (error || !data?.length) return runFailedAgain(supabase, [], now);
	const down = (m: MachineView) => m.status === "unhealthy";
	const quiet = await withSpaceBorrowers(
		supabase,
		data.map((row) => asMachine(row, {}, now)).filter((m) => !down(m) || (m.provider !== "salad" && hasAddress(m))),
	);
	const up = quiet.filter((m) => !down(m));
	if (quiet.length === 0) return runFailedAgain(supabase, up, now);
	let all: Promise<MachineView[]> | null = null;
	const fleet = () => (all ??= loadMachines(supabase));
	const [waiting, dead] = await Promise.all([waitingRows(supabase, quiet, fleet, now, now - LOOK_BACK_MS), deadJobs(supabase, fleet, now)]);
	const jobs = [
		...(waiting ?? []).filter((r) => justWritten || tabsTurnIsOver(r, now)).map((row) => ({ row, isFor: (m: MachineView) => waitsFor(m, row, now) })),
		...(dead ?? []).map((row) => ({ row, isFor: (m: MachineView) => takesJob(m, row) })),
	];
	const calls = new Map<MachineView, OfferableJob>();
	for (const { row, isFor } of jobs) {
		const tool = String(row.tool ?? "");
		const args = (row.args ?? null) as Record<string, unknown> | null;
		const kinds = kindsToOffer(tool, args);
		const place = (m: MachineView) => {
			const kind = runnerKindForMachine(m);
			const at = kind ? kinds.indexOf(kind) : -1;
			return at < 0 ? kinds.length : at;
		};
		const free = quiet
			.filter((m) => m.enabled && !calls.has(m) && isFor(m))
			.sort((a, b) => Number(down(a)) - Number(down(b)) || place(a) - place(b));
		for (const m of free.slice(0, OFFER_MAX)) calls.set(m, { id: row.id, tool, userId: row.user_id ? String(row.user_id) : null, args });
	}
	const todo = [...calls];
	for (let i = 0; i < todo.length; i += CALLS_AT_ONCE) {
		await Promise.all(
			todo.slice(i, i + CALLS_AT_ONCE).map(async ([m, job]) => {
				if ((await wakeMachine(supabase, m, job)).gone) await offerToOthers(job, m);
			}),
		);
	}
	await endUncovered(supabase, waiting ?? [], up, fleet, now);
	await runFailedAgain(supabase, up, now);
}
