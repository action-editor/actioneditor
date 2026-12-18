/**
 * The SaladCloud vision image (`action-editor-vision`) and the hand-off
 * of a running vision job whose holder stopped heartbeating.
 *
 * The row itself is inserted by browserEditorReplicaInsert (the `vision`
 * family, provider from the instance id), and the scheduler routes
 * VISION_PENDING_TOOLS to a `vision` machine by its probed features. What
 * lives here is the orphan rule: a running vision job saves as it goes
 * (visionChunk, segmentChunk, momentChunk, and `doneFiles` on the row's
 * running result), so when its box dies the next vision replica is offered
 * the job with `__adoptFrom` and `resume`, and finishes it from what was
 * saved (workers/ai-image-video/src/vision-dispatch.mjs).
 */

import { isEditorFamily, isVisionFamily } from "@/lib/fleet/browser-editor-replica";
import { VISION_PENDING_TOOLS } from "@/lib/fleet/pending-scan";
import {
	isSaladTranscribeTool,
	isTranscribeReplica,
	transcribeClaimIsLive,
} from "@/lib/fleet/transcribe-replica";
import { PRESENCE_WINDOW_MS, type MachineView, type PendingJob } from "@/lib/fleet/types";

export const SALAD_VISION_TOOLS: readonly string[] = VISION_PENDING_TOOLS;

export function isSaladVisionTool(tool: string | null | undefined): boolean {
	return typeof tool === "string" && SALAD_VISION_TOOLS.includes(tool);
}

/** A heartbeating vision replica, whatever its readiness. */
export function visionReplicaReady(machines: MachineView[], now: number): boolean {
	return machines.some(
		(m) => isVisionFamily(m) && now - m.lastSeenAt <= PRESENCE_WINDOW_MS,
	);
}

/**
 * No claim beat or heartbeat this long means the holder is gone. Longer than a
 * still's worth of work, and longer than the 12 s claim beat a live box sends,
 * so a box in the middle of a long file is not robbed.
 */
export const VISION_ORPHAN_AFTER_MS = 60_000;

type ClaimMachine = Pick<MachineView, "instanceId" | "provider" | "imageTag" | "lastSeenAt"> &
	Partial<Pick<MachineView, "imageFamily" | "llmTier" | "features">>;

/**
 * A running vision job whose holder is still working. Recent progress is
 * live whoever holds it (a tab claims with no instance id and pulses as it
 * goes); otherwise the holder must be a heartbeating box that runs vision:
 * the editor's Chrome or a Clore box.
 *
 * A heartbeat says nothing for a Salad replica: it comes back from a restart
 * under the same instance id, heartbeating and no longer running the job, and
 * every job it runs sends the claim beat. So only that beat keeps its claim.
 */
export function visionClaimIsLive(
	instanceId: string | null | undefined,
	machines: ClaimMachine[],
	now: number,
	updatedAt?: number | null,
): boolean {
	if (
		typeof updatedAt === "number" &&
		Number.isFinite(updatedAt) &&
		now - updatedAt <= VISION_ORPHAN_AFTER_MS
	) {
		return true;
	}
	if (!instanceId) return false;
	return machines.some(
		(machine) =>
			machine.instanceId === instanceId &&
			now - machine.lastSeenAt <= VISION_ORPHAN_AFTER_MS &&
			!isVisionFamily(machine) &&
			!isTranscribeReplica(machine) &&
			(isEditorFamily(machine) || machine.provider === "clore"),
	);
}

export interface RunningJobRow {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown> | null;
	instance_id: string | null;
	created_at: string;
	updated_at: string | null;
	queue_position?: number | null;
	result?: unknown;
}

/** `args.resume` for a running index or segment pass: the files a holder finished, and the segment window starts saved inside the file it was on. */
export interface VisionResume {
	files: Array<{ provider: string; fileId: string }>;
	/** `provider::fileId` → window starts (t0) already written (workers/ai-image-video/src/segment-embed.mjs resumeWindowList). */
	windows?: Record<string, number[]>;
	/** `provider::fileId` → the last index still saved, in seconds (workers/ai-image-video/src/vision-index.mjs indexResumeFor). */
	stills?: Record<string, number>;
	/** `provider::fileId` → where the OCR read starts again, in seconds. */
	text?: Record<string, number>;
	/** `provider::fileId` → rows saved so far, so the finished job reports the whole file. */
	counts?: Record<string, Record<string, number>>;
}

