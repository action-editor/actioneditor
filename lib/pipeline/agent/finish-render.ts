/**
 * After a render lands in review, start social copy and the visual check.
 * Generate Ideas does not wait for a later Auto wake to do this.
 *
 * A queued run's videos start them when its job ends (both job routes). A press of Generate has no
 * job: where the pipeline posts by itself, each of its videos starts them as it is saved
 * (app/api/pipeline-queue/route.ts); elsewhere they wait for the person, who writes the text there.
 */

import { insertJob } from "@/lib/fleet/job-offer";
import { writingJobRow } from "@/lib/mcp/own-machine-writing";
import type { SupabaseService } from "@/lib/mcp/types";
import { tabRoutedArgs } from "@/lib/mcp/vision-tab-route";
import { hasWorkflowStamp } from "@/lib/mcp/workflow-args";
import { resolvePipelineQueueActor } from "@/lib/pipeline/access";
import { autoPostSettings } from "./harvest";
import { videosOfRun } from "./render-tools";

export { isPipelineRenderTool } from "./render-tools";

export function queueItemIdsFromGenerateResult(result: unknown): string[] {
	return videosOfRun(result).flatMap((video) => (video.queueItemId ? [video.queueItemId] : []));
}

async function followUpOpen(
	supabase: SupabaseService,
	userId: string,
	tool: string,
	queueItemId: string,
): Promise<boolean> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("id")
		.eq("user_id", userId)
		.eq("tool", tool)
		.in("status", ["pending", "running"])
		.contains("args", { queueItemId })
		.limit(1);
	return (data?.length ?? 0) > 0;
}

/**
 * A queued run has ended (both job routes). Nothing for a HighLevel workflow's run: its jobs run where
 * the step says, and these would carry no such stamp, so they would wait for the person's own machine or
 * go to this site's. Its videos stay in To review, for the workflow's next steps or the person.
 */
export async function followUpQueuedRun(opts: {
	supabase: SupabaseService;
	userId: string;
	args: unknown;
	result: unknown;
}): Promise<number> {
	if (hasWorkflowStamp(opts.args)) return 0;
	const pipelineId = (opts.args as { pipelineId?: unknown } | null)?.pipelineId;
	return enqueueSocialCopyForRendered({ ...opts, pipelineId: typeof pipelineId === "string" ? pipelineId : "" });
}

/** Social copy and a vision check for each new review row. Skips a row that already has that job. */
export async function enqueueSocialCopyForRendered(opts: {
	supabase: SupabaseService;
	userId: string;
	pipelineId: string;
	result: unknown;
}): Promise<number> {
	const pipelineId = opts.pipelineId.trim();
	const ids = queueItemIdsFromGenerateResult(opts.result);
	if (!pipelineId || ids.length === 0) return 0;
	// The videos are the pipeline owner's, whoever with a share made them, and so is the work on
	// them: a text job of the other account would not find the clip.
	const { effectiveUserId: userId } = await resolvePipelineQueueActor(opts.supabase as never, pipelineId, opts.userId, "editor");
	const { data: pipeline } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const { goesOut } = autoPostSettings(pipeline?.generation_settings);
	let inserted = 0;
	for (const queueItemId of ids) {
		const { data: item } = await opts.supabase
			.from("pipeline_queue")
			.select("trimmed_video_url")
			.eq("id", queueItemId)
			.eq("user_id", userId)
			.eq("pipeline_id", pipelineId)
			.maybeSingle();
		if (!item) continue;
		if (
			!(await followUpOpen(
				opts.supabase,
				userId,
				"generate_social_meta",
				queueItemId,
			))
		) {
			const { data } = await insertJob(opts.supabase, {
				user_id: userId,
				tool: "generate_social_meta",
				// On a site with no cloud worker: held for the person's own machine, key or no key.
				...(await writingJobRow(opts.supabase, userId, "generate_social_meta", {
					pipelineId,
					queueItemId,
					__background: true,
					__workerOnly: true,
				})),
				attempts: 0,
			});
			if (data?.id) inserted += 1;
		}
		// The worker downloads the render itself. A row without one is QC'd by the daily harvest.
		const videoUrl = String(item.trimmed_video_url ?? "").trim();
		if (
			!videoUrl ||
			(await followUpOpen(
				opts.supabase,
				userId,
				"queue_qc_render",
				queueItemId,
			))
		) {
			continue;
		}
		// The same "Describe, ask and compare" rule as a QC called through the
		// relay: the user's own desktop when the setting or an idle fleet says
		// so, else the box as before (lib/mcp/vision-tab-route.ts).
		const { data: qc } = await insertJob(opts.supabase, {
			user_id: userId,
			tool: "queue_qc_render",
			args: await tabRoutedArgs(opts.supabase, userId, "queue_qc_render", {
				queueItemId,
				pipelineId,
				videoUrl,
				trimmed_video_url: videoUrl,
				__background: true,
			}, { full: goesOut }),
			status: "pending",
			attempts: 0,
		});
		if (qc?.id) inserted += 1;
	}
	return inserted;
}

/**
 * The same for one video saved by a press of Generate, only where the pipeline posts it by itself:
 * with Leave in review nothing starts that the person did not ask for. Never throws: the video is saved.
 */
export async function followUpUnattendedRender(opts: {
	supabase: SupabaseService;
	userId: string;
	pipelineId: string;
	queueItemId: string;
}): Promise<number> {
	try {
		const { data: pipeline } = await opts.supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", opts.pipelineId)
			.maybeSingle();
		if (!autoPostSettings(pipeline?.generation_settings).goesOut) return 0;
		return await enqueueSocialCopyForRendered({ ...opts, result: { videos: [{ queueItemId: opts.queueItemId }] } });
	} catch (e) {
		console.warn("[finish-render] the text and check of a new video were not started", e instanceof Error ? e.message : e);
		return 0;
	}
}
