import type { SupabaseClient } from "@supabase/supabase-js";
import { currentSegments } from "./chain";
import { WAN_MOTION_SEC } from "../avatar/script-words";

export { currentSegments };

export type GenerationTreatAs = "joined" | "individual";

export async function createGeneration(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		pipelineId?: string | null;
		avatarId?: string | null;
		backend: "i2v" | "t2v";
		sourceImageUrl?: string | null;
		treatAs?: GenerationTreatAs;
		storylineId?: string | null;
	},
) {
	const { data, error } = await supabase
		.from("avatar_generations")
		.insert({
			user_id: opts.userId,
			pipeline_id: opts.pipelineId ?? null,
			avatar_id: opts.avatarId ?? null,
			backend: opts.backend,
			source_image_url: opts.sourceImageUrl ?? null,
			treat_as: opts.treatAs ?? "individual",
			...(opts.storylineId ? { storyline_id: opts.storylineId } : {}),
		})
		.select("*")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Failed to create generation");
	return data;
}

export async function insertSegment(
	supabase: SupabaseClient,
	opts: {
		generationId: string;
		sortOrder: number;
		version?: number;
		motionPrompt?: string;
		script?: string;
		durationSec?: number;
		continueFromSegmentId?: string | null;
		startFrameUrl?: string | null;
		endFrameUrl?: string | null;
		jobId?: string | null;
		status?: "pending" | "running" | "done" | "failed";
		lines?: unknown;
		storylineSceneId?: string | null;
		talkingStyle?: "auto" | "photo" | "stylized";
	},
) {
	const { data, error } = await supabase
		.from("avatar_generation_segments")
		.insert({
			generation_id: opts.generationId,
			sort_order: opts.sortOrder,
			version: opts.version ?? 1,
			motion_prompt: opts.motionPrompt ?? null,
			script: opts.script ?? null,
			duration_sec: opts.durationSec ?? WAN_MOTION_SEC,
			continue_from_segment_id: opts.continueFromSegmentId ?? null,
			start_frame_url: opts.startFrameUrl ?? null,
			...(opts.endFrameUrl !== undefined
				? { end_frame_url: opts.endFrameUrl || "" }
				: {}),
			...(opts.lines !== undefined ? { lines: opts.lines } : {}),
			...(opts.storylineSceneId
				? { storyline_scene_id: opts.storylineSceneId }
				: {}),
			job_id: opts.jobId ?? null,
			status: opts.status ?? "running",
			...(opts.talkingStyle ? { talking_style: opts.talkingStyle } : {}),
		})
		.select("*")
		.single();
	if (error || !data) throw new Error(error?.message ?? "Failed to create segment");
	return data;
}

export async function updateSegment(
	supabase: SupabaseClient,
	segmentId: string,
	patch: Record<string, unknown>,
) {
	const { data, error } = await supabase
		.from("avatar_generation_segments")
		.update(patch)
		.eq("id", segmentId)
		.select("*")
		.single();
	if (error) throw new Error(error.message);
	return data;
}

export async function listGenerationWithSegments(
	supabase: SupabaseClient,
	generationId: string,
) {
	const { data: generation, error } = await supabase
		.from("avatar_generations")
		.select("*")
		.eq("id", generationId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!generation) return null;
	const { data: segments, error: segErr } = await supabase
		.from("avatar_generation_segments")
		.select("*")
		.eq("generation_id", generationId)
		.order("sort_order", { ascending: true })
		.order("version", { ascending: true });
	if (segErr) throw new Error(segErr.message);
	return { generation, segments: segments ?? [] };
}

function normTakeField(value: string | null | undefined): string {
	return typeof value === "string" ? value.trim() : "";
}

/** Same line + still + motion as an already-finished take — skip Wan. */
export function takeDedupeKey(row: {
	script?: string | null;
	start_frame_url?: string | null;
	motion_prompt?: string | null;
}): string {
	return [
		normTakeField(row.script),
		normTakeField(row.start_frame_url),
		normTakeField(row.motion_prompt),
	].join("\0");
}

export function findReusableTake<
	T extends {
		status?: string | null;
		output_url?: string | null;
		script?: string | null;
		start_frame_url?: string | null;
		motion_prompt?: string | null;
		sort_order: number;
		version: number;
	},
>(
	segments: T[],
	key: {
		script?: string | null;
		startFrameUrl?: string | null;
		motionPrompt?: string | null;
		/**
		 * A caller asking for a specific seed wants a *new* render, so the
		 * dedupe must not hand back the finished take it is trying to vary.
		 */
		reseed?: boolean;
	},
): T | null {
	if (key.reseed) return null;
	const want = takeDedupeKey({
		script: key.script,
		start_frame_url: key.startFrameUrl,
		motion_prompt: key.motionPrompt,
	});
	if (!want.replace(/\0/g, "")) return null;
	return (
		currentSegments(segments).find(
			(s) =>
				s.status === "done" &&
				typeof s.output_url === "string" &&
				s.output_url &&
				takeDedupeKey(s) === want,
		) ?? null
	);
}
