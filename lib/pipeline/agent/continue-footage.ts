/**
 * After one footage file is clipped, start the next file while this run still
 * has idea budget left. One click keeps going until that budget is filled.
 */

import { clipLengthFromGenerationSettings } from "./clip-length";
import { isFootageSource } from "./classify-source";
import { planFootageWake } from "./ideas-quota";
import { planMoreIdeas } from "./more-ideas";
import { IDEAS_PASS_ARG } from "@/lib/clip/ideas-pass";
import { autoMediaAnalysisOn } from "@/lib/media/auto-analysis";
import { gatherPlannerSources } from "./gather-sources";
import { normalizePipelineAgent } from "./settings";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { ownMachineWritingArgs } from "@/lib/mcp/own-machine-writing";
import type { SupabaseService } from "@/lib/mcp/types";

export async function continueFootageClip(opts: {
	supabase: SupabaseService;
	userId: string;
	pipelineId: string;
	finishedFileId?: string;
}): Promise<void> {
	const pipelineId = opts.pipelineId.trim();
	if (!pipelineId || !opts.userId) return;
	const { data: open } = await opts.supabase
		.from("mcp_jobs")
		.select("id")
		.eq("user_id", opts.userId)
		.eq("tool", "clip_generate_ideas")
		.in("status", ["pending", "running"])
		.contains("args", { pipelineId })
		.limit(1);
	if (open && open.length > 0) return;

	const { data: row } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const gen = (row?.generation_settings ?? {}) as Record<string, unknown>;
	const agent = normalizePipelineAgent(gen.agent);
	const kit = await loadPipelineSourceKit(opts.supabase, pipelineId);
	const brandLeft =
		typeof agent.workGraph?.brandIdeasQuota === "number"
			? agent.workGraph.brandIdeasQuota
			: agent.brandIdeasPerRun;
	const remaining = Math.max(0, brandLeft);
	if (remaining <= 0) return;

	const selectedFiles = Object.values(kit?.kit.selectedFiles ?? {}).map((file) => ({
		fileId: file.fileId,
		sourceId: file.sourceId,
		provider: file.provider,
		name: file.name ?? file.fileId,
		url: file.url,
		contentType: file.contentType,
	}));
	const gathered = await gatherPlannerSources({
		supabase: opts.supabase,
		pipelineId,
		selectedFiles,
		agent,
		checkDueRss: false,
		userId: opts.userId,
	});
	const transcribedIds = gathered.blocks
		.filter((block) => block.kind === "transcript")
		.map((block) => block.id);
	const footage = gathered.footage.filter(isFootageSource);
	const footageIds = footage.map((file) => file.fileId).filter(Boolean);
	const analyzedIds = new Set<string>();
	if (opts.finishedFileId) analyzedIds.add(opts.finishedFileId);
	if (footageIds.length > 0) {
		const { data: analyzedRows } = await opts.supabase
			.from("external_media_transcripts")
			.select("provider_file_id, clip_analysis_status")
			.in("provider_file_id", footageIds);
		for (const analyzed of analyzedRows ?? []) {
			if (analyzed.clip_analysis_status === "done" && analyzed.provider_file_id) {
				analyzedIds.add(String(analyzed.provider_file_id));
			}
		}
	}
	const wake = planFootageWake({
		footage,
		transcribedIds,
		remainingQuota: remaining,
		analyzedIds,
		allowTranscribe: autoMediaAnalysisOn(),
	});
	// No fresh file: ask one already clipped again, with the list, for moments its ideas do not use.
	const more = wake.clipIdeaFiles[0]
		? null
		: await planMoreIdeas({
				supabase: opts.supabase,
				userId: opts.userId,
				pipelineId,
				steerList: agent.steerList ?? null,
				footage,
				transcribedIds,
				analyzedIds,
				remainingQuota: remaining,
			});
	const file = wake.clipIdeaFiles[0] ?? more?.file;
	if (!file?.provider || !file.fileId) return;

	const clipLen = clipLengthFromGenerationSettings(gen);
	await opts.supabase.from("mcp_jobs").insert({
		user_id: opts.userId,
		tool: "clip_generate_ideas",
		args: await ownMachineWritingArgs(opts.supabase, opts.userId, "clip_generate_ideas", {
			pipelineId,
			provider: file.provider,
			fileId: file.fileId,
			...(file.sourceId ? { sourceId: file.sourceId } : {}),
			sourceVideoUrl: file.url,
			sourceVideoName: file.name,
			maxClips: remaining,
			maxClipsBrand: Math.max(0, brandLeft),
			...(agent.steerList ? { steerList: agent.steerList } : {}),
			...(more ? { [IDEAS_PASS_ARG]: more.pass } : {}),
			minDurationSec: clipLen.minDurationSec,
			maxDurationSec: clipLen.maxDurationSec,
			__background: true,
			__workerOnly: true,
		}),
		status: "pending",
		attempts: 0,
	});
}
