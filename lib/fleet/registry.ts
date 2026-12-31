/**
 * Fleet registry. listReadyMachines / pickMachine / markUnhealthy.
 *
 * pickMachine is a helper the pending scheduler calls — dispatchBrowserJob
 * must not grab a box. Live occupancy wins; a history-only row is not occupancy.
 */

import { getServiceSupabase } from "@/lib/supabase/service";
import { featurePasses } from "./features";
import { familyFromTag, parseImageFamily } from "./image-family";
import {
	type PrefetchSnapshot,
	parsePrefetchDetail,
	reconcileWeightFeatures,
} from "./prefetch-status";
import {
	acceptsNewUsers,
	isLiveOccupancy,
	occupancyClass,
	occupyingOn,
	pickMachineForUser,
} from "./scheduler";
import {
	type FeatureStatus,
	type GpuMode,
	type MachineStatus,
	type MachineView,
	OCCUPANCY_LEASE_MS,
	type JobClass,
	type OccupancyRow,
	PRESENCE_WINDOW_MS,
	type Provider,
	SYNTHETIC_SALAD_INSTANCE_ID,
} from "./types";

import { isOwnCloudProvider } from "./own-cloud-hosts";
import { heldLanesOf } from "./lane-holds";
import { machineMayServeUser, workflowTargetsOf } from "./machine-owner";
import { lastHeardAt } from "./quiet";
import { withSpaceBorrowers } from "./shared-space";
import { isWorkflowMachineId } from "./workflow-stamp";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

export function asMachine(
	row: Record<string, unknown>,
	features: Record<string, FeatureStatus>,
	now = Date.now(),
): MachineView {
	return {
		instanceId: String(row.instance_id),
		provider: (row.provider as Provider) || "salad",
		status: (row.status as MachineStatus) || "ready",
		enabled: row.enabled !== false,
		controlUrl: (row.control_url as string | null) ?? null,
		controlToken: (row.control_token as string | null) ?? null,
		maxContexts: Number(row.max_contexts) || 1,
		gpuMode: (row.gpu_mode as GpuMode) || "idle",
		contexts: Number(row.contexts) || 0,
		lastSeenAt: lastHeardAt(row, now),
		...("quiet_until" in row
			? {
					quietUntil: row.quiet_until ? new Date(String(row.quiet_until)).getTime() : null,
					reachedAt: row.reached_at ? new Date(String(row.reached_at)).getTime() : null,
				}
			: {}),
		priceUsdPerHour:
			row.price_usd_per_hour != null ? Number(row.price_usd_per_hour) : null,
		gpuModel: (row.gpu_model as string | null) ?? null,
		gpuArch: (row.gpu_arch as string | null) ?? null,
		gpuCount: row.gpu_count != null ? Number(row.gpu_count) : null,
		vramGb: row.vram_gb != null ? Number(row.vram_gb) : null,
		ramGb: row.ram_gb != null ? Number(row.ram_gb) : null,
		cpuCores: row.cpu_cores != null ? Number(row.cpu_cores) : null,
		cpuModel: (row.cpu_model as string | null) ?? null,
		countryCode: (row.country_code as string | null) ?? null,
		features,
		expireAt: row.expire_at ? new Date(String(row.expire_at)).getTime() : null,
		retireAt: row.retire_at ? new Date(String(row.retire_at)).getTime() : null,
		commissionedAt: row.commissioned_at
			? new Date(String(row.commissioned_at)).getTime()
			: null,
		commissionSeconds:
			row.commission_seconds != null ? Number(row.commission_seconds) : null,
		spot: row.spot === true,
		imageTag: (row.image_tag as string | null) ?? null,
		imageFamily:
			parseImageFamily(row.image_family) ?? familyFromTag(row.image_tag as string | null),
		llmTier: (row.llm_tier as string | null) ?? null,
		driverVersion: (row.driver_version as string | null) ?? null,
		sshHost: (row.ssh_host as string | null) ?? null,
		sshPort: typeof row.ssh_port === "number" ? row.ssh_port : null,
		appVersion: (row.app_version as string | null) ?? null,
		notes: (row.notes as string | null) ?? null,
		llmOnly: isLlmOnlyNotes(row.notes as string | null),
		llmAllowed: row.llm_allowed !== false,
		livestreamMode:
			row.livestream_mode === "playlist" || row.livestream_mode === "live"
				? (row.livestream_mode as "playlist" | "live")
				: "off",
		drainTiming:
			row.drain_tick_ms != null
				? {
						tickMs: Number(row.drain_tick_ms) || 0,
						slowStep: (row.drain_slow_step as string | null) ?? null,
						slowMs: Number(row.drain_slow_ms) || 0,
					}
				: null,
		dedicatedUserId: (row.dedicated_user_id as string | null) ?? null,
		dedicatedAt: row.dedicated_at
			? new Date(String(row.dedicated_at)).getTime()
			: null,
		providerServerId: (row.provider_server_id as string | null) ?? null,
		providerOrderId: (row.provider_order_id as string | null) ?? null,
		heldLanes: heldLanesOf(row.held_lanes, { instanceId: String(row.instance_id), provider: (row.provider as string | null) ?? null }),
	};
}

