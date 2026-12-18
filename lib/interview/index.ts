/**
 * Saved Street Interviews (user_interviews): the dialog's setup, the last
 * finished job's arguments and result, and the final video. A saved
 * interview is opened later with every still, voice and clip in place, and
 * lines are added, replaced or removed through a redo that keeps the rest
 * (interviewRedoArgs with keep, loaded from interviewRowFromRecord).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { InterviewJobRow } from "./job";

export class InterviewAccessError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

/** A run a saved interview replaced: everything the current run has, as it was. */
export type InterviewVersion = {
	jobId: string;
	savedAt: string;
	name: string;
	setup: Record<string, unknown>;
	args: Record<string, unknown>;
	result: Record<string, unknown>;
	videoUrl: string | null;
	captionsUrl: string | null;
};

export type InterviewRecordRow = {
	id: string;
	user_id: string;
	name: string;
	setup: Record<string, unknown> | null;
	args: Record<string, unknown> | null;
	result: Record<string, unknown> | null;
	video_url: string | null;
	captions_url: string | null;
	last_job_id: string | null;
	versions: InterviewVersion[] | null;
	/** The last job's state as saved: pending, running, done or error. */
	job_status: string | null;
	created_at: string;
	updated_at: string;
};

/** A version as the list shows it; the full one comes from interviewVersion. */
export type InterviewVersionSummary = {
	jobId: string;
	savedAt: string;
	name: string;
	videoUrl: string | null;
	lines: number;
	durationSec: number | null;
};

export type SavedInterview = {
	id: string;
	name: string;
	setup: Record<string, unknown>;
	result: Record<string, unknown>;
	videoUrl: string | null;
	captionsUrl: string | null;
	lastJobId: string | null;
	/** The last job's state as saved: a record opened while this is not done resumes that job. */
	jobStatus: string;
	/** The job this view came from when it is an earlier version, else null. */
	version: string | null;
	versions: InterviewVersionSummary[];
	createdAt: string;
	updatedAt: string;
};

const RECORD_COLUMNS = "id, user_id, name, setup, args, result, video_url, captions_url, last_job_id, versions, job_status, created_at, updated_at";

/** How many replaced runs a record keeps. */
export const INTERVIEW_VERSIONS_MAX = 20;

export function interviewVersions(row: Pick<InterviewRecordRow, "versions">): InterviewVersion[] {
	return (Array.isArray(row.versions) ? row.versions : []).filter((v) => v && typeof v === "object" && typeof v.jobId === "string" && v.jobId);
}

/** The record's current run as a version entry, for the history when a newer run replaces it. */
export function interviewCurrentAsVersion(row: Pick<InterviewRecordRow, "name" | "setup" | "args" | "result" | "video_url" | "captions_url" | "last_job_id" | "updated_at"> & { job_status?: string | null }): InterviewVersion | null {
	// A run that never finished has nothing to keep.
	if (!row.last_job_id || (row.job_status && row.job_status !== "done")) return null;
	return {
		jobId: row.last_job_id,
		savedAt: row.updated_at,
		name: row.name,
		setup: row.setup ?? {},
		args: row.args ?? {},
		result: row.result ?? {},
		videoUrl: row.video_url,
		captionsUrl: row.captions_url,
	};
}

/**
 * The versions list after the current run is replaced: the current run on
 * top (once; a run already listed moves up), the newest first, capped.
 */
export function interviewPushVersion(row: Pick<InterviewRecordRow, "name" | "setup" | "args" | "result" | "video_url" | "captions_url" | "last_job_id" | "updated_at" | "versions"> & { job_status?: string | null }, cap = INTERVIEW_VERSIONS_MAX): InterviewVersion[] {
	const current = interviewCurrentAsVersion(row);
	const rest = interviewVersions(row).filter((v) => !current || v.jobId !== current.jobId);
	return (current ? [current, ...rest] : rest).slice(0, Math.max(1, cap));
}

/** The record with one of its versions made current again; the run it replaces joins the history. */
export function interviewRestorePatch(row: InterviewRecordRow, jobId: string): Record<string, unknown> {
	const version = interviewVersions(row).find((v) => v.jobId === jobId);
	if (!version) throw new InterviewAccessError("That version of the interview was not found.", 404);
	const versions = interviewPushVersion(row).filter((v) => v.jobId !== jobId);
	return {
		setup: version.setup,
		args: version.args,
		result: version.result,
		video_url: version.videoUrl,
		captions_url: version.captionsUrl,
		last_job_id: version.jobId,
		job_status: "done",
		versions,
		updated_at: new Date().toISOString(),
	};
}

