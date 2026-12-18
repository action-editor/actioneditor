/**
 * Reading a pipeline's source kit from Postgres. The pure rules live in
 * `lib/source/project-kit.ts` (safe to import from the browser).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	type BrandGuide,
	isBrandGuideEmpty,
	parseBrandGuide,
	parseBrandGuidePatch,
} from "@/lib/pipeline/brand-guide";
import {
	type EffectiveSourceKit,
	effectiveSourceKit,
} from "@/lib/source/project-kit";

export interface PipelineSourceKitContext {
	pipelineId: string;
	generationSettings: Record<string, unknown>;
	/** What generation consumes: the pipeline's own files, ids and brand guide. */
	kit: EffectiveSourceKit;
	effectiveBrandGuide: BrandGuide;
}

/** Load a pipeline's kit from its settings. Null when the pipeline is gone. */
export async function loadPipelineSourceKit(
	supabase: SupabaseClient,
	pipelineId: string,
): Promise<PipelineSourceKitContext | null> {
	if (!pipelineId) return null;
	const { data: pipeline, error } = await supabase
		.from("pipeline_configs")
		.select("id, generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	if (error || !pipeline?.id) return null;

	const generationSettings =
		(pipeline.generation_settings as Record<string, unknown>) ?? {};
	return {
		pipelineId: pipeline.id as string,
		generationSettings,
		kit: effectiveSourceKit(generationSettings),
		effectiveBrandGuide: parseBrandGuide(generationSettings.brandGuide),
	};
}

/** A pipeline's brand guide. */
export async function loadEffectiveBrandGuide(
	supabase: SupabaseClient,
	pipelineId: string,
): Promise<BrandGuide> {
	const ctx = await loadPipelineSourceKit(supabase, pipelineId);
	return ctx?.effectiveBrandGuide ?? {};
}

export { isBrandGuideEmpty, parseBrandGuidePatch };
