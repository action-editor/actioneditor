/**
 * The data routes a browser machine's clip-ideas run calls
 * (`POST /api/clip-ideas/job`, lib/clip/ideas-run.ts).
 * The page builds every prompt and
 * asks its own model; our server only reads and saves.
 *
 * Every call names its job. The job must be a running `clip_generate_ideas` row
 * of the signed-in account (a person's tab, or a box page signed in for that
 * job). The file comes from the row's args, never from the request, so a call
 * can only read and write the file its job is about.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	framesFromVisionJob,
	isVisionTimelineWait,
	loadClipSource,
	momentsFileFor,
	persistSceneFrames,
	resolveClipMix,
	saveClipAnalysis,
} from "@/lib/clip/ideas-data";
import { readSegmentCentrality } from "@/lib/source/vision/centrality";
import { readSpeakerTurns } from "@/lib/source/vision/speakers";
import { type RunningJobRow, RunningJobError as ClipIdeasJobError, runningJobFor } from "@/lib/mcp/running-job";
import { normalizeVisionFrames } from "@/lib/vision/clip-fallback";

export const CLIP_IDEAS_JOB_ACTIONS = ["start", "timeline", "save-frames", "save"] as const;
export type ClipIdeasJobAction = (typeof CLIP_IDEAS_JOB_ACTIONS)[number];

/** The most ideas one save keeps (a run makes a few dozen at most). */
const MAX_IDEAS = 200;
/** The most scene frames one save keeps. */
const MAX_FRAMES = 2000;

export { RunningJobError as ClipIdeasJobError } from "@/lib/mcp/running-job";

type JobRow = RunningJobRow;

/** The running clip-ideas job this account may read and save for. Throws a RunningJobError otherwise. */
export function clipIdeasJobFor(db: SupabaseClient, userId: string, jobId: unknown): Promise<JobRow> {
	return runningJobFor(db, userId, jobId, "clip_generate_ideas");
}

function fileOf(row: JobRow): { provider: string; fileId: string } {
	const { provider, fileId } = row.args ?? {};
	// Text only, as the check on the job had it (lib/mcp/file-job-reach.ts): a list of one id would read as that id.
	if (typeof provider !== "string" || typeof fileId !== "string" || !provider || !fileId) throw new ClipIdeasJobError("This job names no file.", 400);
	return { provider, fileId };
}

/** One data call for a running job. Answers JSON. */
export async function clipIdeasJobAction(
	db: SupabaseClient,
	userId: string,
	body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const action = body.action;
	if (!CLIP_IDEAS_JOB_ACTIONS.includes(action as ClipIdeasJobAction)) throw new ClipIdeasJobError("Unknown action.", 400);
	const row = await clipIdeasJobFor(db, userId, body.jobId);
	const args = row.args ?? {};
	const { provider, fileId } = fileOf(row);
	const supabase = db as never;

	if (action === "start") {
		// What the run needs to begin, in one call: the file, the pipeline's settings and what the vision index knows.
		const [source, mix, speakerTurns, centrality, timelineFile] = await Promise.all([
			loadClipSource(supabase, provider, fileId),
			resolveClipMix(supabase, args, userId),
			readSpeakerTurns(supabase, { provider, fileId }, {}).catch(() => []),
			readSegmentCentrality(supabase, { provider, fileId }).catch(() => []),
			momentsFileFor(supabase, userId, { provider, fileId, sourceId: args.sourceId }),
		]);
		return { source, mix, signals: { speakerTurns, centrality }, timelineFile: timelineFile ?? null };
	}

	if (action === "timeline") {
		// Another job of the same account: a scene timeline this run waited on or gave up on.
		const timelineId = body.timelineJobId;
		if (typeof timelineId !== "string" || !timelineId) throw new ClipIdeasJobError("timelineJobId is required", 400);
		const { data: owned } = await db.from("mcp_jobs").select("id").eq("id", timelineId).eq("user_id", userId).maybeSingle();
		if (!owned) throw new ClipIdeasJobError("That timeline is not yours.", 403);
		try {
			return { frames: await framesFromVisionJob(supabase, timelineId, 0) };
		} catch (err) {
			if (isVisionTimelineWait(err)) return { running: true };
			throw new ClipIdeasJobError(err instanceof Error ? err.message : "The scene timeline failed.", 409);
		}
	}

	const frames = body.frames === undefined ? undefined : normalizeVisionFrames(body.frames).slice(0, MAX_FRAMES);
	const source = await loadClipSource(supabase, provider, fileId);
	if (action === "save-frames") {
		if (!frames?.length) return { ok: true };
		await persistSceneFrames({ supabase, provider, fileId, source, frames });
		return { ok: true };
	}

	// "save": the ideas the page made, on the job's own file.
	if (!Array.isArray(body.ideas)) throw new ClipIdeasJobError("ideas is required", 400);
	if (body.ideas.length > MAX_IDEAS) throw new ClipIdeasJobError("Too many ideas.", 400);
	const ideas = body.ideas.filter((idea) => {
		const i = idea as { start_sec?: unknown; end_sec?: unknown };
		return idea && typeof idea === "object" && Number.isFinite(Number(i.start_sec)) && Number(i.end_sec) > Number(i.start_sec);
	});
	await saveClipAnalysis({ supabase, provider, fileId, source, tagged: ideas, frames: frames?.length ? frames : undefined });
	return { ok: true, saved: ideas.length };
}
