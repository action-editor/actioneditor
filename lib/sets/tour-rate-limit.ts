const WINDOW_MS = 60_000;
const MAX = 60;
const hits = new Map<string, number[]>();

export function tourRateLimitAllow(key: string): boolean {
	const now = Date.now();
	const prev = (hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
	if (prev.length >= MAX) {
		hits.set(key, prev);
		return false;
	}
	prev.push(now);
	hits.set(key, prev);
	return true;
}