/** Clore/manual always; Salad only while it is not a lost-heartbeat corpse. */
export function visibleOnFleetConsole(
	machine: Pick<MachineView, "provider" | "status">,
): boolean {
	if (machine.status === "terminated") return false;
	if (
		machine.provider === "clore" ||
		machine.provider === "manual" ||
		machine.provider === "own_gpu" ||
		isOwnCloudProvider(machine.provider)
	)
		return true;
	return machine.status !== "unhealthy";
}

/** A live poll from a box autoscale buried. The container is up, so it
 * accepts work again. */
/** The rerent marks the language box in its note; the worker reads the same flag through /api/worker/pending. */
export function isLlmOnlyNotes(notes: string | null | undefined): boolean {
	return typeof notes === "string" && notes.includes("llm-only");
}

export function reviveBuriedSalad(notes: string | null | undefined): boolean {
	return notes === "buried stale salad";
}

/** A worker polling /pending is up. Promote rent, lost-heartbeat, and a
 * Salad restart that left the old terminated row into ready. */
export function statusAfterWorkerHeartbeat(
	status: MachineStatus,
): MachineStatus {
	if (
		status === "provisioning" ||
		status === "unhealthy" ||
		status === "terminated"
	) {
		return "ready";
	}
	return status;
}

export function syntheticSaladMachine(): MachineView | null {
	const url = process.env.SALAD_WORKER_CONTROL_URL;
	const token = process.env.SALAD_CONTROL_TOKEN;
	if (!url || !token) return null;
	return {
		instanceId: SYNTHETIC_SALAD_INSTANCE_ID,
		provider: "salad",
		status: "ready",
		enabled: true,
		controlUrl: url.replace(/\/$/, ""),
		controlToken: token,
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: Date.now(),
		priceUsdPerHour: null,
		gpuModel: null,
		gpuArch: null,
		gpuCount: null,
		vramGb: null,
		cpuCores: null,
		cpuModel: null,
		countryCode: null,
		features: {},
		expireAt: null,
		retireAt: null,
		commissionedAt: null,
		commissionSeconds: null,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		llmAllowed: true,
		livestreamMode: "off",
		dedicatedUserId: null,
		dedicatedAt: null,
		providerServerId: null,
		providerOrderId: null,
	};
}

/**
 * How a seat's row names its person. One has a seat per class among this site's machines, and one of their own in each
 * group of HighLevel workflow machines that share work: with a single row for both, the seat a workflow step takes
 * would end the seat their open page holds on another machine, and that machine would look free to the next person.
 */
function seatHolder(userId: string, instanceId: string): string {
	return isWorkflowMachineId(instanceId) ? `${workflowTargetsOf(instanceId).at(-1)}/${userId}` : userId;
}

export async function loadOccupancy(
	supabase: ServiceClient,
	now = Date.now(),
): Promise<OccupancyRow[]> {
	const { data } = await supabase
		.from("worker_user_assignments")
		.select(
			"user_id, instance_id, occupying, assigned_at, last_served_at, jobs_served_this_turn, job_class",
		);
	return (data ?? [])
		.map((r) => ({
			userId: (r.user_id as string).slice((r.user_id as string).lastIndexOf("/") + 1),
			instanceId: r.instance_id as string,
			occupying: r.occupying === true,
			assignedAt: r.assigned_at
				? new Date(r.assigned_at as string).getTime()
				: 0,
			lastServedAt: r.last_served_at
				? new Date(r.last_served_at as string).getTime()
				: null,
			jobsServedThisTurn: Number(r.jobs_served_this_turn) || 0,
			jobClass: (r.job_class as OccupancyRow["jobClass"]) || "chrome_interactive",
		}))
		.filter(
			(r) =>
				r.occupying ||
				r.lastServedAt != null ||
				now - r.assignedAt < OCCUPANCY_LEASE_MS * 4,
		);
}

