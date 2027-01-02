/** The tools that make a pipeline's videos. When a queued one ends, their text and check start (finish-render.ts). Client-safe. */
const RENDER_TOOLS: ReadonlySet<string> = new Set([
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
]);

export function isPipelineRenderTool(tool: string): boolean {
	return RENDER_TOOLS.has(tool);
}

/** The videos such a run answers that it made, each with its place in To review where it has one. */
export function videosOfRun(result: unknown): Array<{ queueItemId: string; videoUrl: string }> {
	const videos = (result as { videos?: unknown } | null | undefined)?.videos;
	if (!Array.isArray(videos)) return [];
	const read = (value: unknown) => (typeof value === "string" ? value.trim() : "");
	return videos.map((video: { queueItemId?: unknown; videoUrl?: unknown } | null) => ({ queueItemId: read(video?.queueItemId), videoUrl: read(video?.videoUrl) }));
}
