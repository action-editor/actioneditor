/**
 * Pure job-queue math: sort, inferred prerequisites, reorder validation,
 * claim-skip, cascade delete. No I/O — unit tests stay DB-free.
 */

import { WORKFLOW_MACHINE_ARG } from "@/lib/fleet/workflow-stamp";
import { toolDemand } from "./device-capability-routing";
import { jobToolLabel } from "./job-labels";

export const LIVE_JOB_STATUSES = ["pending", "running", "paused"] as const;

export type LiveJobStatus = (typeof LIVE_JOB_STATUSES)[number];

export type JobQueueItem = {
	id: string;
	tool: string;
	status: string;
	args: Record<string, unknown>;
	queuePosition: number | null;
	createdAt: string;
	priority: number;
};

const RESOURCE_KEYS = [
	"sourceId",
	"mediaId",
	"templateId",
	"pipelineId",
	"avatarId",
	"objectId",
	"clipId",
] as const;

const PREDECESSOR_OF: [ReadonlySet<string>, ReadonlySet<string>][] = [
	[
		new Set([
			"source_transcribe",
			"project_transcribe",
		]),
		new Set(["clip_generate_ideas"]),
	],
	[
		new Set(["editor_upscale_video"]),
		new Set([
			"generate_run",
			"template_render_video",
			"editor_render_preview",
		]),
	],
	[
		new Set(["editor_generate_image", "editor_compose_image"]),
		new Set(["editor_animate_image", "editor_animate_scene"]),
	],
	[
		new Set(["generate_run", "template_render_video"]),
		new Set(["queue_qc_render"]),
	],
	[
		new Set([
			"pipeline_plan_from_sources",
			"media_understand",
			"editor_animate_scene",
			"editor_generate_image",
		]),
		new Set(["generate_run"]),
	],
	[
		new Set(["generate_run", "queue_qc_render"]),
		new Set(["generate_social_meta"]),
	],
];

const HOP_TOOLS = new Set(["avatar_expand_clip", "avatar_regenerate_segment"]);

export function isLiveJobStatus(status: string): status is LiveJobStatus {
	return (
		status === "pending" || status === "running" || status === "paused"
	);
}

export function jobPriorityFromArgs(
	args: Record<string, unknown> | null | undefined,
): number {
	const p = args?.__priority;
	return typeof p === "number" && Number.isFinite(p) ? p : 0;
}

export function argString(
	args: Record<string, unknown> | null | undefined,
	key: string,
): string | null {
	const v = args?.[key];
	if (typeof v !== "string") return null;
	const t = v.trim();
	return t || null;
}

export function resourceKey(
	job: Pick<JobQueueItem, "args">,
): { key: string; value: string } | null {
	for (const key of RESOURCE_KEYS) {
		const value = argString(job.args, key);
		if (value) return { key, value };
	}
	return null;
}

function sharedResource(
	a: Pick<JobQueueItem, "args">,
	b: Pick<JobQueueItem, "args">,
): boolean {
	for (const key of RESOURCE_KEYS) {
		const av = argString(a.args, key);
		const bv = argString(b.args, key);
		if (av && bv && av === bv) return true;
	}
	return false;
}