export async function loadMachines(
	supabase: ServiceClient,
): Promise<MachineView[]> {
	const { data: rows } = await supabase
		.from("worker_instances")
		.select("*")
		.neq("status", "terminated");
	const ids = (rows ?? []).map((r) => r.instance_id as string);
	const featuresByInstance = new Map<string, Record<string, FeatureStatus>>();
	const prefetchByInstance = new Map<string, PrefetchSnapshot>();
	if (ids.length > 0) {
		const { data: caps } = await supabase
			.from("machine_capabilities")
			.select("instance_id, feature, status, detail")
			.in("instance_id", ids);
		for (const c of caps ?? []) {
			const id = c.instance_id as string;
			const bag = featuresByInstance.get(id) ?? {};
			bag[c.feature as string] = c.status as FeatureStatus;
			featuresByInstance.set(id, bag);
			if (c.feature === "comfy_prefetch") {
				const snap = parsePrefetchDetail(c.detail);
				if (snap) prefetchByInstance.set(id, snap);
			}
		}
	}
	const machines = (rows ?? [])
		.map((r) => {
		const id = r.instance_id as string;
		const features = reconcileWeightFeatures(
			featuresByInstance.get(id) ?? {},
			prefetchByInstance.get(id) ?? null,
		);
		return asMachine(r as Record<string, unknown>, features);
	});
	await withSpaceBorrowers(supabase, machines);
	const synthetic = syntheticSaladMachine();
	if (synthetic?.controlUrl) {
		for (const m of machines) {
			if (m.provider === "salad" && !m.controlUrl) {
				m.controlUrl = synthetic.controlUrl;
				m.controlToken = m.controlToken || synthetic.controlToken;
			}
		}
	}
	if (
		synthetic &&
		!machines.some(
			(m) =>
				m.controlUrl &&
				synthetic.controlUrl &&
				m.controlUrl.replace(/\/$/, "") === synthetic.controlUrl,
		)
	) {
		machines.push(synthetic);
	}
	return machines;
}

/**
 * The machines that may run this person's work: the install's shared ones and their own. Another
 * person's machine never takes it (machine-owner.ts), so "is one up for this job?" must not count
 * it: the job then waited for a machine that would never come, past the person's own open tab.
 * A Space somebody shared with them is left out as well: it takes only what is held for it
 * (own-cloud.ts holdForOwnCloud), and that is decided there.
 */
export async function loadMachinesFor(supabase: ServiceClient, userId: string): Promise<MachineView[]> {
	return (await loadMachines(supabase)).filter((m) => machineMayServeUser(m, userId));
}

export function listReadyMachinesFrom(
	machines: MachineView[],
	occupancy: OccupancyRow[],
	now = Date.now(),
): MachineView[] {
	return machines.filter((m) => {
		// A HighLevel workflow machine takes only jobs stamped for it.
		if (isWorkflowMachineId(m.instanceId)) return false;
		if (!acceptsNewUsers(m)) return false;
		if (now - m.lastSeenAt > PRESENCE_WINDOW_MS) return false;
		// Comfy holds the GPU with contexts=0 — not a free Chrome slot.
		if (m.gpuMode === "comfy") return false;
		if (m.gpuMode === "llm") return false;
		if (m.livestreamMode === "live") return false;
		return occupyingOn(occupancy, m.instanceId, now).length < m.maxContexts;
	});
}

export async function listReadyMachines(
	supabase?: ServiceClient,
	now = Date.now(),
): Promise<MachineView[]> {
	const db = supabase ?? getServiceSupabase();
	const [machines, occupancy] = await Promise.all([
		loadMachines(db),
		loadOccupancy(db, now),
	]);
	return listReadyMachinesFrom(machines, occupancy, now);
}

export function pickMachine(opts: {
	userId: string;
	feature?: string | null;
	machines: MachineView[];
	occupancy: OccupancyRow[];
	now?: number;
}): MachineView | null {
	return pickMachineForUser({
		userId: opts.userId,
		feature: opts.feature ?? null,
		machines: opts.machines,
		occupancy: opts.occupancy,
		now: opts.now ?? Date.now(),
	});
}

/**
 * Whether a machine was turned off or is gone. A HighLevel workflow machine that is to be cancelled is turned off first,
 * and is cancelled once the job it runs is over. Null when that could not be read.
 */
export async function machineIsOff(supabase: ServiceClient, instanceId: string): Promise<boolean | null> {
	const { data, error } = await supabase.from("worker_instances").select("enabled, status").eq("instance_id", instanceId).maybeSingle();
	if (error) return null;
	return !data || data.enabled === false || data.status === "terminated";
}

/**
 * `quietUntil`: the machine's as it was read before the call that failed. One that asked since is up, and
 * its row then holds another time: it is left alone. Without it the machine is marked whatever its row says.
 */
