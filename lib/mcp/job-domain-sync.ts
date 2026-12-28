/**
 * lib/mcp/job-domain-sync.ts — Keep "domain" rows in step with an mcp_jobs row
 * that ended without a worker reporting the outcome.
 *
 * Transcript rows, vision/segment index rows, set rooms, avatar segments and
 * Product Lab stack items each mirror a job's state ("processing", "running",
 * "generating"). The worker PATCH (/api/worker/jobs) flips them when it reports
 * done/error. Every other way a job ends — the stale reaper, a caller cancel, a
 * local tab dropping its transcription — goes through `syncDomainOnJobEnd` so
 * the domain row does not stay "processing" forever.
 *
 * Heavier modules are imported lazily: this file is reached from
 * job-staleness, which the relay imports.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { keptStillsFromResult } from "@/lib/image/gen";
import { transcribeWriteTarget } from "@/lib/fleet/transcribe-persist";
import { SALAD_TRANSCRIBE_TOOLS } from "@/lib/fleet/transcribe-replica";

export interface JobEndRow {
	id: string;
	tool: string;
	user_id: string;
	args: Record<string, unknown> | null;
}

export interface JobEndOutcome {
	status: "error";
	error: string;
}

export interface JobEndSyncOptions {
	/** The caller already wrote the transcript row (worker PATCH path). */
	transcriptSynced?: boolean;
}

/** Statuses a transcript row holds while a job is expected to be working it. */
export const TRANSCRIPT_IN_FLIGHT_STATUSES = ["processing", "queued"] as const;

/** mcp_jobs statuses that still own their domain row. */
export const LIVE_JOB_STATUSES = ["pending", "running", "paused"] as const;

export const TRANSCRIBE_TOOLS = SALAD_TRANSCRIBE_TOOLS;

/**
 * Patch for a transcript row whose job ended. Pure.
 * Always a counted failure: nothing starts it again but the person, with
 * Transcribe.
 */
export function transcriptJobEndPatch(input: {
	table: string;
	error: string;
	currentAttempts: number | null | undefined;
	nowIso: string;
}): Record<string, unknown> {
	return {
		transcript_status: "failed",
		transcript_error: String(input.error || "Transcription stopped").slice(0, 1000),
		transcript_updated_at: input.nowIso,
		transcript_attempts: (Number(input.currentAttempts) || 0) + 1,
	};
}

/** `{ provider, fileId }` entries from a vision / segment job's args. */
export function jobFilesFromArgs(
	args: Record<string, unknown> | null | undefined,
): Array<{ provider: string; fileId: string }> {
	const files = args?.files;
	if (!Array.isArray(files)) return [];
	return files
		.filter((f): f is { provider: string; fileId: string } =>
			Boolean(
				f &&
					typeof f === "object" &&
					typeof (f as { provider?: unknown }).provider === "string" &&
					typeof (f as { fileId?: unknown }).fileId === "string",
			),
		)
		.map((f) => ({ provider: f.provider, fileId: f.fileId }));
}

/**
 * Stable key for "which transcript row this job writes". Same keys as
 * transcribeWriteTarget, so a live job and its row compare equal.
 */
export function transcriptJobKey(
	tool: string,
	args: Record<string, unknown> | null | undefined,
): string | null {
	const target = transcribeWriteTarget(tool, args ?? {});
	if (!target) return null;
	return transcriptRowKey(target.table, target.match);
}

export function transcriptRowKey(
	table: string,
	row: Record<string, unknown>,
): string | null {
	if (table === "external_media_transcripts") {
		const provider = String(row.provider ?? "");
		const fileId = String(row.provider_file_id ?? "");
		return provider && fileId ? `${table}:${provider}:${fileId}` : null;
	}
	if (table === "library_items") {
		const id = String(row.id ?? "");
		const projectId = String(row.library_id ?? "");
		return id && projectId ? `${table}:${id}:${projectId}` : null;
	}
	return null;
}

/**
 * What a Product Lab stack item becomes when its job finishes. Pure.
 * - editor_generate_image for an `images` item: ready with the still.
 * - editor_generate_image for an `i2v` item: that was only the start frame, so
 *   the item goes back to `draft` holding the still; the next Build reuses it
 *   and starts the video.
 * - generate_run (slideshow / talking avatar / t2v / i2v): ready; the video
 *   lives on the item's pipeline.
 * Anything else is left alone (null).
 */
export function productLabItemPatchOnJobDone(input: {
	kind: string;
	tool: string;
	result: unknown;
}): Record<string, unknown> | null {
	if (input.tool === "editor_generate_image") {
		const url = keptStillsFromResult(input.result)[0]?.url ?? null;
		if (!url) return { status: "failed" };
		if (input.kind === "i2v") return { status: "draft", library_file_id: url };
		if (input.kind === "images") return { status: "ready", library_file_id: url };
		return null;
	}
	if (input.tool === "generate_run") return { status: "ready" };
	return null;
}

/** Flip still-generating Product Lab items for a finished job. */
export async function syncProductLabOnJobDone(
	supabase: SupabaseClient,
	row: { id: string; tool: string },
	result: unknown,
): Promise<number> {
	const { data: items } = await supabase
		.from("product_lab_stack_items")
		.select("id, offer_id, kind")
		.eq("job_id", row.id)
		.eq("status", "generating");
	const touched: string[] = [];
	for (const item of items ?? []) {
		const patch = productLabItemPatchOnJobDone({
			kind: String(item.kind ?? ""),
			tool: row.tool,
			result,
		});
		if (!patch) continue;
		const { data: updated } = await supabase
			.from("product_lab_stack_items")
			.update({ ...patch, updated_at: new Date().toISOString() })
			.eq("id", item.id)
			.eq("status", "generating")
			.select("id")
			.maybeSingle();
		if (updated) touched.push(String(item.offer_id));
	}
	return touched.length;
}

