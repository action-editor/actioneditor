/**
 * After a render lands in review, start social copy and the visual check.
 * Generate Ideas does not wait for a later Auto wake to do this.
 */

import { ownMachineWritingArgs } from "@/lib/mcp/own-machine-writing";
import type { SupabaseService } from "@/lib/mcp/types";
import { tabRoutedArgs } from "@/lib/mcp/vision-tab-route";

const RENDER_TOOLS = new Set([
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
]);

export function isPipelineRenderTool(tool: string): boolean {
	return RENDER_TOOLS.has(tool);
}

export function queueItemIdsFromGenerateResult(result: unknown): string[] {
	if (!result || typeof result !== "object") return [];
	const videos = (result as { videos?: unknown }).videos;
	if (!Array.isArray(videos)) return [];
	const ids: string[] = [];
	for (const video of videos) {
		const id = (video as { queueItemId?: unknown } | null)?.queueItemId;
		if (typeof id === "string" && id.trim()) ids.push(id.trim());
	}
	return ids;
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
	let inserted = 0;
	for (const queueItemId of ids) {
		const { data: item } = await opts.supabase
			.from("pipeline_queue")
			.select("trimmed_video_url")
			.eq("id", queueItemId)
			.maybeSingle();
		if (
			!(await followUpOpen(
				opts.supabase,
				opts.userId,
				"generate_social_meta",
				queueItemId,
			))
		) {
			const { data } = await opts.supabase
				.from("mcp_jobs")
				.insert({
					user_id: opts.userId,
					tool: "generate_social_meta",
					// On a site with no cloud worker: held for the person's own machine, key or no key.
					args: await ownMachineWritingArgs(opts.supabase, opts.userId, "generate_social_meta", {
						pipelineId,
						queueItemId,
						__background: true,
						__workerOnly: true,
					}),
					status: "pending",
					attempts: 0,
				})
				.select("id")
				.maybeSingle();
			if (data?.id) inserted += 1;
		}
		// The worker downloads the render itself. A row without one is QC'd by the daily harvest.
		const videoUrl = String(item?.trimmed_video_url ?? "").trim();
		if (
			!videoUrl ||
			(await followUpOpen(
				opts.supabase,
				opts.userId,
				"queue_qc_render",
				queueItemId,
			))
		) {
			continue;
		}
		// The same "Describe, ask and compare" rule as a QC called through the
		// relay: the user's own desktop when the setting or an idle fleet says
		// so, else the box as before (lib/mcp/vision-tab-route.ts).
		const { data: qc } = await opts.supabase
			.from("mcp_jobs")
			.insert({
				user_id: opts.userId,
				tool: "queue_qc_render",
				args: await tabRoutedArgs(opts.supabase, opts.userId, "queue_qc_render", {
					queueItemId,
					pipelineId,
					videoUrl,
					trimmed_video_url: videoUrl,
					__background: true,
				}),
				status: "pending",
				attempts: 0,
			})
			.select("id")
			.maybeSingle();
		if (qc?.id) inserted += 1;
	}
	return inserted;
}
