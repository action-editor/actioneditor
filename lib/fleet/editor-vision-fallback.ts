/**
 * The browser-editor box's Chrome as the backup for every vision job.
 *
 * Salad vision (Qwen3-VL 8B, the ONNX index set, CLIP ViT-B/32) answers a
 * vision job first. While no such replica is live, or every live one has
 * been busy for a while, the full browser-editor box's headless Chrome runs
 * the same tab handlers on its own WebGPU: the small picture model for a
 * describe / ask / compare, the layout QC and scene captions
 * (browser-understand.ts, browser-qc.ts, browser-moments-index.ts), the ONNX
 * index (browser-vision-index), CLIP ViT-B/32 sentence windows and their
 * search (browser-segments.ts), card meaning vectors with bge-small
 * (browser-text-embed/cards.ts), the face compare (browser-compare.ts),
 * and who is talking (browser-speakers/, the boxes' voice separator built
 * for the browser, on the CPU). A user's own desktop tab gets the first 45 s
 * (lib/mcp/index-route.ts, understand-route.ts); the editor's Chrome comes
 * after that grace.
 *
 * /api/worker/pending stamps `__editorVision` with the box's instance id,
 * and `__editorVisionAt` with when. Only that box seats the user for the job
 * (lib/fleet/scheduler.ts), and only its page claims it (mcp-relay-client.ts
 * isRunnableHere). A vision replica that comes up first still wins: the claim
 * is atomic. The Comfy ai-image-video box never takes one of these, and a
 * light (0.6B) editor has no room for the models.
 *
 * The stamp is a soft pin (JOB_SOFT_PIN_MS, lib/fleet/retry-pin.ts): a holder
 * that is gone or blind loses it at once, and a live one that has not got to
 * the job loses it to an editor that is free once the window has passed.
 *
 * One release of the older stamps (`__chromeIndex` for the index,
 * `__chromeUnderstand` for the rest) stays readable so a job stamped by the
 * previous server runs on a box page that already reloaded.
 */

import { tabUnderstandMode } from "@/lib/mcp/understand-route";
import { browserEditorModelReady, isFullEditor } from "./browser-editor-replica";
import { featurePasses } from "./features";
import { pinnedSinceMs, type SoftPinEnv, softPinMs } from "./retry-pin";
import { type MachineView, PRESENCE_WINDOW_MS, type PendingJob } from "./types";

/** The nine vision tools the editor's Chrome answers. */
export const EDITOR_VISION_TOOLS: readonly string[] = [
	"media_understand",
	"queue_qc_render",
	"editor_compare_media",
	"source_index_moments",
	"source_index_vision",
	"source_index_segments",
	"source_search_vision",
	"source_embed_cards",
	"source_index_speakers",
];

export const EDITOR_VISION_STAMP = "__editorVision";

/** When the stamp was written (epoch ms), so a stamp held too long can move. */
export const EDITOR_VISION_STAMP_AT = "__editorVisionAt";

/** Read for one release after 2026-11-03; never written. */
export const LEGACY_EDITOR_VISION_STAMPS: readonly string[] = ["__chromeIndex", "__chromeUnderstand"];

/** Same wait a tab-first job gets before a box may take it. */
export const EDITOR_VISION_GRACE_MS = 45_000;

/**
 * A vision job still pending this long spills to the editor's Chrome as well,
 * whether the replicas are busy or only look idle: one that has not claimed it
 * by now is not going to (salad-vision-8b79d15e heartbeated "ready" for hours
 * and never claimed, 2026-11-09). It sits under the tab fallback
 * (VISION_TAB_FALLBACK_MS, 2 min), so an editor box (~12 s a still) reaches a
 * scene timeline before the tab's 3B model (~20–25 s a still) does; at 3 min
 * the tab always won.
 */
export const EDITOR_VISION_SPILL_MS = 90_000;

export type EditorVisionMachine = Pick<
	MachineView,
	"instanceId" | "imageTag" | "enabled" | "status" | "gpuMode" | "features" | "lastSeenAt"
> &
	Partial<Pick<MachineView, "imageFamily" | "llmTier">>;

export function isEditorVisionTool(tool: string): boolean {
	return EDITOR_VISION_TOOLS.includes(tool);
}

function machineUp(m: EditorVisionMachine, now: number): boolean {
	return m.enabled && (m.status === "ready" || m.status === "degraded") && now - m.lastSeenAt <= PRESENCE_WINDOW_MS;
}

/** A full (9B or 4B) editor box whose Chrome can run a vision job right now. */
export function editorChromeSees(machine: EditorVisionMachine): boolean {
	return (
		isFullEditor(machine) &&
		machine.enabled &&
		(machine.status === "ready" || machine.status === "degraded") &&
		machine.gpuMode !== "llm" &&
		machine.gpuMode !== "comfy" &&
		browserEditorModelReady(machine) &&
		featurePasses(machine, "webgpu_adapter")
	);
}