function hopIndex(args: Record<string, unknown>): number | null {
	for (const key of ["hopIndex", "sceneIndex", "index", "hop"]) {
		const v = args[key];
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return null;
}

function isToolPredecessor(predTool: string, succTool: string): boolean {
	for (const [preds, succs] of PREDECESSOR_OF) {
		if (preds.has(predTool) && succs.has(succTool)) return true;
	}
	if (HOP_TOOLS.has(predTool) && HOP_TOOLS.has(succTool)) return true;
	return false;
}

const TRANSCRIBE_TOOLS = new Set([
	"source_transcribe",
	"project_transcribe",
]);

/** True when `pred` must finish before `succ` may start. */
export function jobDependsOn(
	succ: Pick<JobQueueItem, "id" | "tool" | "args">,
	pred: Pick<JobQueueItem, "id" | "tool" | "args">,
): boolean {
	if (succ.id === pred.id) return false;
	if (!isToolPredecessor(pred.tool, succ.tool)) return false;
	// Whisper on file A must not block clip ideas (or generate) on file B /
	// the rest of the pipeline. Match the media id, not pipelineId.
	if (TRANSCRIBE_TOOLS.has(pred.tool) && succ.tool === "clip_generate_ideas") {
		const a = argString(pred.args, "fileId");
		const b = argString(succ.args, "fileId");
		return !!a && !!b && a === b;
	}
	if (HOP_TOOLS.has(pred.tool) && HOP_TOOLS.has(succ.tool)) {
		const avatarA = argString(pred.args, "avatarId");
		const avatarB = argString(succ.args, "avatarId");
		if (!avatarA || avatarA !== avatarB) return false;
		const ia = hopIndex(pred.args);
		const ib = hopIndex(succ.args);
		if (ia == null || ib == null) return false;
		return ia < ib;
	}
	return sharedResource(succ, pred);
}

export function inferDependsOn(
	job: JobQueueItem,
	siblings: JobQueueItem[],
): string | null {
	const preds = siblings.filter((s) => jobDependsOn(job, s));
	if (preds.length === 0) return null;
	const live = preds.filter((s) => isLiveJobStatus(s.status));
	const pool = live.length > 0 ? live : preds;
	const sorted = [...pool].sort(compareJobOrder);
	return sorted[sorted.length - 1]?.id ?? null;
}

/**
 * One render at a time per user.
 *
 * Editing a template and rendering one are different kinds of work: edits are
 * small mutations of in-memory state, while a render saturates the encoder and the
 * machine's memory for minutes. Letting several sessions render at once makes all
 * of them slower and risks the renderer that holds every live session — so renders
 * queue behind each other while edits keep flowing.
 *
 * Deliberately *not* expressed through `jobDependsOn`: that relation also drives
 * cascade delete and reorder validation, and a render is not a prerequisite of the
 * next render — deleting the first must not delete the queue behind it.
 *
 * `paused` does not block. A paused render is holding nothing.
 *
 * A HighLevel workflow's render runs only on the machine, or in the pool, its stamp names
 * (lib/fleet/workflow-stamp.ts), so it waits only for renders stamped for the same one, and no
 * other render waits for it.
 */
export function isRenderLaneTool(tool: string): boolean {
	return toolDemand(tool) === "render";
}

/** The workflow machine or pool a job's stamp names, as written; undefined for a job with no stamp. */
function workflowTarget(job: Pick<JobQueueItem, "args">): unknown {
	return (job.args[WORKFLOW_MACHINE_ARG] as { instance?: unknown } | null | undefined)?.instance;
}

/** The render this one is waiting on, or null when it may start. */
export function renderLaneBlocker(
	job: JobQueueItem,
	siblings: JobQueueItem[],
): JobQueueItem | null {
	if (!isRenderLaneTool(job.tool)) return null;
	const ahead = siblings.filter((s) => {
		if (s.id === job.id || !isRenderLaneTool(s.tool)) return false;
		if (workflowTarget(s) !== workflowTarget(job)) return false;
		if (s.status === "running") return true;
		// Pending renders keep their queue order, so two agents' renders don't take
		// turns jumping each other.
		return s.status === "pending" && compareJobOrder(s, job) < 0;
	});
	return sortJobQueue(ahead)[0] ?? null;
}

/**
 * A live sibling this job depends on (jobDependsOn) has not finished. The
 * prerequisites alone, without the render rule: what the v2 claim
 * (lib/fleet/claim-v2.ts) holds a job back for, since v2 has no
 * one-render-per-user rule (owner decision 2026-11-08: a user may queue any
 * number of jobs of any kind; the queue order makes them wait).
 */
export function isBlockedByDependency(
	job: JobQueueItem,
	siblings: JobQueueItem[],
): boolean {
	return siblings.some(
		(s) => isLiveJobStatus(s.status) && jobDependsOn(job, s),
	);
}

/** v1's rule: a prerequisite (isBlockedByDependency) or one render at a time per user (renderLaneBlocker). */
export function isBlockedByPrerequisite(
	job: JobQueueItem,
	siblings: JobQueueItem[],
): boolean {
	if (renderLaneBlocker(job, siblings)) return true;
	return isBlockedByDependency(job, siblings);
}

export function waitingOn(
	job: JobQueueItem,
	siblings: JobQueueItem[],
): { jobId: string; label: string } | null {
	const blockers = siblings
		.filter((s) => isLiveJobStatus(s.status) && jobDependsOn(job, s))
		.sort(compareJobOrder);
	const first = blockers[0] ?? renderLaneBlocker(job, siblings);
	if (!first) return null;
	return { jobId: first.id, label: jobToolLabel(first.tool) };
}

export function dependentJobIds(
	job: JobQueueItem,
	siblings: JobQueueItem[],
): string[] {
	return siblings
		.filter((s) => s.id !== job.id && jobDependsOn(s, job))
		.map((s) => s.id);
}

/** Transitive dependents still in the live queue, plus the job itself. */
export function cascadeDeleteIds(
	job: JobQueueItem,
	siblings: JobQueueItem[],
): string[] {
	const live = siblings.filter((s) => isLiveJobStatus(s.status));
	const ids = new Set<string>([job.id]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const s of live) {
			if (ids.has(s.id)) continue;
			if ([...ids].some((id) => {
				const pred = live.find((p) => p.id === id);
				return pred ? jobDependsOn(s, pred) : false;
			})) {
				ids.add(s.id);
				grew = true;
			}
		}
	}
	return [...ids];
}

