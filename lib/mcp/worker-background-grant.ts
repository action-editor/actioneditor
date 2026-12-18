/**
 * lib/mcp/worker-background-grant.ts — Who may take a `__background` job.
 *
 * Background work (project transcription) runs on leftover idle
 * capacity. Interactive users always win. A fleet of one may still transcribe
 * when idle. Background backlog never grows the fleet.
 *
 * Instance-counting WORKER_RESERVE_FOR_USERS is dropped: resume background on
 * a box only when (a) that box has no interactive occupancy and (b) no
 * unassigned interactive user is waiting anywhere. Machine 1 rendering A does
 * not block machine 2 from transcribing.
 */

export const BACKGROUND_GRANT_GRACE_MS = 90_000;

/** Kept for callers that still parse the env; the scheduler no longer uses it. */
export function parseReserveForUsers(raw: string | undefined): number {
	const n = Number.parseInt(raw ?? "0", 10);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** @deprecated Reserve collapsed; a 1-instance fleet transcribes when idle. */
export function effectiveBackgroundReserve(
	_reserve: number,
	_onlineCount: number,
): number {
	return 0;
}

export type WorkerInstanceBgState = {
	instanceId: string;
	bgConfirmed: boolean;
	lastGrantAt: string | null;
};

export function isInstanceOnBackground(
	row: Pick<WorkerInstanceBgState, "bgConfirmed" | "lastGrantAt">,
	now: number,
	grantGraceMs: number = BACKGROUND_GRANT_GRACE_MS,
): boolean {
	return (
		row.bgConfirmed === true ||
		(row.lastGrantAt != null &&
			new Date(row.lastGrantAt).getTime() > now - grantGraceMs)
	);
}

/**
 * True if this instance may be handed background work right now.
 */
export function shouldGrantBackground(opts: {
	thisInstanceOccupyingInteractive: boolean;
	unassignedInteractiveWaiting: boolean;
	gpuMode?: "chrome" | "comfy" | "llm" | "idle";
	/** @deprecated ignored — class-priority replaces instance-counting reserve. */
	instanceId?: string;
	instances?: WorkerInstanceBgState[];
	reserve?: number;
	hasInteractiveUsers?: boolean;
	now?: number;
	grantGraceMs?: number;
}): boolean {
	if (opts.hasInteractiveUsers === true && opts.unassignedInteractiveWaiting == null) {
		return false;
	}
	if (opts.thisInstanceOccupyingInteractive) return false;
	if (opts.unassignedInteractiveWaiting) return false;
	if (opts.gpuMode === "comfy") return false;
	if (opts.gpuMode === "llm") return false;
	return true;
}
