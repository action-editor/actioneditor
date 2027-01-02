/**
 * Where a step's queued job stands. Server only.
 *
 * Two parts of upkeep wait on the same job: the paused contact (resume.ts) and a paid run's charge
 * (settle.ts). Both read it here, so a contact never goes on as done while its run is let go as failed,
 * and the other way round.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { resultRefOf } from "@/lib/mcp/job-results";
import { readJobFollowingRetries, runsAgainSoon } from "@/lib/mcp/retry-chain";
import { videosOfRun } from "@/lib/pipeline/agent/render-tools";
import { list, readClipIdeas, readFileUrl, spokenUrl, translationsOf } from "./logic";

/** `jobId` is the job that does the work now: a failed one may have been run again under a new id. */
export type JobOutcome =
	| { state: "waiting"; jobId: string; userId: string; startedAt: number | null; /** Pieces of a transcript, once known. */ pieces: number }
	| { state: "done"; jobId: string; result: unknown; /** How long the machine worked on it. Null: not known. */ seconds: number | null }
	| { state: "failed"; jobId: string; error: string; /** A machine had started it. */ started: boolean }
	/** There is no such job any more. */
	| { state: "gone" }
	/** The database did not answer: nothing may be decided from it. */
	| { state: "unread" };

interface JobRow {
	[column: string]: unknown;
	id: string;
	user_id: string;
	status: string;
	started_at: string | null;
	finished_at?: string | null;
	progress: { chunksTotal?: unknown } | null;
}

function waiting(row: Pick<JobRow, "user_id" | "started_at" | "progress">, jobId: string): JobOutcome {
	const started = row.started_at ? Date.parse(row.started_at) : Number.NaN;
	const pieces = Number(row.progress?.chunksTotal);
	return { state: "waiting", jobId, userId: row.user_id, startedAt: Number.isFinite(started) ? started : null, pieces: Number.isFinite(pieces) ? pieces : 0 };
}

/** What a job failed with, for a person: a page's error comes with the browser driver's own words before it and the lines of code it went through after it. */
export function failureText(error: unknown): string {
	const lines = (typeof error === "string" ? error : "").split("\n").filter((line) => !/^\s+at\s/.test(line));
	return lines.join("\n").replace(/^page\.evaluate:\s*/, "").replace(/^(?:[A-Z]\w*)?Error:\s*/, "").trim();
}

/** Where each of these jobs stands, by the id it was asked for. At most about 100 ids. */
export async function jobOutcomes(supabase: SupabaseClient, ids: readonly string[], now = Date.now()): Promise<Map<string, JobOutcome>> {
	const out = new Map<string, JobOutcome>(ids.map((id) => [id, { state: "unread" }]));
	if (ids.length === 0) return out;
	// Without what a job was asked and answered: most of them still wait, and either can be large.
	const { data, error } = await supabase.from("mcp_jobs").select("id, user_id, status, started_at, progress").in("id", [...out.keys()]);
	if (error || !data) {
		console.warn("[highlevel-workflows] jobs not read:", error?.message ?? "no answer");
		return out;
	}
	for (const id of out.keys()) out.set(id, { state: "gone" });
	for (const row of data as unknown as JobRow[]) {
		out.set(row.id, row.status === "done" || row.status === "error" ? await endedOutcome(supabase, row, now) : waiting(row, row.id));
	}
	return out;
}

async function endedOutcome(supabase: SupabaseClient, first: JobRow, now: number): Promise<JobOutcome> {
	const { jobId, row, error } = await readJobFollowingRetries<JobRow>(
		supabase,
		first.id,
		first.user_id,
		"id, user_id, tool, status, result, error, attempts, instance_id, started_at, finished_at, updated_at, progress",
	);
	if (error || !row) return { state: "unread" };
	if (row.status === "done") {
		// A large result is kept in a table of its own; its place on the row means it was not read.
		return resultRefOf(row.result) ? { state: "unread" } : { state: "done", jobId, result: row.result, seconds: workedFor(row) };
	}
	if (row.status !== "error" || runsAgainSoon(row, now)) return waiting(row, jobId);
	return { state: "failed", jobId, error: failureText(row.error) || "The job failed.", started: jobId !== first.id || !!row.started_at };
}

/** The longest time that is believed: a run goes on for a day at most (settle.ts). */
const DAY_SEC = 24 * 60 * 60;

/**
 * How long the machine that did a job worked on it, in seconds: from when it took it, so without the wait for a machine and
 * without a try before this one, which starts the clock again. Null when that is not known.
 */
function workedFor(row: Pick<JobRow, "started_at" | "finished_at">): number | null {
	const seconds = (Date.parse(row.finished_at ?? "") - Date.parse(row.started_at ?? "")) / 1000;
	return seconds > 0 ? Math.min(seconds, DAY_SEC) : null;
}

/**
 * Whether what a finished job answered is worth its price; otherwise why not, and whether the run counts as one
 * that cost us work and gave nothing. An unknown action's result counts as nothing.
 */
export function worthCharging(action: string, result: unknown): { ok: true } | { ok: false; why: string; ran: boolean } {
	const r = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
	const nothing = (why: string, ran = true) => ({ ok: false as const, why, ran });
	const good = { ok: true as const };
	switch (action) {
		case "add_source":
			if (r.reused === true) return nothing("The file had a transcript already.", false);
			// Our machine listened to all of it to find that out.
			if (r.noSpeech === true) return nothing("The file has no speech.");
			return Number(r.wordCount) > 0 ? good : nothing("The transcript has no words.");
		case "generate_clip_ideas":
			if (readClipIdeas(r).length === 0) return nothing("No clip ideas were found.");
			return r.source === "model" || r.source === "mixed" ? good : nothing("The AI found no clip ideas; the ones listed come from the pauses in the speech, or from where the picture changes.");
		case "write_social_copy":
			if (r.groundedIn === "none") return nothing("There was nothing to write a caption from.");
			// Not socialMeta: it also holds the text the video had before.
			return list(r.written).length > 0 ? good : nothing("The AI wrote no caption.");
		case "render_template":
			return readFileUrl(r) ? good : nothing("The render gave no file.");
		case "generate_pipeline_videos":
			return videosOfRun(r).length > 0 ? good : nothing("The run made no video.");
		case "narrate":
			return spokenUrl(r) ? good : nothing("The voice gave no audio file.");
		case "translate":
			// The machine answers every language it was asked for, or fails (translate-box.mjs runTranslateJob).
			return translationsOf(r).length > 0 ? good : nothing("The translation came back empty.");
		default:
			return nothing("This step is not one that is charged.");
	}
}