export async function markUnhealthy(
	instanceId: string,
	reason: string,
	supabase?: ServiceClient,
	quietUntil?: number | null,
): Promise<void> {
	const db = supabase ?? getServiceSupabase();
	const down = { status: "unhealthy", notes: reason.slice(0, 2000), updated_at: new Date().toISOString() };
	const unheard = { quiet_until: null, reached_at: null };
	if (quietUntil !== undefined) {
		const row = db.from("worker_instances").update({ ...down, ...unheard }).eq("instance_id", instanceId).neq("status", "terminated");
		await (quietUntil === null ? row.is("quiet_until", null) : row.eq("quiet_until", new Date(quietUntil).toISOString()));
		return;
	}
	await db.from("worker_instances").update(down).eq("instance_id", instanceId).neq("status", "terminated");
	// Written apart, and a failure is left at that: a database that was not updated yet lacks these columns.
	await db.from("worker_instances").update(unheard).eq("instance_id", instanceId);
}

/** Fields that make `isLiveOccupancy` false and start the release hold. */
export function releaseOccupancyFields(now = Date.now()): {
	occupying: false;
	assigned_at: string;
	last_served_at: string;
	jobs_served_this_turn: number;
	updated_at: string;
} {
	return {
		occupying: false,
		assigned_at: new Date(now - OCCUPANCY_LEASE_MS * 2).toISOString(),
		last_served_at: new Date(now).toISOString(),
		jobs_served_this_turn: 0,
		updated_at: new Date(now).toISOString(),
	};
}

export async function releaseOccupancy(
	userId: string,
	supabase?: ServiceClient,
	jobClass?: JobClass,
): Promise<void> {
	const db = supabase ?? getServiceSupabase();
	let q = db
		.from("worker_user_assignments")
		.update(releaseOccupancyFields())
		.eq("user_id", userId);
	if (jobClass) q = q.eq("job_class", jobClass);
	await q;
}

export async function applyOccupancyUpdates(
	updates: import("./types").OccupancyUpdate[],
	now: number,
	supabase?: ServiceClient,
): Promise<void> {
	if (updates.length === 0) return;
	const db = supabase ?? getServiceSupabase();
	const nowIso = new Date(now).toISOString();
	for (const u of updates) {
		const jobClass =
			u.op === "release"
				? u.jobClass
				: (u.jobClass ?? "chrome_interactive");
		if (u.op === "release") {
			let q = db
				.from("worker_user_assignments")
				.update(releaseOccupancyFields(now))
				.eq("user_id", u.userId);
			if (jobClass) q = q.eq("job_class", jobClass);
			await q;
			continue;
		}
		if (u.op === "yield") {
			await db.from("worker_user_assignments").upsert(
				{
					user_id: seatHolder(u.userId, u.instanceId),
					instance_id: u.instanceId,
					job_class: jobClass,
					occupying: false,
					last_served_at: new Date(u.lastServedAt).toISOString(),
					jobs_served_this_turn: 0,
					updated_at: nowIso,
				},
				{ onConflict: "user_id,job_class" },
			);
			continue;
		}
		if (u.op === "renew") {
			await db
				.from("worker_user_assignments")
				.update({
					occupying: true,
					jobs_served_this_turn: u.jobsServedThisTurn,
					updated_at: nowIso,
				})
				.eq("user_id", seatHolder(u.userId, u.instanceId))
				.eq("instance_id", u.instanceId)
				.eq("job_class", jobClass);
			continue;
		}
		await db.from("worker_user_assignments").upsert(
			{
				user_id: seatHolder(u.userId, u.instanceId),
				instance_id: u.instanceId,
				job_class: jobClass,
				occupying: true,
				assigned_at: nowIso,
				jobs_served_this_turn: u.jobsServedThisTurn,
				updated_at: nowIso,
			},
			{ onConflict: "user_id,job_class" },
		);
	}
}

export function controlAuthFor(
	machine: Pick<MachineView, "controlToken">,
): string | null {
	return machine.controlToken || process.env.SALAD_CONTROL_TOKEN || null;
}

/**
 * The person's live seat, for the class asked or the most interactive one. A seat on a HighLevel
 * workflow machine is left out: a workflow step of theirs runs there, and nothing else may, so no
 * other work of theirs is pinned to it, and their page there is not reopened or closed.
 */
export function liveOccupancyForUser(
	occupancy: OccupancyRow[],
	userId: string,
	now: number,
	jobClass?: JobClass,
): OccupancyRow | null {
	const live = occupancy.filter(
		(r) =>
			r.userId === userId &&
			!isWorkflowMachineId(r.instanceId) &&
			isLiveOccupancy(r, now),
	);
	if (jobClass) {
		return live.find((r) => occupancyClass(r) === jobClass) ?? null;
	}
	return (
		live.find((r) => occupancyClass(r) === "chrome_interactive") ??
		live.find((r) => occupancyClass(r) === "llm_interactive") ??
		live[0] ??
		null
	);
}

export { featurePasses };