async function failProductLabItems(
	supabase: SupabaseClient,
	jobId: string,
): Promise<void> {
	await supabase
		.from("product_lab_stack_items")
		.update({ status: "failed", updated_at: new Date().toISOString() })
		.eq("job_id", jobId)
		.eq("status", "generating");
}

/** Point still-generating Product Lab items at a job's retry. */
export async function retargetProductLabJob(
	supabase: SupabaseClient,
	fromJobId: string,
	toJobId: string,
): Promise<void> {
	await supabase
		.from("product_lab_stack_items")
		.update({ job_id: toJobId, updated_at: new Date().toISOString() })
		.eq("job_id", fromJobId)
		.eq("status", "generating");
}

async function failTranscriptRow(
	supabase: SupabaseClient,
	row: JobEndRow,
	outcome: JobEndOutcome,
): Promise<void> {
	const target = transcribeWriteTarget(row.tool, row.args ?? {});
	if (!target) return;
	let read = supabase
		.from(target.table)
		.select("transcript_status, transcript_attempts");
	for (const [key, value] of Object.entries(target.match)) {
		read = read.eq(key, value);
	}
	const { data: current } = await read.maybeSingle();
	const status = String(
		(current as { transcript_status?: unknown } | null)?.transcript_status ?? "",
	);
	if (!(TRANSCRIPT_IN_FLIGHT_STATUSES as readonly string[]).includes(status)) return;
	const patch = transcriptJobEndPatch({
		table: target.table,
		error: outcome.error,
		currentAttempts: (current as { transcript_attempts?: number | null } | null)
			?.transcript_attempts,
		nowIso: new Date().toISOString(),
	});
	let write = supabase.from(target.table).update(patch);
	for (const [key, value] of Object.entries(target.match)) {
		write = write.eq(key, value);
	}
	// Re-check: never overwrite a row that finished between the read and here.
	await write.in("transcript_status", [...TRANSCRIPT_IN_FLIGHT_STATUSES]);
}

async function step(label: string, fn: () => Promise<unknown>): Promise<void> {
	try {
		await fn();
	} catch (e) {
		console.warn(
			`[job-domain-sync] ${label} failed`,
			e instanceof Error ? e.message : e,
		);
	}
}

/**
 * A job ended in error. Mark every domain row it was holding as failed (or,
 * for a deliberate local stop, re-runnable). Never throws; never overwrites a
 * row that already reached done.
 */
export async function syncDomainOnJobEnd(
	supabase: SupabaseClient,
	row: JobEndRow,
	outcome: JobEndOutcome,
	opts: JobEndSyncOptions = {},
): Promise<void> {
	const args = row.args ?? {};
	const error = outcome.error || "Job ended";

	if (
		!opts.transcriptSynced &&
		(TRANSCRIBE_TOOLS as readonly string[]).includes(row.tool)
	) {
		await step("transcript", () => failTranscriptRow(supabase, row, outcome));
	}

	if (row.tool === "source_index_vision") {
		await step("vision", async () => {
			const { markVisionError, finishVisionBatchOnJobEnd } = await import("@/lib/source/vision/persist");
			const { isFaceReindexJob } = await import("@/lib/source/vision/face-reindex");
			// A face re-index never owns the file's index row: its error must not
			// mark a user's own running index of the same file as failed.
			if (!isFaceReindexJob(args)) await markVisionError(supabase, jobFilesFromArgs(args), error);
			// A per-file job that ended its batch still runs the batch's links.
			await finishVisionBatchOnJobEnd(supabase, row);
		});
	}

	if (row.tool === "source_index_moments") {
		await step("moments", async () => {
			const { markMomentsError } = await import("@/lib/source/vision/moments");
			await markMomentsError(supabase, jobFilesFromArgs(args), error);
		});
	}

	if (row.tool === "source_index_speakers") {
		await step("speakers", async () => {
			const { markSpeakersError } = await import("@/lib/source/vision/speakers");
			await markSpeakersError(supabase, jobFilesFromArgs(args), error);
		});
	}

	if (row.tool === "source_index_segments") {
		await step("segments", async () => {
			const { markSegmentErrorIfRunning } = await import(
				"@/lib/source/vision/segments"
			);
			await markSegmentErrorIfRunning(supabase, jobFilesFromArgs(args), error);
		});
	}


	// A room held for the person's tab (studio_set_room, lib/sets/room3d-route.ts) is let go the same way.
	if (row.tool === "set_generate_room" || row.tool === "studio_set_room") {
		await step("set room", async () => {
			const { releaseGeneratingRoomFromJob } = await import(
				"@/lib/sets/room-destination"
			);
			await releaseGeneratingRoomFromJob({
				supabase,
				userId: row.user_id,
				args,
			});
		});
	}

	await step("avatar segments", async () => {
		await supabase
			.from("avatar_generation_segments")
			.update({ status: "failed" })
			.eq("job_id", row.id)
			.eq("status", "running");
		const segmentId =
			typeof args.__aiContentSegmentId === "string" ? args.__aiContentSegmentId : "";
		if (!segmentId) return;
		const { jobMayWriteTake } = await import("@/lib/storyline/access");
		if (await jobMayWriteTake(supabase, segmentId, { id: row.id, userId: row.user_id })) {
			await supabase
				.from("avatar_generation_segments")
				.update({ status: "failed" })
				.eq("id", segmentId)
				.eq("status", "running")
				// A newer take may have re-pointed the segment at another job.
				.or(`job_id.eq.${row.id},job_id.is.null`);
		}
	});

	await step("product lab", () => failProductLabItems(supabase, row.id));
}
