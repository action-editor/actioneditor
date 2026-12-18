/**
 * POST /api/fleet/agent-tool runs an allowlisted fleet tool as a schedule's
 * creator (support@). Server only, pure, not in the runtime pack.
 */

/** Tool arguments that name a machine to act on. */
const MACHINE_ARGS = ["instanceId", "instance_id"] as const;

/**
 * The machine every machine-naming argument must point at: the caller, or the
 * box the schedule itself names (fleet_agent_schedules.instance_id). Anything
 * else is replaced by the caller, so one box cannot steer another through
 * the schedule creator's (support@'s) tools.
 */
export function boundAgentArgs(
	args: Record<string, unknown>,
	caller: string | null,
	scheduleInstance: string | null,
): Record<string, unknown> {
	const out = { ...args };
	for (const key of MACHINE_ARGS) {
		if (!(key in out)) continue;
		const named = typeof out[key] === "string" ? (out[key] as string).trim() : "";
		if (named && (named === caller || named === scheduleInstance)) continue;
		if (caller) out[key] = caller;
		else delete out[key];
	}
	return out;
}
