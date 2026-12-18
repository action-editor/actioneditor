/**
 * Job upkeep without scheduled jobs: what the worker-monitor, own-cloud,
 * own-key-jobs and scheduled-calls crons did, run on the traffic that is there anyway.
 *
 * Machines ask for work all the time (`/api/worker/pending`, `/api/worker/claim`),
 * and people's tabs and AI clients poll the jobs they wait on. Each of those
 * calls `runUpkeepSoon`, which at most once per UPKEEP_EVERY_MS in this server
 * process, after the reply:
 *
 *   - ends or retries jobs whose runner stopped checking in
 *     (lib/mcp/job-staleness.ts sweepStalledJobs: a machine's job after two
 *     missed check-ins, see MACHINE_SILENCE_MS there);
 *   - un-strands domain rows whose job is gone (lib/mcp/domain-stale-sweep.ts);
 *   - wakes or gives back jobs held for a person's own cloud machine
 *     (lib/fleet/own-cloud.ts sweepOwnCloudHolds);
 *   - fires HighLevel workflow triggers and resumes paused workflow steps
 *     (integrations/highlevel-workflows, only when a workflow subscribes);
 *   - makes the Run later calls whose time has come, and marks ones more than a
 *     day late as missed (lib/mcp/scheduled-calls.ts runDueScheduledCalls);
 *   - runs a slice of the queued clip ideas and captions answered by an AI key
 *     on the site (lib/mcp/own-key-jobs.ts sweepOwnKeyJobs).
 *     Nothing else resumes a job that parked on a scene timeline;
 *   - runs one timed job that is due: payments sweep, token refresh,
 *     reminders, grace months, the storage ledger, marketing status
 *     (./scheduled-upkeep.ts, which records each run so several processes do
 *     not repeat it).
 *
 * Nothing here indexes (owner's decision, 2026-12-15). A file's search copy is
 * written by the pass a person pressed a button for
 * (lib/source/store/write.ts), a file index is walked when its owner searches
 * or opens a folder (lib/storage/provider-file-index.ts), and neither is
 * retried or refreshed here. RSS feeds are read by their owner's open tab or
 * desktop app, queued when that page checks in (lib/rss/poll.ts
 * queueDueFeedPolls), never from here.
 *
 * Several server processes may run it at once: every write it makes is
 * conditional on the row still being in the state it read, so a second run
 * changes nothing. With no traffic nothing runs, and nothing needs to: the
 * first poll after a quiet spell catches up.
 */

import { sweepStaleDomainRows } from "@/lib/mcp/domain-stale-sweep";
import { sweepStalledJobs } from "@/lib/mcp/job-staleness";
import { getServiceSupabase } from "@/lib/supabase/service";
import { sweepOwnCloudHolds } from "./own-cloud";

/** At most one upkeep pass this often per server process. */
export const UPKEEP_EVERY_MS = 15_000;

/**
 * How long one pass gives queued AI-key jobs, and how many it takes. Work after a reply is cut off
 * at 30 s on AI Studio; a slice that runs out leaves its job idle for the next pass, where it resumes
 * from the answers it saved.
 */
export const OWN_KEY_UPKEEP_MS = 20_000;
export const OWN_KEY_UPKEEP_JOBS = 2;

/** Run later calls one pass starts; the next pass takes the rest. */
export const RUN_LATER_PER_PASS = 3;

let lastRunAt = 0;
let running: Promise<void> | null = null;

/** Whether a pass is due: none running, and the last one started long enough ago. */
export function upkeepDue(now: number, last: number, busy: boolean): boolean {
	return !busy && now - last >= UPKEEP_EVERY_MS;
}

/** One pass. Each part's failure is logged and does not stop the others. */
export async function runUpkeep(): Promise<void> {
	const supabase = getServiceSupabase();
	const parts: Array<[string, () => Promise<unknown>]> = [
		["stalled jobs", () => sweepStalledJobs(supabase)],
		["domain rows", () => sweepStaleDomainRows(supabase)],
		["own cloud", () => sweepOwnCloudHolds(supabase)],
		[
			"highlevel workflows",
			() => import("@/integrations/highlevel-workflows").then((m) => m.runWorkflowUpkeep(supabase)),
		],
	];
	// Together, after the quick parts: each can take most of the 30 s.
	const slow: typeof parts = [
		[
			"run later",
			async () => {
				const [{ runDueScheduledCalls }, { runScheduledInUpkeep }] = await Promise.all([
					import("@/lib/mcp/scheduled-calls"),
					import("@/lib/mcp/scheduled-calls-edit"),
				]);
				return runDueScheduledCalls(supabase, runScheduledInUpkeep, new Date(), RUN_LATER_PER_PASS);
			},
		],
		[
			"own-key jobs",
			() =>
				import("@/lib/mcp/own-key-jobs").then((m) =>
					m.sweepOwnKeyJobs(supabase, { deadline: Date.now() + OWN_KEY_UPKEEP_MS, limit: OWN_KEY_UPKEEP_JOBS }),
				),
		],
		["timed jobs", () => import("./scheduled-upkeep").then((m) => m.runScheduledUpkeep(supabase))],
	];
	const attempt = async ([name, part]: (typeof parts)[number]) => {
		try {
			await part();
		} catch (e) {
			console.warn(`[upkeep] ${name} failed:`, e instanceof Error ? e.message : e);
		}
	};
	for (const part of parts) await attempt(part);
	await Promise.all(slow.map(attempt));
}

/** Run a pass after the reply when one is due. Never throws, never delays the caller. */
export function runUpkeepSoon(now = Date.now()): void {
	if (!upkeepDue(now, lastRunAt, running != null)) return;
	lastRunAt = now;
	const work = runUpkeep().finally(() => {
		running = null;
	});
	running = work;
	void import("@/src/web/http")
		.then(({ after }) => after(() => work))
		.catch(() => {
			// Outside a request (a script, a test): the pass runs on as it is.
		});
}
