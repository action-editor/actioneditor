/**
 * Job progress shown in the editor. Worker heartbeats used to reset
 * `started_at`, and the UI then invented 8%→92% over five minutes — so the
 * bar jumped backward whenever assign stamped 6% or the clock restarted.
 * Numeric Comfy sampler % wins; the clock is only a modest loading crawl.
 */

import { isQwen38TextTool } from "@/lib/fleet/features";
import { TRANSLATE_TOOL } from "@/lib/fleet/machine-translate";
import { isVisionBoxTool } from "@/lib/fleet/pending-scan";

/** A Street Interview piece that has landed: a drawn still, a chunk's voice or a line's clip, by url. */
export type McpJobPart = {
	kind: "voice" | "clip" | "still";
	/** A still: which one (left, right, background, plate). */
	part?: "left" | "right" | "background" | "plate";
	line?: number;
	chunk?: number;
	who?: string;
	text?: string;
	url: string;
	clipKind?: string;
	shot?: string;
	durationSec?: number;
};

export type McpJobSnapshot = {
	jobId: string;
	tool?: string | null;
	status: string;
	done: boolean;
	failed: boolean;
	/** It failed and is about to be run once more under a new id (lib/job/poll.ts jobIsOver). */
	retrying?: boolean;
	progress: number | null;
	message: string | null;
	phase: string | null;
	stage?: JobStage | null;
	source?: string | null;
	value?: number | null;
	max?: number | null;
	/** A Street Interview's voices and clips so far. */
	parts?: McpJobPart[] | null;
	error: string | null;
	url: string | null;
	/** A Street Interview's SRT beside its video. */
	captionsUrl?: string | null;
	glbUrl: string | null;
	objectId?: string | null;
	mediaId: string | null;
	result?: unknown;
	createdAt: string;
	startedAt: string | null;
	updatedAt: string;
};

export type JobProgressBlob = {
	progress?: number;
	message?: string;
	phase?: string;
	stage?: string;
	source?: string;
	value?: number;
	max?: number;
	chunksDone?: number;
	chunksTotal?: number;
	/** A Street Interview's voices and clips so far; a report without them keeps the last list. */
	parts?: McpJobPart[];
	/**
	 * When the step last moved (percent, line, stage, phase, chunk or value),
	 * epoch ms, stamped by the server (stepAtFor). A machine that keeps checking
	 * in while this stays put is stuck (lib/mcp/job-staleness.ts sweepStuckSteps).
	 */
	stepAt?: number;
	/** Set by a runner that checks in every so many ms while it works (the desktop app). */
	checkInEveryMs?: number;
};

/**
 * Server-side: when the step last moved, after `incoming` lands on `existing`.
 * A report that changes nothing a person would see keeps the old time.
 */
export function stepAtFor(existing: unknown, incoming: JobProgressBlob, now: number): number {
	const prev =
		existing && typeof existing === "object" && !Array.isArray(existing) ? (existing as JobProgressBlob) : {};
	const prevAt = typeof prev.stepAt === "number" && Number.isFinite(prev.stepAt) ? prev.stepAt : null;
	if (prevAt == null) return now;
	const keys = ["progress", "message", "stage", "phase", "chunksDone", "value"] as const;
	const moved = keys.some((k) => {
		const v = incoming[k];
		if (v === undefined || v === null || v === "") return false;
		if (k === "progress" && typeof v === "number") return Math.round(v) > (typeof prev.progress === "number" ? prev.progress : -1);
		return v !== prev[k];
	});
	return moved ? now : prevAt;
}

/**
 * Coarse stage of a generation, in order. The worker reports which one; the
 * wording lives here so it can change without rebuilding the worker image.
 */
export const JOB_STAGES = ["queued", "warmup", "creating", "polishing", "saving"] as const;

export type JobStage = (typeof JOB_STAGES)[number];

export function isJobStage(v: unknown): v is JobStage {
	return typeof v === "string" && (JOB_STAGES as readonly string[]).includes(v);
}

export function mapSamplerToBand(value: number, max: number, lo: number, hi: number): number {
	const floor = Number.isFinite(lo) ? lo : 10;
	const ceil = Number.isFinite(hi) ? hi : 88;
	if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) {
		return Math.round(floor);
	}
	const t = Math.max(0, Math.min(1, value / max));
	return Math.round(floor + t * (ceil - floor));
}

