/**
 * MCP clients give up on a call after about a minute, and a client that gives up
 * has no job id: the job runs on with nobody able to find it. This answers inside
 * that window with a poll handle while the work keeps going, so whatever the work
 * still does after that (stall detection, retries, session bookkeeping) still runs.
 */

export const MCP_CLIENT_WINDOW_MS = 45_000;

export async function answerWithinClientWindow(opts: {
	/** Starts the work; it reports the job id as soon as the row exists. */
	start: (onEnqueued: (jobId: string) => void) => Promise<unknown>;
	/** Holds the function open for the work (`after` from src/web/http.ts, on the route). */
	keepRunning: (work: Promise<unknown>) => void;
	handle: (jobId: string) => unknown;
	onLateError?: (jobId: string, err: unknown) => void;
	windowMs?: number;
}): Promise<unknown> {
	let announce: (jobId: string) => void = () => {};
	const enqueued = new Promise<string>((resolve) => {
		announce = resolve;
	});
	const work = opts.start(announce);
	const TIMED_OUT = Symbol("window");
	let timer: ReturnType<typeof setTimeout> | undefined;
	const windowEnd = new Promise<typeof TIMED_OUT>((resolve) => {
		timer = setTimeout(() => resolve(TIMED_OUT), opts.windowMs ?? MCP_CLIENT_WINDOW_MS);
	});
	try {
		const first = await Promise.race([work, windowEnd]);
		if (first !== TIMED_OUT) return first;
	} finally {
		clearTimeout(timer);
	}
	// Past the window with no row yet (still waking a browser): the job id is the
	// earliest thing worth answering with.
	const FINISHED = Symbol("finished");
	const jobId = await Promise.race([enqueued, work.then(() => FINISHED)]);
	if (typeof jobId !== "string") return work;
	opts.keepRunning(
		work.catch((err) => {
			opts.onLateError?.(jobId, err);
		}),
	);
	return opts.handle(jobId);
}
