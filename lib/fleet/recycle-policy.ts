/**
 * When worker_recycle may drop leftover Chrome.
 *
 * A waiting Comfy job occupies the box before switchToComfy succeeds.
 * Leftover /worker Chrome (sticky activeJobs) then deadlocks recycle if we
 * treat that occupancy like a live Chrome session.
 */

import type { MachineView } from "./types";

export function recycleSkipReason(
	machine: Pick<MachineView, "livestreamMode" | "gpuMode">,
	occupyingCount: number,
	opts?: { instanceScoped?: boolean },
): string | null {
	if (machine.livestreamMode === "live") return "livestreamMode=live";
	if (machine.gpuMode === "llm") return "gpuMode=llm";
	if (occupyingCount <= 0) return null;
	if (machine.gpuMode === "idle") return null;
	// Targeted recycle of the stuck I2V box: leftover Chrome often still
	// reports gpuMode=chrome. Fleet-wide recycle must not kill live sessions.
	if (opts?.instanceScoped && machine.gpuMode === "chrome") return null;
	return "occupying";
}
