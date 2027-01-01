/**
 * Something a save brings with it that need not follow every save: the
 * template's thumbnail, a project's copy on the site it belongs to. The editor
 * saves a few seconds after each change; these go out once a minute.
 */
export interface AtMostEvery {
	/**
	 * Run `task` when its turn comes: at once if the last one was `ms` ago or
	 * `now` is set (the person asked), else then. Only the newest that waits is
	 * run. Resolves once it ran, or at once when it has to wait.
	 */
	ask(task: () => unknown, opts?: { now?: boolean }): Promise<void>;
	/** Run what waits, now. */
	flush(): Promise<void>;
}

export function atMostEvery(ms: number): AtMostEvery {
	let startedAt = Number.NEGATIVE_INFINITY;
	let waiting: (() => unknown) | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const flush = async () => {
		if (timer) clearTimeout(timer);
		timer = null;
		const task = waiting;
		waiting = null;
		if (!task) return;
		startedAt = Date.now();
		await task();
	};
	return {
		ask(task, { now = false } = {}) {
			waiting = task;
			const left = startedAt + ms - Date.now();
			if (now || left <= 0) return flush();
			timer ??= setTimeout(() => void flush(), left);
			return Promise.resolve();
		},
		flush,
	};
}