function versionSummary(version: InterviewVersion): InterviewVersionSummary {
	const result = version.result ?? {};
	return {
		jobId: version.jobId,
		savedAt: version.savedAt,
		name: version.name,
		videoUrl: version.videoUrl,
		lines: Array.isArray(result.lines) ? result.lines.length : 0,
		durationSec: Number(result.durationSec) > 0 ? Number(result.durationSec) : null,
	};
}

/** The part of a finished result a saved interview keeps: what a redo and the dialog read. */
export function interviewRecordResult(result: unknown): Record<string, unknown> {
	const source = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : {};
	const kept: Record<string, unknown> = {};
	for (const key of ["stills", "lines", "voices", "cuts", "openingUrl", "durationSec", "fps", "width", "height", "url", "captionsUrl"]) {
		if (source[key] !== undefined && source[key] !== null) kept[key] = source[key];
	}
	return kept;
}

/**
 * A saved interview as the row a redo loads, in place of the job it came
 * from: its current run, or one of its versions when jobId names one.
 */
export function interviewRowFromRecord(record: Pick<InterviewRecordRow, "id" | "args" | "result"> & { versions?: InterviewVersion[] | null }, versionJobId?: string | null): InterviewJobRow {
	const id = String(versionJobId ?? "").trim();
	const version = id ? interviewVersions({ versions: record.versions ?? null }).find((v) => v.jobId === id) : null;
	if (id && !version) throw new InterviewAccessError("That version of the interview was not found.", 404);
	return {
		id: version ? `${record.id}@${version.jobId}` : record.id,
		tool: "editor_interview",
		status: "done",
		args: version ? version.args : (record.args ?? {}),
		result: version ? version.result : (record.result ?? {}),
	};
}

