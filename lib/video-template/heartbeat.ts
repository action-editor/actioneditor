/**
 * Keep a long await visible. A job that reports nothing while a voice loads
 * or a model warms looks dead to the stale-job watchdog (two minutes without
 * a progress write) and is killed under it. `onBeat` fires every `intervalMs`
 * until `work` settles, with the time elapsed so the message can say so.
 */
export async function withHeartbeat<T>(
	work: Promise<T>,
	intervalMs: number,
	onBeat: (elapsedMs: number) => void,
): Promise<T> {
	const startedAt = Date.now();
	const timer = setInterval(() => {
		try {
			onBeat(Date.now() - startedAt);
		} catch {
			/* a reporter must never break the work it reports on */
		}
	}, intervalMs);
	try {
		return await work;
	} finally {
		clearInterval(timer);
	}
}

/** "40 s" / "2 min 05 s" for a heartbeat line. */
export function elapsedLabel(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s} s`;
	const m = Math.floor(s / 60);
	const rest = s % 60;
	return `${m} min ${String(rest).padStart(2, "0")} s`;
}
