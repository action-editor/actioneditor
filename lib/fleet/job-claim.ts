/**
 * A 3090 runs one Comfy prompt. A second pending video must be claimable by
 * another free box, and must not be started twice. A box that lost a job to
 * another one neither goes on with it nor fails it there; what it finished all
 * the same is taken.
 */
export function workerJobWriteGate(opts: {
	nextStatus: string | undefined;
	rowStatus: string | null | undefined;
	heldBy: string | null | undefined;
	caller: string | null | undefined;
	/**
	 * The holder the caller is taking over from: a Salad box whose heartbeat
	 * stopped (orphanSaladJobs). The write goes through only while that box
	 * still holds the row; the route adds `instance_id = adoptFrom` to it.
	 */
	adoptFrom?: string | null;
}): { action: "skip" } | { action: "write"; statuses: Array<"pending" | "running"> } {
	const adopting = Boolean(opts.adoptFrom) && opts.adoptFrom === opts.heldBy;
	if (
		(opts.nextStatus === "running" || opts.nextStatus === "error") &&
		opts.rowStatus === "running" &&
		Boolean(opts.heldBy) &&
		Boolean(opts.caller) &&
		opts.heldBy !== opts.caller &&
		!adopting
	) {
		return { action: "skip" };
	}
	// Two boxes can both read "pending". Only the update that still sees
	// pending wins; the other skips and takes the next video.
	if (opts.nextStatus === "running" && opts.rowStatus === "pending") {
		return { action: "write", statuses: ["pending"] };
	}
	return { action: "write", statuses: ["pending", "running"] };
}
