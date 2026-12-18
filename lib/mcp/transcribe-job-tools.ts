/**
 * Whisper MCP jobs whose generate step can sit silent for tens of minutes
 * (model compile + inference) without a progress PATCH. Shared by the stall
 * sweep and the browser relay so both agree which tools get the longer window
 * and the off-thread heartbeat.
 */
export const TRANSCRIBE_JOB_TOOLS = [
	"project_transcribe",
	"source_transcribe",
	"editor_captions_from_audio",
] as const;

export type TranscribeJobTool = (typeof TRANSCRIBE_JOB_TOOLS)[number];

/** A long file can run for hours. 60–70 minutes of quiet is not a dead job. */
export const TRANSCRIBE_STALE_AFTER_MS = 6 * 60 * 60_000;

export function isTranscribeJobTool(tool: string | null | undefined): boolean {
	return (
		typeof tool === "string" &&
		(TRANSCRIBE_JOB_TOOLS as readonly string[]).includes(tool)
	);
}
