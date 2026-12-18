/**
 * Outermost stall net for an export generator.
 *
 * Every export step awaits something — a video decode, a GPU composite, an ack
 * from the encode worker, a muxer flush — and a step that never settles would
 * hang its caller forever. This net cannot see *which* await hung, so it only
 * reports that nothing progressed. The export engine bounds the steps it owns
 * with shorter, named timeouts (see `export-engine.ts`), so those name a
 * specific cause first; this fires only for a step nothing else covers.
 *
 * It lives here rather than in a caller so the UI and automated paths share one
 * budget, and so the engine's own ceilings can be checked against it.
 */

/**
 * Max time a single `generator.next()` may take before the export is treated as
 * stalled. Sized generously so a slow-but-healthy machine (deep seek plus a
 * per-frame composite) never trips it during normal operation.
 */
export const EXPORT_STALL_TIMEOUT_MS = 120_000;

/**
 * Raised when an export step produced no progress inside the budget.
 *
 * The message deliberately keeps the word "stalled": `classifyExportFailure`
 * keys the retry ladder off it, and the cause is genuinely unknown at this
 * level, so it must not assert a GPU device loss it cannot observe.
 */
export class ExportStalledError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ExportStalledError";
	}
}

/**
 * Advance an export generator by one step, rejecting if it produces no progress
 * within `timeoutMs`.
 *
 * `describe` is called only when the watchdog fires, and should return a short
 * phrase locating the stall (phase and frame count) so the failure is
 * diagnosable without a repro.
 *
 * Note this abandons a stalled generator rather than unwinding it — the pending
 * await cannot be cancelled from here. Callers should follow a rejection with
 * `ExportEngine.cancel()` so the encode worker and its encoder are reclaimed
 * before anything retries.
 */
export async function stepWithStallWatchdog<T, R>(
	generator: AsyncGenerator<T, R>,
	describe: () => string,
	timeoutMs: number = EXPORT_STALL_TIMEOUT_MS,
): Promise<IteratorResult<T, R>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stall = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(
				new ExportStalledError(
					`Export stalled for ${timeoutMs / 1000}s with no progress ` +
						`(${describe()}) — a decode, composite, or encode step never ` +
						"completed. Aborting export.",
				),
			);
		}, timeoutMs);
	});

	try {
		return await Promise.race([generator.next(), stall]);
	} finally {
		clearTimeout(timer);
	}
}
