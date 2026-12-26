/** The tools that make a pipeline's videos. When a queued one ends, their text and check start (finish-render.ts). Client-safe. */
const RENDER_TOOLS: ReadonlySet<string> = new Set([
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
]);

export function isPipelineRenderTool(tool: string): boolean {
	return RENDER_TOOLS.has(tool);
}
