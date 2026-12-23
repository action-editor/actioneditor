/**
 * Capability facts learned from jobs rather than probes.
 *
 * The heartbeat stamps `stt_whisper` and `tts_kokoro` from files on disk.
 * That says the weights are there, not that the box's Chrome can run them:
 * the 3060 editor reported Whisper on disk and then failed every transcription
 * handed to its tab ("Timestamped speech model failed to load", then a stall
 * at "Local Browser · Chunk 1 of 1"). A job that failed on a box is the better
 * evidence, so it writes `fail` with `source: "job"`, and the heartbeat's file
 * check does not put `pass` back for a day. An image rebuild wipes the row.
 */

import { isNarratedRender, type MachineFeature } from "./features";
import { isSaladTranscribeTool } from "./transcribe-replica";

/** How long a job-sourced `fail` outranks the heartbeat's file check. */
export const JOB_FAIL_HOLD_MS = 24 * 60 * 60_000;

const STALL_PREFIX = "The browser or worker running this job stopped responding";

export interface JobOutcome {
	tool: string;
	args?: Record<string, unknown> | null;
	error: string | null | undefined;
	progress?: unknown;
}

export interface CapabilityFailure {
	feature: MachineFeature;
	reason: string;
}

/** The feature a failed job disproves on the box that ran it, or null. */
export function capabilityFailureFromOutcome(input: JobOutcome): CapabilityFailure | null {
	const error = (input.error ?? "").trim();
	if (!error) return null;
	if (isSaladTranscribeTool(input.tool)) {
		if (/speech model failed to load|STT engine failed to load/i.test(error)) {
			return { feature: "stt_whisper", reason: error };
		}
		const message = (input.progress as { message?: unknown } | null)?.message;
		if (
			error.startsWith(STALL_PREFIX) &&
			typeof message === "string" &&
			message.startsWith("Local Browser")
		) {
			return { feature: "stt_whisper", reason: error };
		}
		return null;
	}
	if (isNarratedRender(input.tool, input.args ?? {})) {
		if (
			/(kokoro|tts engine|text-to-speech|speech synthesis|narration)[^.]*(not loaded|failed|unavailable|missing|could not)/i.test(
				error,
			)
		) {
			return { feature: "tts_kokoro", reason: error };
		}
		// The original failure: the render sat at "Narrating slide 1" until the
		// watchdog killed it, with no error from Kokoro at all.
		const message = (input.progress as { message?: unknown } | null)?.message;
		if (
			error.startsWith(STALL_PREFIX) &&
			(/narrating/i.test(error) || (typeof message === "string" && /narrating/i.test(message)))
		) {
			return { feature: "tts_kokoro", reason: error };
		}
	}
	return null;
}

export interface CapabilityRow {
	status: string;
	detail: unknown;
}

/**
 * Whether a heartbeat file check may overwrite the current row. A `fail` a job
 * wrote on this box stays for JOB_FAIL_HOLD_MS, so the next heartbeat does
 * not hand the same work back to the tab that just failed it. A `fail` from a
 * self-test or probe that ran the feature stays until the next run reports:
 * files on disk say nothing about whether it works.
 */
export function heartbeatMayStamp(
	current: CapabilityRow | undefined,
	next: "pass" | "fail" | "unknown",
	now = Date.now(),
): boolean {
	if (!current) return true;
	if (current.status === next) return false;
	if (next === "fail") return true;
	const detail = (current.detail ?? {}) as { source?: unknown; at?: unknown };
	if (current.status !== "fail") return true;
	if (detail.source === "selftest" || detail.source === "probe") return false;
	if (detail.source !== "job") return true;
	const at = typeof detail.at === "string" ? Date.parse(detail.at) : Number.NaN;
	if (!Number.isFinite(at)) return false;
	return now - at > JOB_FAIL_HOLD_MS;
}

type CapabilityClient = {
	from: (table: string) => {
		upsert: (
			row: Record<string, unknown>,
			opts: { onConflict: string },
		) => PromiseLike<unknown>;
	};
};

/**
 * Write the `fail` a job proved. Returns the feature stamped, or null when the
 * outcome says nothing about the box (no instance, or an ordinary failure).
 */
export async function recordCapabilityFromOutcome(
	supabase: CapabilityClient,
	input: JobOutcome & { instanceId: string | null | undefined; jobId: string },
	now = Date.now(),
): Promise<MachineFeature | null> {
	if (!input.instanceId) return null;
	const found = capabilityFailureFromOutcome(input);
	if (!found) return null;
	const nowIso = new Date(now).toISOString();
	try {
		await supabase.from("machine_capabilities").upsert(
			{
				instance_id: input.instanceId,
				feature: found.feature,
				status: "fail",
				checked_at: nowIso,
				detail: {
					source: "job",
					tool: input.tool,
					jobId: input.jobId,
					error: found.reason.slice(0, 200),
					at: nowIso,
				},
			},
			{ onConflict: "instance_id,feature" },
		);
	} catch (e) {
		console.warn(
			"[capability-outcome] stamp failed",
			e instanceof Error ? e.message : e,
		);
		return null;
	}
	return found.feature;
}

/** The feature a finished job proves on the box that ran it, or null. */
export function capabilityProvenByOutcome(input: Pick<JobOutcome, "tool" | "args">): MachineFeature | null {
	if (isSaladTranscribeTool(input.tool)) return "stt_whisper";
	if (isNarratedRender(input.tool, input.args ?? {})) return "tts_kokoro";
	return null;
}

type CapabilityReadClient = CapabilityClient & {
	from: (table: string) => {
		select: (columns: string) => {
			eq: (column: string, value: string) => {
				eq: (column: string, value: string) => {
					maybeSingle: () => PromiseLike<{ data: CapabilityRow | null }>;
				};
			};
		};
		upsert: (row: Record<string, unknown>, opts: { onConflict: string }) => PromiseLike<unknown>;
	};
};

/**
 * A job that finished on a box takes back a `fail` an earlier job wrote for the
 * same feature: it is newer evidence of the same kind. A `fail` from a self-test,
 * a probe or the heartbeat's file check stays; those are put right by their own
 * next run. Returns the feature cleared, or null.
 */
export async function clearCapabilityFromSuccess(
	supabase: CapabilityReadClient,
	input: Pick<JobOutcome, "tool" | "args"> & { instanceId: string | null | undefined; jobId: string },
	now = Date.now(),
): Promise<MachineFeature | null> {
	if (!input.instanceId) return null;
	const feature = capabilityProvenByOutcome(input);
	if (!feature) return null;
	try {
		const { data } = await supabase
			.from("machine_capabilities")
			.select("status, detail")
			.eq("instance_id", input.instanceId)
			.eq("feature", feature)
			.maybeSingle();
		const source = ((data?.detail ?? {}) as { source?: unknown }).source;
		if (data?.status !== "fail" || source !== "job") return null;
		const nowIso = new Date(now).toISOString();
		await supabase.from("machine_capabilities").upsert(
			{
				instance_id: input.instanceId,
				feature,
				status: "pass",
				checked_at: nowIso,
				detail: { source: "job", tool: input.tool, jobId: input.jobId, at: nowIso },
			},
			{ onConflict: "instance_id,feature" },
		);
		return feature;
	} catch (e) {
		console.warn("[capability-outcome] clear failed", e instanceof Error ? e.message : e);
		return null;
	}
}
