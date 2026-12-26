/**
 * Which queued job a relay handler is running, for code that must name it to
 * our server: a browser machine's clip-ideas run reads and saves through
 * routes checked against the job (lib/clip/ideas-run.ts).
 *
 * Set by the relay around each handler (`withRelayJob`). A page runs one heavy
 * job of a kind at a time; if two overlap, the later one is named until it ends.
 * Browser-safe.
 */

const running: { id: string; tool?: string }[] = [];

export async function withRelayJob<T>(jobId: string, run: () => Promise<T>, tool?: string): Promise<T> {
	const job = { id: jobId, tool };
	running.push(job);
	try {
		return await run();
	} finally {
		running.splice(running.indexOf(job), 1);
	}
}

/** Whether a queued job of such a tool runs in this page now. */
export function relayJobRuns(isTool: (tool: string) => boolean): boolean {
	return running.some((job) => job.tool !== undefined && isTool(job.tool));
}

/** The job the current handler runs, or null outside a queued job (a direct call in the editor). */
export function currentRelayJobId(): string | null {
	return running.length ? running[running.length - 1].id : null;
}
