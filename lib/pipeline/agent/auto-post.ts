/**
 * After videos → Auto-approve. A finished render starts two jobs, its text and
 * its check (finish-render.ts). When the second of them finishes, the clip is
 * approved and given its time here: the next free Auto post time, a delay, or
 * now. The posting service (HighLevel, …) holds a scheduled post and sends it
 * at its time, so nothing here waits for a clock and there is no sweep.
 *
 * Both job routes call this after they saved the job's result. Whatever is not
 * ready, or not allowed, leaves the clip in To review, where a person approves
 * it as before.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { queueQcPassed } from "@/lib/pipeline/queue-qc";
import { copyIsWeak } from "@/lib/posting/copy";
import { duplicateNear } from "@/lib/posting/duplicate-times";
import { readPostingSchedule } from "@/lib/posting/schedule";
import { footageGapsFromSocialMeta } from "@/lib/render/gate";
import { autoPostSettings, shouldAutoApproveItem, socialMetaHasCopy } from "./harvest";
import { scheduleAtFromDelay } from "./settings";

const TRIGGER_TOOLS = new Set(["generate_social_meta", "queue_qc_render"]);

export type AutoPostOutcome =
	| { status: "ignored" }
	| { status: "left"; reason: string }
	| { status: "placed"; how: "post_now" | "next_slot" | "scheduled_for" };

/** What places an approved clip: the same tools a person's or an AI app's call runs. */
export interface AutoPostActions {
	postNow(ownerId: string, id: string): Promise<unknown>;
	nextSlot(ownerId: string, id: string, pipelineId: string): Promise<unknown>;
	scheduleAt(ownerId: string, id: string, scheduledFor: string): Promise<unknown>;
}