export function mergeWorkerJobProgress(
	existing: unknown,
	incoming: JobProgressBlob,
): JobProgressBlob {
	const prev =
		existing && typeof existing === "object" && !Array.isArray(existing)
			? (existing as JobProgressBlob)
			: {};
	const nextPct =
		typeof incoming.progress === "number" && Number.isFinite(incoming.progress)
			? Math.max(0, Math.min(99, Math.round(incoming.progress)))
			: null;
	const prevPct =
		typeof prev.progress === "number" && Number.isFinite(prev.progress) ? prev.progress : 0;
	return {
		...prev,
		...(nextPct != null ? { progress: Math.max(prevPct, nextPct) } : {}),
		...(incoming.message ? { message: incoming.message } : {}),
		...(incoming.phase ? { phase: incoming.phase } : {}),
		// Stages are not clamped monotonic on purpose: a 4-image batch really
		// does warm up again for image 2, and only the percentage must not rewind.
		...(incoming.stage ? { stage: incoming.stage } : {}),
		...(incoming.source ? { source: incoming.source } : {}),
		...(typeof incoming.value === "number" && Number.isFinite(incoming.value)
			? { value: incoming.value }
			: {}),
		...(typeof incoming.max === "number" && Number.isFinite(incoming.max)
			? { max: incoming.max }
			: {}),
		...(typeof incoming.chunksDone === "number" && Number.isFinite(incoming.chunksDone)
			? { chunksDone: incoming.chunksDone }
			: {}),
		...(typeof incoming.chunksTotal === "number" && Number.isFinite(incoming.chunksTotal)
			? { chunksTotal: incoming.chunksTotal }
			: {}),
		...(typeof incoming.checkInEveryMs === "number" && Number.isFinite(incoming.checkInEveryMs)
			? { checkInEveryMs: incoming.checkInEveryMs }
			: {}),
		// The pieces an interview has published, by url; a Comfy progress line
		// carries none, so the last list stays (job a088ab7a, 2026-11-05: the
		// worker sent them and this merge dropped them).
		...(Array.isArray(incoming.parts) && incoming.parts.length
			? { parts: incoming.parts.filter((part) => part && typeof part === "object" && typeof part.url === "string" && part.url) }
			: {}),
	};
}

function progressRecord(existing: unknown): JobProgressBlob {
	return existing && typeof existing === "object" && !Array.isArray(existing) ? (existing as JobProgressBlob) : {};
}

/** The pieces a progress blob carries past the end of the job (a Street Interview's parts, chunk counts). */
function keptPieces(prev: JobProgressBlob): JobProgressBlob {
	return {
		...(Array.isArray(prev.parts) && prev.parts.length ? { parts: prev.parts } : {}),
		...(typeof prev.chunksDone === "number" ? { chunksDone: prev.chunksDone } : {}),
		...(typeof prev.chunksTotal === "number" ? { chunksTotal: prev.chunksTotal } : {}),
	};
}

/**
 * The progress a finished row keeps. A language job on an editor box never
 * reports progress, so its row kept the pending route's assign stamp
 * ("Editor box found — loading Qwen…", 6 %) after it was done (job 967b2bd9,
 * 2026-11-09). Done is 100 % with phase "done"; the message is the finishing
 * write's own (`finalMessage`, e.g. "Transcribed") or "Done", never one left
 * over from the run. An error keeps its percentage and drops the running
 * message and stage: the error column says what happened. Parts and chunk
 * counts stay. Null for an error row that never had progress.
 */
export function settledJobProgress(
	existing: unknown,
	status: "done" | "error",
	finalMessage?: string | null,
): JobProgressBlob | null {
	const prev = progressRecord(existing);
	if (status === "done") {
		return { ...keptPieces(prev), progress: 100, phase: "done", message: finalMessage?.trim() || "Done" };
	}
	if (!Object.keys(prev).length) return null;
	const pct = typeof prev.progress === "number" && Number.isFinite(prev.progress) ? prev.progress : null;
	return { ...keptPieces(prev), ...(pct != null ? { progress: pct } : {}), phase: "error" };
}

/**
 * A row's progress as a reader shows it: a finished row's settled progress
 * (rows finished before settledJobProgress was written still carry the
 * running stamp), anything else as stored.
 */
export function progressForStatus(status: string, existing: unknown): unknown {
	if (status !== "done" && status !== "error") return existing ?? null;
	if (status === "done") {
		const prev = progressRecord(existing);
		// A row settled by the worker route already says how it ended.
		const settled = prev.phase === "done" && prev.progress === 100;
		return settledJobProgress(existing, "done", settled ? prev.message : null);
	}
	return settledJobProgress(existing, "error");
}

