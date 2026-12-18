/**
 * GPU vision waits for an in-flight Chrome edit. The job stays pending and
 * the next drain runs it. The CPU face index does not wait.
 */

export const GPU_VISION_TOOLS = new Set([
	"queue_qc_render",
	"media_understand",
	"source_index_moments",
	"source_index_segments",
	"source_search_vision",
]);

export function partitionVisionSidecars(jobs, chromeActiveJobs) {
	const wait = [];
	const run = [];
	const busy = chromeActiveJobs > 0;
	for (const job of jobs ?? []) {
		if (busy && GPU_VISION_TOOLS.has(job?.tool)) wait.push(job);
		else run.push(job);
	}
	return { wait, run };
}