function toolActions(supabase: SupabaseClient): AutoPostActions {
	const run = async (kind: "queue" | "schedule", name: string, userId: string, args: Record<string, unknown>) => {
		const tools =
			kind === "queue"
				? (await import("@/lib/mcp/tools/queue")).queueTools
				: (await import("@/lib/mcp/tools/schedule")).scheduleTools;
		const handler = tools.find((t) => t.name === name)?.handler;
		if (!handler) throw new Error(`${name} is not available`);
		return handler(args, { supabase: supabase as never, userId });
	};
	return {
		postNow: (ownerId, id) => run("queue", "queue_post_now", ownerId, { id }),
		nextSlot: (ownerId, id, pipelineId) => run("schedule", "queue_auto_schedule", ownerId, { pipelineId, ids: [id] }),
		scheduleAt: (ownerId, id, scheduledFor) => run("queue", "queue_schedule", ownerId, { id, scheduledFor }),
	};
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The clip's jobs of one tool, newest first. */
async function jobsFor(supabase: SupabaseClient, userId: string, tool: string, queueItemId: string) {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, status, args")
		.eq("user_id", userId)
		.eq("tool", tool)
		.contains("args", { queueItemId })
		.order("created_at", { ascending: false })
		.limit(10);
	if (error) throw new Error(error.message);
	return (data ?? []) as Array<{ id: string; status: string; args: Record<string, unknown> | null }>;
}

const isOpen = (job: { status: string }) => job.status === "pending" || job.status === "running";

export async function autoPostAfterJob(
	supabase: SupabaseClient,
	job: { tool: string; userId: string; args: unknown },
	actions: AutoPostActions = toolActions(supabase),
): Promise<AutoPostOutcome> {
	if (!TRIGGER_TOOLS.has(job.tool)) return { status: "ignored" };
	const queueItemId = text((job.args as { queueItemId?: unknown } | null)?.queueItemId);
	if (!queueItemId) return { status: "ignored" };

	const { data: item } = await supabase
		.from("pipeline_queue")
		.select("id, user_id, pipeline_id, status, social_meta, trimmed_video_url, qc")
		.eq("id", queueItemId)
		.maybeSingle();
	if (!item?.pipeline_id || item.status !== "reviewing") return { status: "ignored" };
	const pipelineId = String(item.pipeline_id);
	const ownerId = String(item.user_id);

	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const { posting, on, paused, accountIds } = autoPostSettings(pipeline?.generation_settings);
	const how = posting.publish;
	if (how === "review" || !on) return { status: "ignored" };
	if (paused) return { status: "left", reason: "Auto post is paused" };

	// The clip's working title already counts as copy, so the text job itself must have finished.
	const [copyJobs, checkJobs] = await Promise.all([
		jobsFor(supabase, job.userId, "generate_social_meta", queueItemId),
		jobsFor(supabase, job.userId, "queue_qc_render", queueItemId),
	]);
	const copyDone = !copyJobs.some(isOpen) && copyJobs.some((j) => j.status === "done");
	// The verdict must be about the video that would be posted, not one rendered over since.
	const videoUrl = text(item.trimmed_video_url);
	const checked = checkJobs.find((j) => j.id === (item.qc as { jobId?: unknown } | null)?.jobId);
	const checkIsCurrent = !!videoUrl && !checkJobs.some(isOpen) && text(checked?.args?.videoUrl) === videoUrl;
	const weakCopy = copyIsWeak(item.social_meta);
	const missesFootage = footageGapsFromSocialMeta(item.social_meta).length > 0;
	const passed = checkIsCurrent && queueQcPassed(item.qc);
	// Nobody else looks at it: the quick check, which sees no picture, is not enough (lib/render/qc.ts QC_QUICK_ARG).
	const passedInFull = passed && queueQcPassed(item.qc, true);

	if (
		!shouldAutoApproveItem({
			status: String(item.status),
			hasCopy: copyDone && socialMetaHasCopy(item.social_meta),
			qcPass: passedInFull,
			autoApprove: posting.autoApprove,
			publish: how,
			hasAutoPostDestination: accountIds.length > 0,
			weakCopy,
			missesFootage,
		})
	) {
		return {
			status: "left",
			reason:
				accountIds.length === 0
					? "no account has Auto post on"
					: weakCopy
						? "its text was written with too little to go on"
						: missesFootage
							? "its video has a stretch without footage"
							: passed && !passedInFull
								? "only the quick check was done, without a look at the pictures"
								: "its text or its check is not ready, or the check failed",
		};
	}
	// queue_auto_schedule falls back to made-up times when none are set: not for a post nobody looked at.
	if (how === "next_slot" && !(await readPostingSchedule(supabase, ownerId, pipelineId))) {
		return { status: "left", reason: "no posting times are set" };
	}

	// A next free time is chosen clear of the same video (queue_auto_schedule); now and a delay are fixed times.
	const at = how === "post_now" ? new Date().toISOString() : scheduleAtFromDelay(posting);
	if (
		how !== "next_slot" &&
		(await duplicateNear(
			supabase,
			ownerId,
			{ id: queueItemId, trimmed_video_url: videoUrl, selected_account_ids: accountIds },
			Date.parse(at),
		))
	) {
		return { status: "left", reason: "the same video already goes to that platform within the hour" };
	}

	// The two jobs can finish together. Whoever moves the row out of "reviewing" places it, once.
	const { data: claimed, error } = await supabase
		.from("pipeline_queue")
		.update({ status: "approved", selected_account_ids: accountIds, updated_at: new Date().toISOString() })
		.eq("id", queueItemId)
		.eq("status", "reviewing")
		.select("id")
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!claimed) return { status: "ignored" };

	// From here a failure leaves the clip approved, under "Waiting for a time", with the service's error on it.
	if (how === "post_now") await actions.postNow(ownerId, queueItemId);
	else if (how === "next_slot") await actions.nextSlot(ownerId, queueItemId, pipelineId);
	else await actions.scheduleAt(ownerId, queueItemId, at);
	return { status: "placed", how };
}

/** The call both job routes make. Never throws: the job itself is already saved. */
export async function autoPostAfterJobSafely(
	supabase: SupabaseClient,
	job: { tool: string; userId: string; args: unknown },
): Promise<void> {
	if (!TRIGGER_TOOLS.has(job.tool)) return;
	try {
		const out = await autoPostAfterJob(supabase, job);
		if (out.status === "left") console.info(`[auto-post] left in review: ${out.reason}`);
	} catch (e) {
		console.warn("[auto-post] could not place the clip", e instanceof Error ? e.message : e);
	}
}
