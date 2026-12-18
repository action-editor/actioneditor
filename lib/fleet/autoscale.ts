/** Share of fleet-minutes spent serving. The machines API reports this. */

export function utilizationPct(minutes: {
	serving: number;
	commissioning: number;
	idle: number;
	degraded: number;
	draining: number;
}): number {
	const total =
		minutes.serving +
		minutes.commissioning +
		minutes.idle +
		minutes.degraded +
		minutes.draining;
	if (total <= 0) return 0;
	return (100 * minutes.serving) / total;
}