export function compareJobOrder(a: JobQueueItem, b: JobQueueItem): number {
	const ap = a.queuePosition;
	const bp = b.queuePosition;
	if (ap == null && bp != null) return 1;
	if (ap != null && bp == null) return -1;
	if (ap != null && bp != null && ap !== bp) return ap - bp;
	if (a.priority !== b.priority) return b.priority - a.priority;
	// By instant, not by text: a sibling keeps the raw Postgres created_at
	// (microseconds, "+00:00") while a claim check rebuilds the job's own through
	// toISOString() (milliseconds, "Z"). As strings those tie on the millisecond
	// and the raw form then sorts first, so two renders queued in the same
	// millisecond each saw the other ahead in the lane and neither was ever
	// claimed. The id settles a true tie so one of them is still ahead.
	const at = Date.parse(a.createdAt);
	const bt = Date.parse(b.createdAt);
	if (Number.isFinite(at) && Number.isFinite(bt)) {
		if (at !== bt) return at - bt;
	} else {
		const byText = a.createdAt.localeCompare(b.createdAt);
		if (byText !== 0) return byText;
	}
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortJobQueue(jobs: JobQueueItem[]): JobQueueItem[] {
	return [...jobs].sort(compareJobOrder);
}

export function pendingClaimable(
	jobs: JobQueueItem[],
	siblings: JobQueueItem[],
): JobQueueItem[] {
	return sortJobQueue(
		jobs.filter(
			(j) =>
				j.status === "pending" && !isBlockedByPrerequisite(j, siblings),
		),
	);
}

export function validateReorder(
	orderedIds: string[],
	jobs: JobQueueItem[],
): { ok: true } | { ok: false; error: string } {
	const movable = jobs.filter(
		(j) => j.status === "pending" || j.status === "paused",
	);
	const byId = new Map(movable.map((j) => [j.id, j]));
	if (orderedIds.length !== movable.length) {
		return { ok: false, error: "orderedIds must list every pending and paused job" };
	}
	const seen = new Set<string>();
	for (const id of orderedIds) {
		if (!byId.has(id)) {
			return { ok: false, error: "orderedIds includes an unknown or immovable job" };
		}
		if (seen.has(id)) {
			return { ok: false, error: "orderedIds contains duplicates" };
		}
		seen.add(id);
	}
	const index = new Map(orderedIds.map((id, i) => [id, i]));
	for (const succ of movable) {
		for (const pred of jobs) {
			if (!jobDependsOn(succ, pred)) continue;
			if (pred.status === "running") continue;
			if (!isLiveJobStatus(pred.status)) continue;
			const si = index.get(succ.id);
			const pi = index.get(pred.id);
			if (si == null || pi == null) continue;
			if (pi > si) {
				return {
					ok: false,
					error: `${jobToolLabel(succ.tool)} cannot run before ${jobToolLabel(pred.tool)}`,
				};
			}
		}
	}
	return { ok: true };
}

/** True if moving `fromIdx` → `toIdx` in this pending+paused order is legal. */
export function canStepReorder(
	orderedIds: string[],
	jobs: JobQueueItem[],
	fromIdx: number,
	toIdx: number,
): boolean {
	if (
		fromIdx < 0 ||
		toIdx < 0 ||
		fromIdx >= orderedIds.length ||
		toIdx >= orderedIds.length ||
		fromIdx === toIdx
	) {
		return false;
	}
	const next = [...orderedIds];
	const [moved] = next.splice(fromIdx, 1);
	if (!moved) return false;
	next.splice(toIdx, 0, moved);
	return validateReorder(next, jobs).ok;
}

export function jobQueueItemFromRow(row: {
	id: string;
	tool: string;
	status: string;
	args?: Record<string, unknown> | null;
	queue_position?: number | null;
	created_at: string;
}): JobQueueItem {
	const args =
		row.args && typeof row.args === "object" && !Array.isArray(row.args)
			? row.args
			: {};
	return {
		id: row.id,
		tool: row.tool,
		status: row.status,
		args,
		queuePosition:
			typeof row.queue_position === "number" && Number.isFinite(row.queue_position)
				? row.queue_position
				: null,
		createdAt: row.created_at,
		priority: jobPriorityFromArgs(args),
	};
}