/**
 * The progress a job goes back to pending with. A clip-ideas job that needs a
 * scene timeline first releases its box until the vision job is done; the row
 * kept "Editor box found — loading Qwen…" through the whole wait, so it read
 * as stuck on the box (job 5991a97c, 2026-11-09). A question yield goes back
 * to the queue for the next user's question. Phase "pending" keeps the % an
 * assign-like stamp, so the bar does not jump; the pending route stamps the
 * next assign over this one.
 */
export function parkedJobProgress(
	existing: unknown,
	reason: "vision" | "yield",
): JobProgressBlob {
	const prev = progressRecord(existing);
	const had = typeof prev.progress === "number" && Number.isFinite(prev.progress) ? prev.progress : null;
	// A timeline wait keeps the bar where the answers had it (a clip-ideas run
	// reads every chunk before it waits); it went 69 % → 8 % → 78 % (QA
	// 2026-11-09). visionWaitProgress adds the timeline's share on top.
	const pct = had === null ? 4 : reason === "vision" ? had : Math.min(had, 6);
	return {
		...keptPieces(prev),
		progress: pct,
		phase: "pending",
		stage: "queued",
		message:
			reason === "vision"
				? "Waiting for the scene timeline — back on an editor box after it…"
				: "Back in the queue — resumes where it left off…",
	};
}

/** Where a parked run's bar stops while its timeline finishes; the language steps go on from here. */
export const VISION_WAIT_PROGRESS_MAX = 36;

/**
 * A clip-ideas row parked on its scene timeline (args.__visionWait), shown
 * with that timeline job's own progress. The row's % stays the parked stamp;
 * the message says how far the timeline is, so a long tab-run timeline
 * ("Describing 348.88s", 99 %) no longer reads as a job stuck at 6 % (QA
 * 2026-11-09, jobs c2cd8fd0 / e1a030c6). Unchanged unless the row is pending
 * with a vision-wait reason and the child has something to say.
 */
export function visionWaitProgress(
	parent: unknown,
	child: { status?: string | null; progress?: unknown } | null | undefined,
): unknown {
	const prev = progressRecord(parent);
	if (prev.phase !== "pending" || !child) return parent ?? null;
	const status = typeof child.status === "string" ? child.status : "";
	const kid = progressRecord(child.progress);
	const pct =
		typeof kid.progress === "number" && Number.isFinite(kid.progress)
			? Math.max(0, Math.min(100, Math.round(kid.progress)))
			: null;
	const detail = typeof kid.message === "string" && kid.message.trim() ? kid.message.trim() : "";
	let state: string;
	if (status === "done") state = "done, back on an editor box next";
	else if (status === "error") state = "failed, planning without it";
	else if (status === "pending") state = "queued for a vision runner";
	else state = [pct != null ? `${pct}%` : "", detail].filter(Boolean).join(" · ") || "running";
	// The bar moves with the timeline too, from where the run parked: the
	// release keeps the answers' % (a clip-ideas run reads every chunk before it
	// waits), and the wait adds its share of what is left (languageStepProgress
	// picks up there). A run that parks before any answer goes 6 % to ~28 %.
	const base = typeof prev.progress === "number" && Number.isFinite(prev.progress) ? prev.progress : 6;
	const childShare = status === "done" ? 100 : pct ?? 0;
	const progress = Math.round(base + timelineWaitShare(base) * (childShare / 100));
	return { ...prev, progress, message: `Waiting for the scene timeline (${state})…`, waitingOn: "scene_timeline" };
}

/**
 * A language job's progress while the box answers its prompts. The box never
 * reports any, so a clip-ideas run showed "Editor box found — loading Qwen…",
 * 6 %, through 11 min and 84 answers (job ec5f7d30, 2026-11-09). The step
 * route writes this on each step: the count of answers, and a % that climbs
 * toward 95 without knowing the total, from 36 when the run already waited on
 * a timeline (where the parked bar left off) or 10 otherwise.
 */
const LANGUAGE_STEP_NOUN: Record<string, string> = {
	clip_generate_ideas: "Writing clip ideas",
	generate_social_meta: "Writing social copy",
	director_ask: "Answering",
};

