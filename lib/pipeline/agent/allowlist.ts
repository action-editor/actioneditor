/**
 * Pipeline-author tool allowlist. Separate from support fleet_agent_schedules.
 */

export const PIPELINE_AGENT_PLAN_TOOLS = [
	"pipeline_plan_from_sources",
	"generate_run",
	"generate_social_meta",
	"queue_qc_render",
	"queue_list",
	"media_understand",
	"editor_animate_scene",
	"editor_generate_image",
	"source_check_rss_feed",
	"clip_generate_ideas",
] as const;

export const PIPELINE_AGENT_PUBLISH_TOOLS = [
	"queue_approve",
	"queue_post_now",
	"queue_auto_schedule",
	"queue_schedule",
] as const;

export function pipelineAgentTools(autoApprove: boolean): string[] {
	if (autoApprove) {
		return [...PIPELINE_AGENT_PLAN_TOOLS, ...PIPELINE_AGENT_PUBLISH_TOOLS];
	}
	return [...PIPELINE_AGENT_PLAN_TOOLS];
}

export function isPipelineAgentTool(name: string, autoApprove: boolean): boolean {
	return pipelineAgentTools(autoApprove).includes(name);
}
