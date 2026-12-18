/**
 * video-template/idle-bakes.ts — Schedule heavy one-time bakes during idle time.
 *
 * The avatar/talking-object WebM bake and the one-time character cutout matting
 * are expensive. Following the `idle-clip-analysis-runner` pattern, this module
 * defers such tasks to browser idle time (`requestIdleCallback`, falling back to
 * a short timeout) so they don't block interactive generation. Tasks run one at
 * a time in FIFO order; each returns a promise that resolves with the task's
 * result.
 */

type IdleTask<T> = () => Promise<T>;

interface QueuedTask {
	run: () => Promise<void>;
}

const queue: QueuedTask[] = [];
let draining = false;

type IdleHandle = number;
type IdleCb = (deadline: { timeRemaining: () => number; didTimeout: boolean }) => void;

function scheduleIdle(cb: IdleCb): IdleHandle {
	const ric = (globalThis as { requestIdleCallback?: (cb: IdleCb, opts?: { timeout: number }) => number })
		.requestIdleCallback;
	if (typeof ric === "function") return ric(cb, { timeout: 2000 });
	return setTimeout(() => cb({ timeRemaining: () => 16, didTimeout: true }), 50) as unknown as number;
}

function drain(): void {
	if (draining) return;
	draining = true;
	const step = () => {
		const task = queue.shift();
		if (!task) {
			draining = false;
			return;
		}
		scheduleIdle(async () => {
			try {
				await task.run();
			} finally {
				step();
			}
		});
	};
	step();
}

/**
 * Enqueue a heavy task to run during idle time. Resolves/rejects with the task's
 * outcome. When `immediateIfHidden` is true and the tab is hidden (no idle slots
 * expected), the task runs right away.
 */
export function scheduleIdleBake<T>(
	task: IdleTask<T>,
	opts: { immediateIfHidden?: boolean } = {},
): Promise<T> {
	const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
	if (opts.immediateIfHidden && hidden) {
		return task();
	}
	return new Promise<T>((resolve, reject) => {
		queue.push({
			run: async () => {
				try {
					resolve(await task());
				} catch (err) {
					reject(err);
				}
			},
		});
		drain();
	});
}

/** Number of bakes currently queued (excludes the one in flight). */
export function pendingIdleBakeCount(): number {
	return queue.length;
}