/** The answers' own %: 10 toward 95 as they come, without knowing the total. */
export function answersProgress(answered: number): number {
	const n = Math.max(0, Math.floor(answered));
	return Math.round(10 + 85 * (1 - Math.exp(-n / 40)));
}

/** What a timeline wait adds to the bar: a quarter of what is left from where it parked. */
export function timelineWaitShare(base: number): number {
	return Math.max(0, Math.round((95 - base) * 0.25));
}

export function languageStepProgress(answered: number, waitedOnTimeline: boolean, tool = ""): JobProgressBlob {
	const n = Math.max(0, Math.floor(answered));
	const what = LANGUAGE_STEP_NOUN[tool] ?? "Working";
	// After a wait the bar keeps what the wait added, so it only goes up:
	// answers' % plus the wait's share (QA 2026-11-09: 69 % → 8 % → 78 %).
	const own = answersProgress(n);
	const pct = Math.min(95, waitedOnTimeline ? own + timelineWaitShare(own) : own);
	return {
		progress: pct,
		phase: "llm",
		stage: "running",
		message: n === 0 ? `${what}…` : `${what} — ${n} answer${n === 1 ? "" : "s"} so far…`,
	};
}

/** True when the stored % is sampler / phase work, not the assign stamp. */
export function isSamplerProgress(snap: Pick<McpJobSnapshot, "progress" | "phase" | "source" | "value" | "max">): boolean {
	if (snap.source === "comfy" || snap.source === "worker") return true;
	if (snap.phase && snap.phase !== "assigned" && snap.phase !== "pending") return true;
	if (typeof snap.progress === "number" && snap.progress > 14) return true;
	if (
		typeof snap.value === "number" &&
		typeof snap.max === "number" &&
		snap.max > 0
	) {
		return true;
	}
	return false;
}

function loadingCrawl(snap: McpJobSnapshot, floor: number, now: number): number {
	const start = Date.parse(snap.startedAt || snap.updatedAt || snap.createdAt);
	const elapsed = Number.isFinite(start) ? Math.max(0, now - start) : 0;
	const crawl = floor + (elapsed / 120_000) * 8;
	return Math.min(14, Math.max(floor, crawl));
}

/** Cap the fake clock — never claim "almost done" without sampler data. */
function conservativeClock(snap: McpJobSnapshot, typicalMs: number, now: number): number {
	const start = Date.parse(snap.startedAt || snap.createdAt);
	const elapsed = Number.isFinite(start) ? Math.max(0, now - start) : 0;
	const window = typicalMs > 0 ? typicalMs : 5 * 60_000;
	return Math.max(8, Math.min(28, 8 + (elapsed / window) * 20));
}

export function estimateJobProgress(
	snap: McpJobSnapshot,
	typicalMs = 5 * 60_000,
	previous = 0,
	now = Date.now(),
): number {
	if (snap.done) return 100;
	if (snap.failed) {
		const n = snap.progress ?? previous ?? 0;
		return Math.max(0, Math.min(100, n));
	}
	if (snap.status === "paused") {
		const n =
			typeof snap.progress === "number" && Number.isFinite(snap.progress)
				? snap.progress
				: previous;
		return Math.max(0, Math.min(99, n));
	}

	const reported =
		typeof snap.progress === "number" && Number.isFinite(snap.progress)
			? Math.max(0, Math.min(99, snap.progress))
			: null;

	let raw: number;
	if (reported != null && isSamplerProgress(snap)) {
		raw = reported;
	} else if (reported != null) {
		raw = loadingCrawl(snap, reported, now);
	} else if (snap.status === "pending") {
		raw = 4;
	} else {
		raw = conservativeClock(snap, typicalMs, now);
	}

	return Math.max(previous, raw);
}

export function estimateSceneProgress(snap: McpJobSnapshot, previous = 0, now = Date.now()): number {
	return estimateJobProgress(snap, 5 * 60_000, previous, now);
}

type MediaKind = "image" | "video" | "model";

const MEDIA_BY_TOOL: Record<string, MediaKind> = {
	editor_generate_image: "image",
	editor_compose_image: "image",
	editor_animate_image: "video",
	editor_animate_scene: "video",
	editor_interview: "video",
	editor_upscale_video: "video",
	editor_generate_mesh: "model",
	editor_generate_product_mesh: "model",
	studio_product_mesh: "model",
};

const NOUN: Record<MediaKind, string> = {
	image: "your image",
	video: "your video",
	model: "your 3D model",
};

