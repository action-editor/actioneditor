/**
 * The QC verdict on the review item. queue_qc_render runs on a vision box or
 * in a tab and its result lands in mcp_jobs; this copies what the reviewer
 * and the pipeline agent need onto pipeline_queue.qc, so the queue shows it
 * and the agent reads the row, not the job table. Written by the two job
 * routes when the job finishes (app/api/worker/jobs, app/api/mcp/jobs).
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export interface QueueQcFrame {
	/** Seconds into the rendered clip. */
	t: number;
	issues: string[];
	nsfw?: boolean;
	imageUrl?: string;
}

export interface QueueQcRecord {
	pass: boolean;
	nsfw: boolean;
	kind: string | null;
	issues: string[];
	frames: QueueQcFrame[];
	visionReady: boolean | null;
	/** The file and nudity only, no look at the pictures (lib/render/qc.ts QC_QUICK_ARG). */
	quick?: true;
	onScreenOk: boolean | null;
	beatsChecked?: number;
	jobId: string;
	/** box | browser | unknown: where the check ran. */
	where: string;
	checkedAt: string;
}

const MAX_ISSUES = 60;
const MAX_FRAMES = 40;

function asRecord(v: unknown): Record<string, unknown> | null {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function strings(v: unknown, max: number): string[] {
	return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim().slice(0, 300)).slice(0, max) : [];
}

/**
 * A finished queue_qc_render result → the record, or null when the result
 * carries no verdict (a failed job writes nothing: the last verdict stands).
 */
export function qcRecordFromResult(
	result: unknown,
	ctx: { jobId: string; where?: string | null; now?: Date },
): QueueQcRecord | null {
	const r = asRecord(result);
	const verdict = asRecord(r?.verdict);
	if (!r || !verdict || typeof verdict.pass !== "boolean") return null;
	const frames: QueueQcFrame[] = [];
	for (const raw of Array.isArray(r.frames) ? r.frames : []) {
		const f = asRecord(raw);
		const t = Number(f?.t ?? f?.time ?? f?.tSec);
		if (!f || !Number.isFinite(t)) continue;
		const issues = strings(f.issues, 10);
		const nsfw = f.nsfw === true || asRecord(f.nude)?.nsfw === true;
		// Clean frames add nothing a reviewer needs; keep the ones with a finding.
		if (!issues.length && !nsfw) continue;
		frames.push({
			t: Math.round(t * 100) / 100,
			issues,
			...(nsfw ? { nsfw: true } : {}),
			...(typeof f.imageUrl === "string" && f.imageUrl ? { imageUrl: f.imageUrl } : {}),
		});
		if (frames.length >= MAX_FRAMES) break;
	}
	return {
		pass: verdict.pass === true,
		nsfw: verdict.nsfw === true,
		kind: typeof verdict.kind === "string" ? verdict.kind : null,
		issues: strings(verdict.issues, MAX_ISSUES),
		frames,
		visionReady: typeof verdict.visionReady === "boolean" ? verdict.visionReady : null,
		...(verdict.quick === true ? { quick: true as const } : {}),
		onScreenOk: typeof verdict.onScreenOk === "boolean" ? verdict.onScreenOk : null,
		...(typeof verdict.beatsChecked === "number" ? { beatsChecked: verdict.beatsChecked } : {}),
		jobId: ctx.jobId,
		where: typeof r.where === "string" && r.where ? r.where : (ctx.where ?? "unknown"),
		checkedAt: (ctx.now ?? new Date()).toISOString(),
	};
}

/** The queue item a QC job checked, from its args. */
export function qcQueueItemId(args: unknown): string | null {
	const a = asRecord(args);
	const id = a?.queueItemId;
	return typeof id === "string" && id.trim() ? id.trim() : null;
}

/** Write the record on the item. Throws on a failed write. */
export async function persistQueueQc(
	supabase: SupabaseClient,
	queueItemId: string,
	record: QueueQcRecord,
): Promise<void> {
	const { error } = await supabase.from("pipeline_queue").update({ qc: record }).eq("id", queueItemId);
	if (error) throw new Error(error.message);
}

/**
 * The finish both job routes call for a done queue_qc_render: the record on
 * the item. A result without a verdict leaves the row as it was.
 */
export async function saveQueueQcFromJob(
	supabase: SupabaseClient,
	job: { id: string; args: unknown; result: unknown; where?: string | null },
): Promise<QueueQcRecord | null> {
	const queueItemId = qcQueueItemId(job.args);
	if (!queueItemId) return null;
	const record = qcRecordFromResult(job.result, { jobId: job.id, where: job.where });
	if (!record) return null;
	await persistQueueQc(supabase, queueItemId, record);
	return record;
}

/** The row's verdict: pass when the last check passed. `inFull`: the pictures were looked at too, which a quick check does not do. */
export function queueQcPassed(qc: unknown, inFull = false): boolean {
	const r = asRecord(qc);
	return r?.pass === true && !(inFull && r.quick === true);
}

/** One line for a queue listing: "QC passed", "QC passed (layout not checked)", "QC failed: text cutoff at 3s", "QC: nudity". */
export function queueQcSummary(qc: unknown): string | null {
	const r = asRecord(qc);
	if (!r || typeof r.pass !== "boolean") return null;
	if (r.pass) {
		const said = [r.nsfw === true ? "NSFW" : "", r.quick === true ? "layout not checked" : ""].filter(Boolean).join(", ");
		return said ? `QC passed (${said})` : "QC passed";
	}
	if (r.kind === "nudity") return "QC: nudity";
	const first = strings(r.issues, 1)[0];
	return first ? `QC failed: ${first}` : "QC failed";
}
