/**
 * A translation that is sold in another way than HighLevel's workflows (lib/site/paid-ways.ts), made by this site's own
 * models on one of its machines while the buyer waits for the answer. Server only.
 *
 * The buyer has no account here, so the job is the run's own: its id and its user are those of the run's row in
 * paid_runs. No person's list of jobs shows it, and no buyer's job waits for another's. The text and the translation
 * are kept in that job alone, and it is deleted: at once when it gave what was asked for, and otherwise by upkeep
 * (clearSoldJobs), so that a machine that is still at work hears from the row that it was cancelled.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { TRANSLATE_TOOL } from "@/lib/fleet/machine-translate";
import { WORKFLOW_RUN_ARG, workflowMachineArgs } from "@/lib/fleet/workflow-stamp";
import { cancelOwnedMcpJob } from "@/lib/mcp/job-cancel";
import { RESULTS_TABLE, resultRefOf } from "@/lib/mcp/job-results";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { readJobFollowingRetries, runsAgainSoon } from "@/lib/mcp/retry-chain";
import { siteName } from "@/lib/site/name";
import { accountRef } from "@/lib/site/paid-accounts";
import { dropPaidRun, olderDatabase } from "@/lib/site/paid-runs";
import { HIGHLEVEL_WAY } from "@/lib/site/paid-ways";
import { chooseHouseMachine, houseTarget } from "./house";
import { failureText } from "./job-outcome";
import { translationsOf } from "./logic";
import { type HouseRow, PAID_REFUSALS } from "./paid";
import { insist, unpaidReason } from "./paid-run";

export interface SoldText {
	/** The run's row in paid_runs. */
	id: string;
	/** How it is sold (lib/site/paid-ways.ts). */
	way: string;
	text: string;
	languages: readonly string[];
	/** The language the text is in. Without it only an AI account can translate it. */
	source?: string;
	/** Tells that the buyer's connection ended. */
	signal?: AbortSignal;
}

/** Every language that was asked for, or why there is none. `countsFor`: the buyer is not to blame, and neither is the text (lib/site/paid-runs.ts dropPaidRun). */
export type Sold = { results: Array<{ language: string; text: string }> } | { refusal: string; countsFor?: "nobody" };

/** The longest a buyer waits. A payment stays open for five minutes, and it is collected after this. */
export const SOLD_WAIT_MS = 4 * 60_000;
const LOOK_EVERY_MS = 2_500;
/** A machine that began later than this was asleep, or had other work: then the time was too short for a reason of ours. */
const LATE_START_MS = 45_000;
/** Upkeep takes a run's job away when nobody can be waiting for it any more. */
const LEFT_AFTER_MS = SOLD_WAIT_MS + 2 * 60_000;

async function note(supabase: SupabaseClient, id: string, change: { machine_on?: string; job_id?: string | null; ran?: true }): Promise<void> {
	const { error } = await supabase.from("paid_runs").update(change).eq("id", id);
	if (error) throw new Error(`paid run ${id} not written: ${error.message}`);
}

/** Delete the run's jobs, with the text and the translation in them. Answers whether a machine had begun one. */
async function deleteJobs(supabase: SupabaseClient, id: string): Promise<boolean> {
	const { data, error } = await supabase.from("mcp_jobs").select("id, started_at").eq("user_id", id);
	if (error) throw new Error(`jobs of paid run ${id} not read: ${error.message}`);
	const jobs = (data ?? []) as Array<{ id: string; started_at: string | null }>;
	if (jobs.length === 0) return false;
	const ids = jobs.map((j) => j.id);
	// A long result is a row of its own, which keeps its job from being deleted.
	const { error: kept } = await supabase.from(RESULTS_TABLE).delete().in("job_id", ids);
	const { error: left } = await supabase.from("mcp_jobs").delete().in("id", ids);
	if (left) throw new Error(`jobs of paid run ${id} not deleted: ${(kept ?? left).message}`);
	return jobs.some((j) => j.started_at !== null);
}

type JobRow = Record<"tool" | "status" | "result" | "error" | "attempts" | "started_at" | "instance_id" | "updated_at", unknown>;
const JOB_COLUMNS = "tool, status, result, error, attempts, started_at, instance_id, updated_at";