export function publicInterview(row: InterviewRecordRow): SavedInterview {
	return {
		id: row.id,
		name: row.name,
		setup: row.setup ?? {},
		result: row.result ?? {},
		videoUrl: row.video_url,
		captionsUrl: row.captions_url,
		lastJobId: row.last_job_id,
		jobStatus: row.job_status || "done",
		version: null,
		versions: interviewVersions(row).map(versionSummary),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

/** One earlier version of a saved interview, shaped like the record so the dialog opens it the same way. */
export function interviewVersion(row: InterviewRecordRow, jobId: string): SavedInterview {
	const version = interviewVersions(row).find((v) => v.jobId === jobId);
	if (!version) throw new InterviewAccessError("That version of the interview was not found.", 404);
	return {
		...publicInterview(row),
		name: version.name,
		setup: version.setup,
		result: version.result,
		videoUrl: version.videoUrl,
		captionsUrl: version.captionsUrl,
		lastJobId: version.jobId,
		jobStatus: "done",
		version: version.jobId,
	};
}

export function interviewName(value: unknown, fallback = "Untitled interview"): string {
	const text = String(value ?? "").trim().replace(/\s+/g, " ");
	return (text || fallback).slice(0, 120);
}

function setupOf(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The interview job this user owns, as a record keeps it. A job still
 * drawing is saved with its arguments and no result, so a reload comes back
 * to it; the result lands when the job is saved again once done.
 */
async function interviewJobRun(supabase: SupabaseClient, userId: string, jobId: string) {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, tool, status, args, result")
		.eq("id", jobId)
		.eq("user_id", userId)
		.maybeSingle();
	if (error) throw new InterviewAccessError(error.message, 500);
	const row = data as InterviewJobRow | null;
	if (!row) throw new InterviewAccessError("That interview job was not found.", 404);
	if (row.tool !== "editor_interview") throw new InterviewAccessError("That job is not a Street Interview.");
	const done = row.status === "done";
	const result = done ? (row.result ?? {}) : {};
	return {
		status: done ? "done" : row.status === "error" || row.status === "cancelled" ? "error" : row.status === "running" ? "running" : "pending",
		args: row.args ?? {},
		result: interviewRecordResult(result),
		videoUrl: typeof result.url === "string" ? result.url : null,
		captionsUrl: typeof result.captionsUrl === "string" ? result.captionsUrl : null,
	};
}

export async function listInterviews(supabase: SupabaseClient, userId: string): Promise<SavedInterview[]> {
	const { data, error } = await supabase
		.from("user_interviews")
		.select(RECORD_COLUMNS)
		.eq("user_id", userId)
		.order("updated_at", { ascending: false })
		.limit(100);
	if (error) throw new InterviewAccessError(error.message, 500);
	return ((data ?? []) as InterviewRecordRow[]).map(publicInterview);
}

export async function getInterviewRow(supabase: SupabaseClient, userId: string, id: string): Promise<InterviewRecordRow> {
	const { data, error } = await supabase
		.from("user_interviews")
		.select(RECORD_COLUMNS)
		.eq("id", id)
		.eq("user_id", userId)
		.maybeSingle();
	if (error) throw new InterviewAccessError(error.message, 500);
	if (!data) throw new InterviewAccessError("That saved interview was not found.", 404);
	return data as InterviewRecordRow;
}

/**
 * Save a finished job as a new interview. The setup is the dialog's form
 * (people, voices, place, options and lines with their ids) so opening the
 * record restores it exactly; the job's args and result feed later redos.
 */
export async function createInterview(
	supabase: SupabaseClient,
	input: { userId: string; name?: unknown; setup?: unknown; jobId?: string; fromInterviewId?: string; version?: string | null },
): Promise<SavedInterview> {
	// From a finished job, or a copy of a saved interview's current run or
	// one of its versions (Save as new on an opened version).
	let run: { status: string; args: Record<string, unknown>; result: Record<string, unknown>; videoUrl: string | null; captionsUrl: string | null; jobId: string | null; setup?: Record<string, unknown> };
	if (input.fromInterviewId) {
		const source = await getInterviewRow(supabase, input.userId, input.fromInterviewId);
		const view = input.version ? interviewVersion(source, input.version) : publicInterview(source);
		const row = interviewRowFromRecord(source, input.version);
		run = { status: view.jobStatus, args: row.args ?? {}, result: row.result ?? {}, videoUrl: view.videoUrl, captionsUrl: view.captionsUrl, jobId: view.lastJobId, setup: view.setup };
	} else {
		const jobId = String(input.jobId ?? "").trim();
		if (!jobId) throw new InterviewAccessError("jobId names the interview job to save.");
		run = { ...(await interviewJobRun(supabase, input.userId, jobId)), jobId };
	}
	const { data, error } = await supabase
		.from("user_interviews")
		.insert({
			user_id: input.userId,
			name: interviewName(input.name),
			setup: setupOf(input.setup) ?? run.setup ?? {},
			args: run.args,
			result: run.result,
			video_url: run.videoUrl,
			captions_url: run.captionsUrl,
			last_job_id: run.jobId,
			job_status: run.status,
		})
		.select(RECORD_COLUMNS)
		.single();
	if (error) throw new InterviewAccessError(error.message, 500);
	return publicInterview(data as InterviewRecordRow);
}

/**
 * Rename, replace the setup, take a newer finished job's result into a
 * saved interview (the run it replaces joins the versions), or restore one
 * of its versions (restore: a version's jobId).
 */
export async function updateInterview(
	supabase: SupabaseClient,
	input: { userId: string; id: string; name?: unknown; setup?: unknown; jobId?: unknown; restore?: unknown },
): Promise<SavedInterview> {
	const row = await getInterviewRow(supabase, input.userId, input.id);
	const restore = String(input.restore ?? "").trim();
	const patch: Record<string, unknown> = restore ? interviewRestorePatch(row, restore) : { updated_at: new Date().toISOString() };
	if (input.name !== undefined) patch.name = interviewName(input.name);
	const setup = setupOf(input.setup);
	if (setup) patch.setup = setup;
	// A new job replaces the current run (which joins the versions when it
	// finished); the same job saved again, as it runs or once done, only
	// brings its state and result up to date.
	const jobId = String(input.jobId ?? "").trim();
	const sameJob = Boolean(jobId) && jobId === row.last_job_id;
	if (jobId && !restore && (!sameJob || row.job_status !== "done")) {
		const job = await interviewJobRun(supabase, input.userId, jobId);
		patch.args = job.args;
		patch.result = job.result;
		patch.video_url = job.videoUrl;
		patch.captions_url = job.captionsUrl;
		patch.last_job_id = jobId;
		patch.job_status = job.status;
		if (!sameJob) patch.versions = interviewPushVersion(row);
	}
	const { data, error } = await supabase
		.from("user_interviews")
		.update(patch)
		.eq("id", input.id)
		.eq("user_id", input.userId)
		.select(RECORD_COLUMNS)
		.single();
	if (error) throw new InterviewAccessError(error.message, 500);
	return publicInterview(data as InterviewRecordRow);
}

export async function deleteInterview(supabase: SupabaseClient, userId: string, id: string): Promise<{ ok: true; id: string }> {
	await getInterviewRow(supabase, userId, id);
	const { error } = await supabase.from("user_interviews").delete().eq("id", id).eq("user_id", userId);
	if (error) throw new InterviewAccessError(error.message, 500);
	return { ok: true, id };
}