/** A heartbeating editor whose Chrome sees is in the fleet. */
export function editorVisionLive(machines: EditorVisionMachine[], now: number): boolean {
	return machines.some((m) => machineUp(m, now) && editorChromeSees(m));
}

/** The box named in the job's stamp (new name first, then the two older ones), or null. */
export function editorVisionStamp(args: Record<string, unknown> | null | undefined): string | null {
	if (!args) return null;
	for (const key of [EDITOR_VISION_STAMP, ...LEGACY_EDITOR_VISION_STAMPS]) {
		const v = args[key];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return null;
}

/** This job is stamped for this box's Chrome. */
export function editorVisionStampedFor(
	machine: Pick<MachineView, "instanceId">,
	job: Pick<PendingJob, "tool" | "args">,
): boolean {
	return isEditorVisionTool(job.tool) && editorVisionStamp(job.args) === machine.instanceId;
}

/** When the stamp was written, or null for a stamp from before the time was kept. */
export function editorVisionStampedAt(args: Record<string, unknown> | null | undefined): number | null {
	const at = args?.[EDITOR_VISION_STAMP_AT];
	return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
}

/** The job's args without any editor-Chrome stamp. */
export function stripEditorVisionStamp(args: Record<string, unknown>): Record<string, unknown> {
	const out = { ...args };
	for (const key of [EDITOR_VISION_STAMP, EDITOR_VISION_STAMP_AT, ...LEGACY_EDITOR_VISION_STAMPS]) delete out[key];
	return out;
}

/** Running-vision-job rows as the busy set: each holder and when it started its oldest one. */
export function busyVisionSince(
	rows: readonly { instance_id?: unknown; started_at?: unknown }[],
): Map<string, number> {
	const busy = new Map<string, number>();
	for (const row of rows) {
		const id = typeof row.instance_id === "string" ? row.instance_id.trim() : "";
		if (!id) continue;
		const started = typeof row.started_at === "string" ? Date.parse(row.started_at) : Number.NaN;
		const prev = busy.get(id);
		if (prev === undefined || (Number.isFinite(started) && !(prev <= started))) {
			busy.set(id, started);
		}
	}
	return busy;
}

/**
 * A box that makes sentence windows and embeds their queries itself: the
 * CLIP files are on its disk (`segments_clip`, from the heartbeat). A box on
 * an image from before CLIP replaced Cosmos-Embed1 does not pass, so it is
 * never given a segment job; a tab or an editor's Chrome takes it.
 */
export function segmentBoxSees(machine: Pick<MachineView, "features">): boolean {
	return featurePasses(machine, "segments_clip");
}

/** A heartbeating box that embeds sentence windows is in the fleet. */
export function segmentBoxLive(machines: EditorVisionMachine[], now: number): boolean {
	return machines.some((m) => machineUp(m, now) && segmentBoxSees(m));
}

/**
 * A box that makes card meaning vectors itself: the bge-small files are on
 * its disk (`text_embed`, from the heartbeat). Any other box leaves a card
 * job to one that has them, an editor's Chrome or a tab.
 */
export function textEmbedBoxSees(machine: Pick<MachineView, "features">): boolean {
	return featurePasses(machine, "text_embed");
}

/** A heartbeating box that makes card meaning vectors is in the fleet. */
export function textEmbedBoxLive(machines: EditorVisionMachine[], now: number): boolean {
	return machines.some((m) => machineUp(m, now) && textEmbedBoxSees(m));
}

/** A heartbeating machine that answers with Qwen3-VL right now. */
export function qwenVisionUp(machines: EditorVisionMachine[], now: number): boolean {
	return machines.some((m) => machineUp(m, now) && featurePasses(m, "llm_qwen38_vision"));
}

/**
 * The live machines that answer this job themselves: Qwen3-VL for a
 * describe, the layout QC and scene captions; the ONNX index set for the
 * index; the CLIP files for sentence windows and their search; the
 * bge-small files for card meaning vectors; the voice models (speakers)
 * for who is talking; a box with a face recognition model (face_compare)
 * for the compare, which the Comfy scan takes as a sidecar.
 */
export function visionAnswerers(
	job: Pick<PendingJob, "tool" | "args">,
	machines: EditorVisionMachine[],
	now: number,
): EditorVisionMachine[] {
	const up = machines.filter((m) => machineUp(m, now));
	switch (job.tool) {
		case "editor_compare_media":
			return up.filter((m) => featurePasses(m, "face_compare"));
		case "source_index_vision":
			return up.filter((m) => featurePasses(m, "vision_index"));
		case "source_index_segments":
		case "source_search_vision":
			return up.filter((m) => segmentBoxSees(m));
		case "source_embed_cards":
			return up.filter((m) => textEmbedBoxSees(m));
		case "source_index_speakers":
			return up.filter((m) => featurePasses(m, "speakers"));
		default:
			return up.filter((m) => featurePasses(m, "llm_qwen38_vision"));
	}
}

/** A box answers this job itself right now. */
export function boxAnswersVisionJob(
	job: Pick<PendingJob, "tool" | "args">,
	machines: EditorVisionMachine[],
	now: number,
): boolean {
	return visionAnswerers(job, machines, now).length > 0;
}

/**
 * The editor's Chrome has a handler for this job: any of the nine tools,
 * where a media_understand must be a mode the tab answers or a scene timeline.
 */
export function editorVisionCapable(job: Pick<PendingJob, "tool" | "args">): boolean {
	if (!isEditorVisionTool(job.tool)) return false;
	if (job.tool !== "media_understand") return true;
	if (job.args.clipTimeline === true) return true;
	return tabUnderstandMode(job.args.mode ?? "describe");
}

/**
 * Pinned to another box. A lapsed soft pin still counts here: this box's page
 * claims through POST /api/mcp/jobs and isRunnableHere, which refuse a job
 * whose `__instanceId` names another box, so a stamp would strand the job.
 */
function pinnedElsewhere(args: Record<string, unknown>, instanceId: string): boolean {
	for (const key of ["__instanceId", "instanceId"]) {
		const pin = args[key];
		if (typeof pin === "string" && pin.trim() && pin.trim() !== instanceId) return true;
	}
	return false;
}

export interface EditorVisionStampInput {
	machine: EditorVisionMachine;
	job: Pick<PendingJob, "id" | "tool" | "args" | "createdAt">;
	machines: EditorVisionMachine[];
	now: number;
	/**
	 * Instance ids holding a running vision job right now (the busy replicas).
	 * As a map, each with when it started the oldest of them (epoch ms, NaN
	 * when unknown), which lets a stamp move off a holder busy all window.
	 */
	busy?: ReadonlySet<string> | ReadonlyMap<string, number>;
	/** Where JOB_SOFT_PIN_MS is read; process.env when omitted. */
	env?: SoftPinEnv;
}

function busySince(busy: EditorVisionStampInput["busy"], instanceId: string): number | null {
	if (!(busy instanceof Map)) return null;
	const since = busy.get(instanceId);
	return typeof since === "number" && Number.isFinite(since) ? since : null;
}

/**
 * A live, seeing holder keeps its stamp until JOB_SOFT_PIN_MS has passed
 * with the job still waiting: it has been running another vision job for the
 * whole window, or it has held this stamp that long (`__editorVisionAt`, or
 * the job's own creation or requeue when later). Only a box that is not
 * itself running a vision job takes the stamp over, so two busy editors do
 * not pass a job back and forth. A stamp from before the time was kept moves
 * only for a busy holder. JOB_SOFT_PIN_MS=0 keeps every live stamp.
 */
function softStampLapsed(input: EditorVisionStampInput, holderId: string): boolean {
	const ms = softPinMs(input.env);
	if (ms <= 0) return false;
	const { busy, job, machine, now } = input;
	if (busy?.has(machine.instanceId)) return false;
	const since = busySince(busy, holderId);
	if (since != null && now - since >= ms) return true;
	const stampedAt = editorVisionStampedAt(job.args);
	if (stampedAt == null) return false;
	return now - Math.max(stampedAt, pinnedSinceMs(job.args, job.createdAt)) >= ms;
}

/**
 * Should this box stamp the job for its Chrome? Past the grace window, with
 * a handler for it, not pinned to another box. A job a live replica answers
 * waits EDITOR_VISION_SPILL_MS first, busy replica or idle-looking one.
 * A stamp held by a box that went away, or that can no longer see, moves here,
 * and so does one held past the soft-pin window (softStampLapsed).
 */
export function shouldStampEditorVision(input: EditorVisionStampInput): boolean {
	const { machine, job, machines, now } = input;
	if (!job.id || !editorVisionCapable(job)) return false;
	if (!editorChromeSees(machine)) return false;
	const age = now - job.createdAt;
	if (!(age >= EDITOR_VISION_GRACE_MS)) return false;
	if (pinnedElsewhere(job.args, machine.instanceId)) return false;
	const answerers = visionAnswerers(job, machines, now);
	// A replica that answers it gets the first EDITOR_VISION_SPILL_MS; after
	// that the editor's Chrome may take it too, idle-looking replica or not.
	if (answerers.length > 0 && !(age >= EDITOR_VISION_SPILL_MS)) return false;
	const stamp = editorVisionStamp(job.args);
	if (!stamp || stamp === machine.instanceId) return stamp !== machine.instanceId;
	const holder = machines.find((m) => m.instanceId === stamp);
	if (!holder || now - holder.lastSeenAt > PRESENCE_WINDOW_MS || !editorChromeSees(holder)) return true;
	return softStampLapsed(input, holder.instanceId);
}