/** What the user is waiting on, in words that assume no knowledge of Comfy. */
const STAGE_COPY: Record<JobStage, (noun: string) => string> = {
	queued: () => "Waiting for a free machine",
	warmup: () => "Warming up",
	creating: (noun) => `Creating ${noun}`,
	polishing: () => "Adding the final details",
	saving: (noun) => `Saving ${noun}`,
};

export function mediaKindForTool(tool: string | null | undefined): MediaKind {
	return (tool && MEDIA_BY_TOOL[tool]) || "video";
}

export function jobStageCopy(stage: JobStage, tool?: string | null): string {
	return STAGE_COPY[stage](NOUN[mediaKindForTool(tool)]);
}

/**
 * The stage a job is in, already phrased for display. Falls back to the job
 * status so rows written before the worker sent a stage still read sensibly.
 */
export function jobProgressStage(snap: McpJobSnapshot | null): string | null {
	if (!snap || snap.failed) return null;
	if (snap.status === "paused") return "Paused";
	if (snap.done) return "Done";
	const stage: JobStage = isJobStage(snap.stage)
		? snap.stage
		: snap.status === "pending" || snap.phase === "assigned"
			? "queued"
			: "creating";
	return jobStageCopy(stage, snap.tool);
}

export function jobTalkingError(job: McpJobSnapshot | null): string | null {
	const result = job?.result;
	if (!result || typeof result !== "object") return null;
	const err = (result as { talkingError?: unknown }).talkingError;
	return typeof err === "string" && err.trim() ? err.trim() : null;
}

/** Voice muxed, mouth pass failed — do not treat as a successful talking clip. */
export function jobLipSyncFailed(job: McpJobSnapshot | null): boolean {
	if (!job?.done || job.failed) return false;
	const result = job.result;
	if (!result || typeof result !== "object") return false;
	const mode = (result as { mode?: unknown }).mode;
	if (mode === "talking_scene") return false;
	return Boolean(jobTalkingError(job));
}

export const LIP_SYNC_FAILED_MESSAGE =
	"Voice is on the clip, but the mouth pass could not find a face. The walk was kept.";

/** `42% (Creating your video)` — the one-line caption under a progress bar. */
export function jobProgressCaption(percent: number, stage: string | null): string {
	const pct = `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
	return stage ? `${pct} (${stage})` : pct;
}

/**
 * The stamp the pending route writes when a GPU box is handed the job. A
 * language job loads Qwen, not Wan; the old copy said Wan for every job. A
 * vision job (index, captions, who is talking, understand) starts on a vision box.
 */
export function assignedJobMessage(tool: string | null | undefined): string {
	if (tool && isQwen38TextTool(tool)) return "Editor box found — loading Qwen…";
	if (tool && isVisionBoxTool(tool)) return "Vision box found — starting…";
	if (tool === TRANSLATE_TOOL) return "Translating…";
	return "GPU box found — starting Wan…";
}

export function jobProgressLabel(snap: McpJobSnapshot | null, now = Date.now()): string {
	if (!snap) return "Queued";
	if (snap.failed) return snap.error || "Failed";
	if (snap.status === "paused") return "Paused";
	if (snap.done) return "Ready";
	const start = Date.parse(snap.startedAt || snap.updatedAt || snap.createdAt);
	const elapsed = Number.isFinite(start) ? now - start : 0;
	const assignLike =
		snap.phase === "assigned" ||
		(snap.progress != null && snap.progress <= 8 && snap.source !== "comfy" && snap.source !== "worker");
	if (assignLike && elapsed > 15_000 && snap.status !== "pending") {
		if (snap.tool && isQwen38TextTool(snap.tool)) return "Loading Qwen on the editor box…";
		if (snap.tool && isVisionBoxTool(snap.tool)) return "Starting on the vision box…";
		return "Loading Wan on the box…";
	}
	if (snap.message) return snap.message;
	const pendingFresh =
		snap.status === "pending" &&
		Number.isFinite(Date.parse(snap.updatedAt)) &&
		now - Date.parse(snap.updatedAt) < 20_000;
	if (snap.status === "pending") {
		return pendingFresh ? assignedJobMessage(snap.tool) : "Waiting for a GPU box…";
	}
	if (
		typeof snap.value === "number" &&
		typeof snap.max === "number" &&
		snap.max > 0
	) {
		return `Sampling ${Math.round(snap.value)}/${Math.round(snap.max)}`;
	}
	return "Generating on the GPU…";
}
