/**
 * Turn a plan's jobs[] into sibling mcp_jobs (no instanceId on Comfy/VL).
 * Image stills always name provider "comfy" and wait for a box (nothing draws
 * a picture in Chrome).
 */

import type { SupabaseService } from "@/lib/mcp/types";
import type { PipelineAgentJobKind, PipelinePlan, PipelinePlanJob } from "./types";

const LLM_KINDS = new Set<PipelineAgentJobKind>(["svg", "social_meta"]);
const COMFY_KINDS = new Set<PipelineAgentJobKind>(["txt2img", "i2v", "t2v"]);

export function toolForJobKind(kind: PipelineAgentJobKind): string | null {
	switch (kind) {
		case "ocr":
			return "media_understand";
		case "txt2img":
			return "editor_generate_image";
		case "i2v":
		case "t2v":
			return "editor_animate_scene";
		case "generate_run":
			return "generate_run";
		case "social_meta":
			return "generate_social_meta";
		case "qc":
			return "queue_qc_render";
		case "extract":
			return null;
		default:
			return null;
	}
}

export function argsForPlanJob(
	job: PipelinePlanJob,
	pipelineId: string,
): Record<string, unknown> | null {
	const tool = toolForJobKind(job.kind);
	if (!tool) return null;
	const base: Record<string, unknown> = {
		pipelineId,
		__background: true,
		__priority: job.kind === "generate_run" ? 0 : -1,
	};
	if (!LLM_KINDS.has(job.kind) && !["generate_run", "qc", "social_meta"].includes(job.kind)) {
		// Comfy / VL: do not pin the planner box
	}
	if (job.kind === "ocr") {
		if (job.imageUrl) {
			return { ...base, mode: "ocr", images: [job.imageUrl] };
		}
		return null;
	}
	if (job.kind === "txt2img") {
		return {
			...base,
			prompt: job.prompt ?? "",
			add: false,
			provider: "comfy",
			...(job.groupId ? { groupId: job.groupId } : {}),
			...(typeof job.slideIndex === "number" ? { slideIndex: job.slideIndex } : {}),
		};
	}
	if (job.kind === "i2v" || job.kind === "t2v") {
		return {
			...base,
			backend: job.kind === "t2v" ? "t2v" : "i2v",
			prompt: job.prompt ?? "",
			...(job.imageUrl ? { imageUrl: job.imageUrl } : {}),
		};
	}
	if (job.kind === "generate_run") {
		return {
			...base,
			pipelineId,
			mode: "all",
			...(job.slots?.length ? { slots: job.slots } : {}),
			...(job.narrateSlides === true ? { narrateSlides: true } : {}),
			...(job.voiceId ? { voiceId: job.voiceId } : {}),
		};
	}
	if (job.kind === "social_meta" || job.kind === "qc") {
		return { ...base, pipelineId };
	}
	return base;
}

export async function enqueuePlanJobs(opts: {
	supabase: SupabaseService;
	userId: string;
	pipelineId: string;
	plan: PipelinePlan;
	ocrImages?: string[];
}): Promise<string[]> {
	const jobs: PipelinePlanJob[] = [...opts.plan.jobs];
	for (const url of opts.ocrImages ?? []) {
		if (!jobs.some((j) => j.kind === "ocr" && j.imageUrl === url)) {
			jobs.unshift({ kind: "ocr", imageUrl: url });
		}
	}
	const ids: string[] = [];
	for (const job of jobs) {
		const tool = toolForJobKind(job.kind);
		const args = argsForPlanJob(job, opts.pipelineId);
		if (!tool || !args) continue;
		if (COMFY_KINDS.has(job.kind) || job.kind === "ocr") {
			delete args.__instanceId;
		}
		const { data, error } = await opts.supabase
			.from("mcp_jobs")
			.insert({
				user_id: opts.userId,
				tool,
				args,
				status: "pending",
				attempts: 0,
			})
			.select("id")
			.maybeSingle();
		if (error) throw new Error(error.message);
		if (data?.id) ids.push(data.id as string);
	}
	return ids;
}

export async function liveGraphJobIds(
	supabase: SupabaseService,
	jobIds: string[],
): Promise<string[]> {
	if (jobIds.length === 0) return [];
	const { data } = await supabase
		.from("mcp_jobs")
		.select("id, status")
		.in("id", jobIds);
	return (data ?? [])
		.filter((row) => row.status === "pending" || row.status === "running" || row.status === "paused")
		.map((row) => row.id as string);
}

export async function graphIsReady(
	supabase: SupabaseService,
	jobIds: string[],
): Promise<boolean> {
	if (jobIds.length === 0) return true;
	const live = await liveGraphJobIds(supabase, jobIds);
	return live.length === 0;
}
