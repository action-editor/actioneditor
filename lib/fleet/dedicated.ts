/**
 * Dedicated vs shared pool helpers. Pure filters live here so autoscale and
 * the scheduler stay free of I/O.
 */

import {
	OCCUPANCY_LEASE_MS,
	PRESENCE_WINDOW_MS,
	type MachineView,
	type OccupancyRow,
} from "./types";
import { isOwnCloudProvider } from "./own-cloud-hosts";

function liveOccupyingOn(
	occupancy: OccupancyRow[],
	instanceId: string,
	now: number,
): number {
	return occupancy.filter(
		(r) =>
			r.instanceId === instanceId &&
			r.occupying &&
			now - r.assignedAt < OCCUPANCY_LEASE_MS,
	).length;
}

export function isDedicated(
	machine: Pick<MachineView, "dedicatedUserId"> & { provider?: MachineView["provider"] },
): boolean {
	// A user's own GPU machine is not a Clore dedicated GPU. It takes only its
	// owner's image, video and compare (lib/fleet/own-gpu.ts).
	if (machine.provider === "own_gpu") return false;
	return Boolean(machine.dedicatedUserId);
}

export function isLiveDedicated(machine: MachineView): boolean {
	if (machine.provider === "own_gpu") return false;
	if (!machine.dedicatedUserId || !machine.enabled) return false;
	return machine.status !== "terminated" && machine.status !== "unhealthy";
}

/** Ready enough to queue the owner's work. Stale heartbeat counts as down. */
export function isDedicatedBoxUp(machine: MachineView, now = Date.now()): boolean {
	if (machine.provider === "own_gpu") return false;
	if (!machine.dedicatedUserId || !machine.enabled) return false;
	if (machine.status !== "ready" && machine.status !== "degraded") return false;
	if (now - machine.lastSeenAt > PRESENCE_WINDOW_MS) return false;
	return true;
}

export function liveDedicatedUserIds(machines: MachineView[]): Set<string> {
	const ids = new Set<string>();
	for (const m of machines) {
		if (isLiveDedicated(m) && m.dedicatedUserId) ids.add(m.dedicatedUserId);
	}
	return ids;
}

/** Owners whose dedicated box can take work now — busy still counts; down does not. */
export function ownersHeldToDedicated(
	machines: MachineView[],
	now = Date.now(),
): Set<string> {
	const ids = new Set<string>();
	for (const m of machines) {
		// A user's own cloud machine does not hold its owner: the jobs it can run
		// are pinned to it (lib/fleet/own-cloud.ts), the rest go on as before.
		if (isOwnCloudProvider(m.provider)) continue;
		if (isDedicatedBoxUp(m, now) && m.dedicatedUserId) ids.add(m.dedicatedUserId);
	}
	return ids;
}

export function sharedMachines(machines: MachineView[]): MachineView[] {
	return machines.filter((m) => !isDedicated(m));
}

export function pickWarmSharedBox(
	machines: MachineView[],
	occupancy: OccupancyRow[],
	now: number,
	opts: { excludeInstanceId?: string } = {},
): MachineView | null {
	const shared = machines.filter((m) => {
		if (isDedicated(m) || m.dedicatedUserId) return false;
		if (opts.excludeInstanceId && m.instanceId === opts.excludeInstanceId) {
			return false;
		}
		if (!m.enabled || m.status !== "ready") return false;
		if (m.livestreamMode === "live") return false;
		if (m.gpuMode === "comfy") return false;
		if (m.gpuMode === "llm") return false;
		return true;
	});
	const idle = shared.filter(
		(m) =>
			liveOccupyingOn(occupancy, m.instanceId, now) === 0 &&
			(m.gpuMode === "idle" || m.gpuMode === "chrome"),
	);
	const pool = idle.length > 0 ? idle : shared;
	pool.sort((a, b) => {
		const oa = liveOccupyingOn(occupancy, a.instanceId, now);
		const ob = liveOccupyingOn(occupancy, b.instanceId, now);
		if (oa !== ob) return oa - ob;
		return (a.priceUsdPerHour ?? 0) - (b.priceUsdPerHour ?? 0);
	});
	return pool[0] ?? null;
}

export function parseDiskGb(disk: string | null | undefined): number | null {
	if (!disk) return null;
	const tb = disk.match(/([\d.]+)\s*TB/i);
	if (tb) {
		const n = Number.parseFloat(tb[1] ?? "");
		return Number.isFinite(n) ? n * 1024 : null;
	}
	const gb = disk.match(/([\d.]+)\s*GB/i);
	if (gb) {
		const n = Number.parseFloat(gb[1] ?? "");
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

export function parseCudaVersion(raw: string | number | null | undefined): number | null {
	if (raw == null || raw === "") return null;
	const m = String(raw).match(/(\d+)(?:\.(\d+))?/);
	if (!m) return null;
	const major = Number.parseInt(m[1] ?? "", 10);
	const minor = Number.parseInt(m[2] ?? "0", 10);
	if (!Number.isFinite(major)) return null;
	return major + minor / 100;
}

/**
 * Clore marketplace server IDs we will not rent. 106262 and 106605 are the
 * Argentina farm that accepted create_order, stayed HTTP 502, and reset SSH
 * — same pattern as 106261/106594. Do not same-server rerent them.
 * 114321 is the Vietnam RTX 3060 whose browser-editor container stayed HTTP
 * 502 and never heartbeated. Do not rent it again.
 */
export const DEFAULT_SERVER_DENYLIST = ["106262", "106605", "114321"] as const;

export const DEFAULT_COUNTRY_DENYLIST = [
	"AF",
	"BY",
	"CD",
	"CF",
	"CU",
	"ET",
	"HK",
	"IQ",
	"IR",
	"KP",
	"LB",
	"LY",
	"ML",
	"MM",
	"NI",
	"RU",
	"SD",
	"SO",
	"SS",
	"VE",
	"YE",
] as const;
