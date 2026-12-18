/**
 * LLM MCP jobs whose generate step can sit silent for minutes (a model load + a
 * long completion, in Chrome on the 9B editor for clip ideas) without a progress PATCH. Shared by
 * the stall sweep and the browser relay so both agree which tools get the
 * longer window and the off-thread heartbeat.
 *
 * Same shape as `transcribe-job-tools.ts`. Whisper can block the main thread
 * for 40+ minutes; a language job is shorter but still far past the 2-minute
 * Chrome render cutoff.
 */

export const LLM_LONG_JOB_TOOLS = ["clip_generate_ideas"] as const;

export type LlmLongJobTool = (typeof LLM_LONG_JOB_TOOLS)[number];

/** A model load + one long completion. Matches queue_qc_render's Qwen window. */
export const LLM_STALE_AFTER_MS = 10 * 60_000;

export function isLlmLongJobTool(tool: string | null | undefined): boolean {
	return (
		typeof tool === "string" &&
		(LLM_LONG_JOB_TOOLS as readonly string[]).includes(tool)
	);
}
