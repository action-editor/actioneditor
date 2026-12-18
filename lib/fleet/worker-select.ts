/**
 * Pick a GPU box an MCP caller may occupy. Pure — listing and occupy I/O live
 * in worker-status / ops. A box is shared up to the context count it reported.
 * That count is 1 when Comfy owns the GPU, and otherwise comes from RAM, so a
 * second user is admitted only where the machine said it has room.
 */

import { isWorkflowMachineId } from "./workflow-stamp";
import type { FleetActivity } from "./activity";
import { deriveFleetActivity } from "./activity";
import { occupancyClassForTool } from "./features";
import { liveOccupancyForUser } from "./registry";
import { occupyingOn, languageOnly } from "./scheduler";
import {
	type JobClass,
	type MachineView,
	type OccupancyRow,
	PRESENCE_WINDOW_MS,
} from "./types";

export function requestedInstanceId(
	args: Record<string, unknown> | null | undefined,
): string | null {
	if (!args) return null;
	for (const key of ["instanceId", "__instanceId"] as const) {
		const v = args[key];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return null;
}

export function stampWorkerInstanceArgs(
	args: Record<string, unknown>,
	instanceId: string,
): Record<string, unknown> {
	return { ...args, instanceId, __instanceId: instanceId };
}

/**
 * Comfy jobs must not inherit a Chrome `instanceId` from editor_begin /
 * worker_use — that box refuses Comfy while Chrome is up. They also must not
 * stick to the box already running this user's Comfy job. A second generation
 * stays unpinned so another free GPU can take it. Admin pins go through
 * enqueuePinnedJob, not here.
 */
export function resolveWorkerEnqueuePin(opts: {
	tool: string;
	args: Record<string, unknown>;
	occupancy: OccupancyRow[];
	userId: string;
	now: number;
}): { pin: string | null; args: Record<string, unknown> } {
	const next: Record<string, unknown> = { ...opts.args };
	const cls = occupancyClassForTool(opts.tool, next);
	if (cls === "comfy_interactive") {
		delete next.instanceId;
		delete next.__instanceId;
		return { pin: null, args: next };
	}
	let pin = requestedInstanceId(next);
	if (!pin) {
		pin =
			liveOccupancyForUser(opts.occupancy, opts.userId, opts.now, cls)
				?.instanceId ?? null;
	}
	if (pin) Object.assign(next, stampWorkerInstanceArgs(next, pin));
	return { pin, args: next };
}

export function canUseMachine(opts: {
	machine: MachineView;
	occupancy: OccupancyRow[];
	now: number;
	userId?: string | null;
	jobClass?: JobClass;
}): boolean {
	const { machine: m, occupancy, now, userId } = opts;
	if (!m.enabled || m.status !== "ready") return false;
	if (now - m.lastSeenAt > PRESENCE_WINDOW_MS) return false;
	if (m.livestreamMode === "live") return false;
	if (m.gpuMode === "comfy") return false;
	if (languageOnly(m) && opts.jobClass !== "llm_interactive") return false;
	// A HighLevel workflow Space takes only the jobs stamped for it, never a chosen session.
	if (isWorkflowMachineId(m.instanceId)) return false;
	if (m.dedicatedUserId) {
		if (!userId || m.dedicatedUserId !== userId) return false;
	}
	const others = occupyingOn(occupancy, m.instanceId, now).filter(
		(r) => r.userId !== userId,
	);
	if (others.length === 0) return true;
	// Sharing the machine does not share a login. Each user gets their own
	// Chrome profile and their own authorize cookie, so pipeline file access
	// (their files and files shared with them) stays that user's. The only hard
	// stop is the room the box reported — Comfy reports 1.
	return others.length < m.maxContexts;
}

export function recommendInstanceId(opts: {
	machines: MachineView[];
	occupancy: OccupancyRow[];
	now: number;
	userId?: string | null;
	provider?: MachineView["provider"];
}): string | null {
	const usable = opts.machines.filter((m) =>
		canUseMachine({
			machine: m,
			occupancy: opts.occupancy,
			now: opts.now,
			userId: opts.userId,
		}),
	);
	const preferred = opts.provider
		? usable.filter((m) => m.provider === opts.provider)
		: usable.filter((m) => m.provider === "clore");
	const pool = (preferred.length > 0 ? preferred : usable).slice();
	pool.sort((a, b) => {
		const ra = idleRank(a, opts.occupancy, opts.now);
		const rb = idleRank(b, opts.occupancy, opts.now);
		if (ra !== rb) return ra - rb;
		const oa = occupyingOn(opts.occupancy, a.instanceId, opts.now).length;
		const ob = occupyingOn(opts.occupancy, b.instanceId, opts.now).length;
		if (oa !== ob) return oa - ob;
		return a.instanceId.localeCompare(b.instanceId);
	});
	return pool[0]?.instanceId ?? null;
}

function idleRank(
	machine: MachineView,
	occupancy: OccupancyRow[],
	now: number,
): number {
	const activity = deriveFleetActivity({
		status: machine.status,
		enabled: machine.enabled,
		gpuMode: machine.gpuMode,
		contexts: machine.contexts,
		livestreamMode: machine.livestreamMode,
		occupyingUsers: occupyingOn(occupancy, machine.instanceId, now).length,
		lastSeenAt: machine.lastSeenAt,
		now,
		imageTag: machine.imageTag,
	});
	if (activity.kind === "idle") return 0;
	return 1;
}

export function machineActivity(
	machine: MachineView,
	occupyingUserCount: number,
	now: number,
	chromeError?: string | null,
): FleetActivity {
	return deriveFleetActivity({
		status: machine.status,
		enabled: machine.enabled,
		gpuMode: machine.gpuMode,
		contexts: machine.contexts,
		livestreamMode: machine.livestreamMode,
		occupyingUsers: occupyingUserCount,
		lastSeenAt: machine.lastSeenAt,
		now,
		chromeError,
		imageTag: machine.imageTag,
	});
}