/** Make it on one of these accounts, the machines this site has for it. `wait`: shorter in a test. */
export async function translateOnMachine(
	supabase: SupabaseClient,
	{ id, text, source, languages, signal }: SoldText,
	accounts: readonly HouseRow[],
	wait = { forMs: SOLD_WAIT_MS, lookEveryMs: LOOK_EVERY_MS },
): Promise<Sold> {
	const began = Date.now();
	const account = await chooseHouseMachine(supabase, accounts, began, true);
	const stamp = account && workflowMachineArgs(houseTarget(account), id);
	if (!stamp) return { refusal: PAID_REFUSALS.noMachines };
	// Before there is a job: upkeep finds it by this, whatever happens to this server.
	await insist(() => note(supabase, id, { machine_on: accountRef(account.provider, account.keyId), job_id: id }));
	/** How long after the order a machine began. */
	let startedAfter: number | null = null;
	let done = false;
	try {
		const args = { text, source, languages, ...stamp, [WORKFLOW_RUN_ARG]: id };
		await dispatchBrowserJob({ userId: id, jobId: id, tool: TRANSLATE_TOOL, args, handoff: true, claimTimeoutMs: 0 });
		for (;;) {
			const { row } = await readJobFollowingRetries<JobRow>(supabase, id, id, JOB_COLUMNS);
			const passed = Date.now() - began;
			if (row?.started_at) startedAfter ??= passed;
			// A long result is a row of its own. While that was not read, it is looked for again.
			if (row?.status === "done" && !resultRefOf(row.result)) {
				const results = translationsOf(row.result);
				done = languages.every((language) => results.some((r) => r.language === language));
				return done ? { results } : { refusal: unpaidReason("The translation came back empty.") };
			}
			if (row?.status === "error" && !runsAgainSoon(row)) return { refusal: unpaidReason(failureText(row.error) || "The translation failed.") };
			if (signal?.aborted) return { refusal: "The buyer's connection ended before the translation was there." };
			if (passed >= wait.forMs) return tooLate(startedAfter);
			await new Promise((next) => setTimeout(next, wait.lookEveryMs));
		}
	} finally {
		await endJobs(supabase, id, done, startedAfter !== null).catch((e) => console.warn("[highlevel-workflows] left to upkeep:", e instanceof Error ? e.message : e));
	}
}

function tooLate(startedAfter: number | null): Sold {
	if (startedAfter === null) return { refusal: `${siteName()}'s machine did not begin in time: it was asleep, or has other work. Order it again in a few minutes. Nothing was charged.` };
	if (startedAfter > LATE_START_MS) {
		return { refusal: `${siteName()}'s machine began late, and did not finish the translation in time. Order it again now. Nothing was charged.`, countsFor: "nobody" };
	}
	return { refusal: "The translation was not finished in time. Order a shorter text, or fewer languages at once. Nothing was charged." };
}

/** The buyer waits no more. `ran`: a machine had begun, so this run was work for nothing unless it is paid for. */
async function endJobs(supabase: SupabaseClient, id: string, done: boolean, ran: boolean): Promise<void> {
	if (ran) await insist(() => note(supabase, id, { ran }));
	if (!done) {
		const { data } = await supabase.from("mcp_jobs").select("id").eq("user_id", id).in("status", ["pending", "running"]);
		for (const job of (data ?? []) as Array<{ id: string }>) await cancelOwnedMcpJob(supabase, { userId: id, jobId: job.id });
		return;
	}
	await deleteJobs(supabase, id);
	await note(supabase, id, { job_id: null });
}

/** The jobs that were not deleted when their buyer's wait was over, and the runs whose server stopped before that. Part of upkeep. */
export async function clearSoldJobs(supabase: SupabaseClient, now = Date.now()): Promise<void> {
	const { data, error } = await supabase
		.from("paid_runs")
		.select("id, status")
		.neq("way", HIGHLEVEL_WAY)
		.not("job_id", "is", null)
		.lt("created_at", new Date(now - LEFT_AFTER_MS).toISOString())
		.limit(100);
	if (olderDatabase(error)) return;
	if (error) throw new Error(`paid runs not read: ${error.message}`);
	for (const { id, status } of (data ?? []) as Array<{ id: string; status: string }>) {
		const ran = await deleteJobs(supabase, id);
		await note(supabase, id, { job_id: null, ...(ran ? { ran } : {}) });
		if (status === "held") await dropPaidRun(supabase, id, "The run did not finish.");
	}
}