function secondsByFile(raw: unknown): Record<string, number> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, number> = {};
	for (const [key, n] of Object.entries(raw as Record<string, unknown>)) {
		if (key.includes("::") && typeof n === "number" && Number.isFinite(n) && n >= 0) out[key] = n;
	}
	return out;
}

function secondsCount(raw: object): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [name, n] of Object.entries(raw)) {
		if (typeof n === "number" && Number.isFinite(n) && n >= 0) out[name] = n;
	}
	return out;
}

/** What a running index or segment pass has already persisted, for `args.resume`. */
export function visionResumeFromResult(result: unknown): VisionResume | null {
	if (!result || typeof result !== "object" || Array.isArray(result)) return null;
	const r = result as { partial?: unknown; doneFiles?: unknown; doneWindows?: unknown; doneStills?: unknown; doneText?: unknown; doneCounts?: unknown };
	if (r.partial !== true) return null;
	const files = (Array.isArray(r.doneFiles) ? r.doneFiles : []).flatMap((f) => {
		const file = f as { provider?: unknown; fileId?: unknown };
		return typeof file?.provider === "string" && typeof file?.fileId === "string"
			? [{ provider: file.provider, fileId: file.fileId }]
			: [];
	});
	const windows: Record<string, number[]> = {};
	if (r.doneWindows && typeof r.doneWindows === "object" && !Array.isArray(r.doneWindows)) {
		for (const [key, list] of Object.entries(r.doneWindows as Record<string, unknown>)) {
			const starts = Array.isArray(list)
				? list.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
				: [];
			if (key.includes("::") && starts.length) windows[key] = starts;
		}
	}
	const stills = secondsByFile(r.doneStills);
	const text = secondsByFile(r.doneText);
	const counts: Record<string, Record<string, number>> = {};
	if (r.doneCounts && typeof r.doneCounts === "object" && !Array.isArray(r.doneCounts)) {
		for (const [key, raw] of Object.entries(r.doneCounts as Record<string, unknown>)) {
			if (key.includes("::") && raw && typeof raw === "object") counts[key] = secondsCount(raw);
		}
	}
	const hasWindows = Object.keys(windows).length > 0;
	const hasStills = Object.keys(stills).length > 0;
	const hasText = Object.keys(text).length > 0;
	if (!files.length && !hasWindows && !hasStills && !hasText) return null;
	return {
		files,
		...(hasWindows ? { windows } : {}),
		...(hasStills ? { stills } : {}),
		...(hasText ? { text } : {}),
		...(Object.keys(counts).length ? { counts } : {}),
	};
}

/**
 * Running Salad jobs whose holder is gone, split by the family that takes
 * them. Each comes back as a pending job carrying `__adoptFrom` (the dead
 * holder) and, for a vision pass, `resume` (the files already saved).
 */
export function orphanSaladJobs(
	rows: RunningJobRow[],
	fleet: ClaimMachine[],
	now: number,
): { transcribe: PendingJob[]; vision: PendingJob[] } {
	const transcribe: PendingJob[] = [];
	const vision: PendingJob[] = [];
	for (const j of rows) {
		const tool = j.tool ?? "";
		const heldBy = j.instance_id ?? null;
		const updatedAt = Date.parse(String(j.updated_at ?? ""));
		const baseArgs = (j.args ?? {}) as Record<string, unknown>;
		const pending = (args: Record<string, unknown>): PendingJob => ({
			id: j.id,
			userId: j.user_id,
			tool,
			args: heldBy ? { ...args, __adoptFrom: heldBy } : args,
			createdAt: new Date(j.created_at).getTime(),
			queuePosition: typeof j.queue_position === "number" ? j.queue_position : null,
			status: "running",
		});
		if (isSaladTranscribeTool(tool)) {
			if (transcribeClaimIsLive(heldBy, fleet, now, updatedAt)) continue;
			transcribe.push(pending(baseArgs));
			continue;
		}
		if (isSaladVisionTool(tool)) {
			if (visionClaimIsLive(heldBy, fleet, now, updatedAt)) continue;
			const resume = visionResumeFromResult(j.result);
			vision.push(pending(resume ? { ...baseArgs, resume } : baseArgs));
		}
	}
	return { transcribe, vision };
}
