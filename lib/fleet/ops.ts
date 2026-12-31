/**
 * Shared Clore fleet ops for the support@ MCP tools.
 * Never expose controlUrl / controlToken to the browser.
 */

import { AppOriginUnsetError, appOrigin } from "@/lib/site/app-origin";
import { deriveFleetActivity } from "@/lib/fleet/activity";
import { mintAuthorizeUrl } from "@/lib/fleet/authorize";
import { resolveCloreCreateImage } from "@/lib/fleet/clore-image";
import {
	clearDedicated,
	resolveUserId,
	stampDedicated,
} from "@/lib/fleet/dedicated-assign";
import {
	FLEET_TEST_KINDS,
	type FleetCurrentJob,
	type FleetMachineRow,
	type FleetRtmp,
	type FleetTestKind,
} from "@/lib/fleet/ops-types";
import { parseFleetEnv } from "@/lib/fleet/env";
import { machineFamily, type ImageFamily } from "@/lib/fleet/image-family";
import { offerJob, wakeIfSilent } from "@/lib/fleet/job-offer";
import { createCloreClient } from "@/lib/fleet/providers/clore";
import { recycleSkipReason } from "@/lib/fleet/recycle-policy";
import { rentSharedMachine } from "@/lib/fleet/rent";
import {
	applyOccupancyUpdates,
	controlAuthFor,
	liveOccupancyForUser,
	loadMachines,
	loadOccupancy,
	releaseOccupancy,
	visibleOnFleetConsole,
} from "@/lib/fleet/registry";
import { occupyingOn } from "@/lib/fleet/scheduler";
import type { MachineView } from "@/lib/fleet/types";
import { recommendInstanceId } from "@/lib/fleet/worker-select";
import { isPrefetchBundle } from "@/lib/fleet/worker-status";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { McpToolError } from "@/lib/mcp/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import { createTemplateForUser } from "@/lib/editor/template-routes";

export const IMAGE_TOO_OLD =
	"This box's image is too old for this control. Rebuild CLORE_IMAGE and re-rent.";

export {
	FLEET_TEST_KINDS,
	type FleetTestKind,
	type FleetMachineRow,
	type FleetCurrentJob,
};

export class FleetOpError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "FleetOpError";
		this.status = status;
	}
}

export function asMcpError(err: unknown): never {
	if (err instanceof FleetOpError) {
		throw new McpToolError(err.message, err.status);
	}
	if (err instanceof McpToolError) throw err;
	throw new McpToolError(err instanceof Error ? err.message : String(err), 500);
}

/** The address a rented machine opens this site at. A token goes there with it, so it is surely the site's (lib/site/app-origin.ts). */
function machineOrigin(): string {
	const origin = appOrigin({ worker: true, forOthers: true });
	if (!origin) throw new FleetOpError(new AppOriginUnsetError("a rented machine").message, 500);
	return origin;
}

function fixtureUrl(name: string): string {
	return `${machineOrigin()}/fleet-fixtures/${name}`;
}

type ServiceClient = ReturnType<typeof getServiceSupabase>;

async function requireMachine(
	supabase: ServiceClient,
	instanceId: string,
): Promise<MachineView> {
	const machines = await loadMachines(supabase);
	const m = machines.find((x) => x.instanceId === instanceId);
	if (!m) throw new FleetOpError(`No live worker ${instanceId}`, 404);
	return m;
}

async function controlFetch(
	machine: MachineView,
	path: string,
	opts: {
		method: "GET" | "POST";
		body?: Record<string, unknown>;
		timeoutMs?: number;
	} = {
		method: "POST",
	},
): Promise<{
	ok: boolean;
	status: number;
	body: Record<string, unknown> | null;
}> {
	if (!machine.controlUrl) throw new FleetOpError("no control url", 404);
	const token = controlAuthFor(machine);
	if (!token) throw new FleetOpError("no control token", 401);
	let res: Response;
	try {
		res = await fetch(`${machine.controlUrl.replace(/\/$/, "")}${path}`, {
			method: opts.method,
			headers: {
				Authorization: `Bearer ${token}`,
				...(opts.method === "POST"
					? { "Content-Type": "application/json" }
					: {}),
			},
			body:
				opts.method === "POST" ? JSON.stringify(opts.body ?? {}) : undefined,
			signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
		});
	} catch (e) {
		throw new FleetOpError(
			e instanceof Error ? e.message : "control request failed",
			502,
		);
	}
	if (res.status === 404) throw new FleetOpError(IMAGE_TOO_OLD, 409);
	const json = (await res.json().catch(() => null)) as Record<
		string,
		unknown
	> | null;
	if (!res.ok) {
		const msg =
			(typeof json?.error === "string" && json.error) ||
			`control ${path} → ${res.status}`;
		throw new FleetOpError(msg, res.status);
	}
	return { ok: true, status: res.status, body: json };
}

async function controlPost(
	machine: MachineView,
	path: string,
	body: Record<string, unknown> = {},
): Promise<{
	ok: boolean;
	status: number;
	body: Record<string, unknown> | null;
}> {
	return controlFetch(machine, path, { method: "POST", body });
}

export async function postMachineControl(
	instanceId: string,
	path: string,
	body: Record<string, unknown> = {},
	timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
	const supabase = getServiceSupabase();
	const machine = await requireMachine(supabase, instanceId);
	const out = await controlFetch(machine, path, {
		method: "POST",
		body,
		timeoutMs,
	});
	return out.body ?? { ok: true };
}

export async function pickIdleControlBox(opts?: {
	needVision?: boolean;
	/** A probed feature the box must pass (e.g. face_compare for a face recognition model). */
	needFeature?: string;
}): Promise<MachineView> {
	const supabase = getServiceSupabase();
	const machines = (await loadMachines(supabase)).filter(
		(m) =>
			// Those run only jobs stamped for them (lib/fleet/workflow-stamp.ts), and this work carries no stamp.
			!isWorkflowMachineId(m.instanceId) &&
			m.status === "ready" &&
			m.enabled &&
			m.controlUrl &&
			m.livestreamMode !== "live" &&
			m.gpuMode !== "comfy",
	);
	const occupancy = await loadOccupancy(supabase, Date.now());
	const free = machines.filter(
		(m) => occupyingOn(occupancy, m.instanceId, Date.now()).length === 0,
	);
	const pool = free.length > 0 ? free : machines;
	const want = opts?.needVision
		? pool.filter((m) => m.features.llm_qwen38_vision === "pass")
		: opts?.needFeature
			? pool.filter((m) => m.features[opts.needFeature as string] === "pass")
			: pool;
	const candidates = opts?.needFeature ? want : want.length > 0 ? want : pool;
	const pick = candidates.find(
		(m) =>
			m.gpuMode === "idle" || m.gpuMode === "llm" || m.gpuMode === "chrome",
	);
	if (!pick) throw new FleetOpError("No idle GPU box is available", 503);
	return pick;
}

function parseRtmpBlock(raw: unknown): FleetRtmp | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	return {
		ingestHost: typeof r.ingestHost === "string" ? r.ingestHost : null,
		key: typeof r.key === "string" ? r.key : null,
		keyConfigured: r.keyConfigured === true,
		playbackUrl: typeof r.playbackUrl === "string" ? r.playbackUrl : null,
		platform: typeof r.platform === "string" ? r.platform : null,
	};
}

async function readMachineRtmp(
	machine: MachineView,
): Promise<FleetRtmp | null> {
	if (!machine.controlUrl) return null;
	try {
		const out = await controlFetch(machine, "/control/stream/status", {
			method: "GET",
			timeoutMs: 4_000,
		});
		return parseRtmpBlock(out.body?.rtmp);
	} catch {
		return null;
	}
}

const CONSOLE_STATUS_RANK: Record<string, number> = {
	ready: 0,
	degraded: 1,
	warming: 2,
	provisioning: 3,
	draining: 4,
	unhealthy: 5,
	terminated: 6,
};

export async function listFleetRows(
	supabase: ServiceClient = getServiceSupabase(),
): Promise<FleetMachineRow[]> {
	const now = Date.now();
	const [loaded, occupancy] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase, now),
	]);
	const machines = loaded.filter(visibleOnFleetConsole).sort((a, b) => {
		const ra = CONSOLE_STATUS_RANK[a.status] ?? 9;
		const rb = CONSOLE_STATUS_RANK[b.status] ?? 9;
		if (ra !== rb) return ra - rb;
		return a.instanceId.localeCompare(b.instanceId);
	});
	const ids = machines.map((m) => m.instanceId);
	const jobsByInstance = new Map<string, FleetCurrentJob>();
	if (ids.length > 0) {
		const { data } = await supabase
			.from("mcp_jobs")
			.select("id, tool, status, instance_id, created_at")
			.in("instance_id", ids)
			.in("status", ["pending", "running"])
			.order("created_at", { ascending: false })
			.limit(200);
		for (const row of data ?? []) {
			const iid = row.instance_id as string;
			if (jobsByInstance.has(iid)) continue;
			jobsByInstance.set(iid, {
				id: row.id as string,
				tool: (row.tool as string) ?? "",
				status: (row.status as string) ?? "",
				createdAt: (row.created_at as string) ?? "",
			});
		}
	}
	const sshPasswordById = new Map<string, string>();
	if (ids.length > 0) {
		// Service-role read, returned only through the support@ console tools.
		const { data } = await supabase
			.from("worker_instances")
			.select("instance_id, ssh_password")
			.in("instance_id", ids);
		for (const row of data ?? []) {
			if (typeof row.ssh_password === "string" && row.ssh_password) {
				sshPasswordById.set(row.instance_id as string, row.ssh_password);
			}
		}
	}
	const ownerIds = [
		...new Set(
			machines
				.map((m) => m.dedicatedUserId)
				.filter((id): id is string => Boolean(id)),
		),
	];
	const owners = new Map<
		string,
		{ email: string | null; name: string | null }
	>();
	if (ownerIds.length > 0) {
		const { data } = await supabase
			.from("users")
			.select("id, email, name")
			.in("id", ownerIds);
		for (const row of data ?? []) {
			owners.set(row.id as string, {
				email: (row.email as string | null) ?? null,
				name: (row.name as string | null) ?? null,
			});
		}
	}
	const rows = await Promise.all(
		machines.map(async (m) => {
			const occupyingUserCount = occupyingOn(
				occupancy,
				m.instanceId,
				now,
			).length;
			const rtmp = m.controlUrl ? await readMachineRtmp(m) : null;
			return {
				instanceId: m.instanceId,
				provider: m.provider,
				status: m.status,
				enabled: m.enabled,
				gpuModel: m.gpuModel,
				vramGb: m.vramGb,
				imageTag: m.imageTag,
				imageFamily: machineFamily(m),
				llmTier: m.llmTier ?? null,
				driverVersion: m.driverVersion ?? null,
				ssh: m.sshHost && m.sshPort ? `ssh -p ${m.sshPort} root@${m.sshHost}` : null,
				sshPassword: sshPasswordById.get(m.instanceId) ?? null,
				gpuMode: m.gpuMode,
				livestreamMode: m.livestreamMode ?? "off",
				contexts: m.contexts,
				lastSeenAt: m.lastSeenAt,
				drainTiming: m.drainTiming ?? null,
				occupyingUserCount,
				activity: deriveFleetActivity({
					status: m.status,
					enabled: m.enabled,
					gpuMode: m.gpuMode,
					contexts: m.contexts,
					livestreamMode: m.livestreamMode,
					occupyingUsers: occupyingUserCount,
					lastSeenAt: m.lastSeenAt,
					now,
					imageTag: m.imageTag,
					imageFamily: m.imageFamily,
				}),
				currentJob: jobsByInstance.get(m.instanceId) ?? null,
				rtmp,
				dedicatedUserId: m.dedicatedUserId ?? null,
				dedicatedUserEmail: m.dedicatedUserId
					? (owners.get(m.dedicatedUserId)?.email ?? null)
					: null,
				dedicatedUserName: m.dedicatedUserId
					? (owners.get(m.dedicatedUserId)?.name ?? null)
					: null,
				llmReady: m.features.llm_qwen38 === "pass",
				llmState:
					m.features.llm_qwen38 === "pass"
						? ("ready" as const)
						: m.features.llm_qwen38 === "unknown"
							? ("downloading" as const)
							: ("missing" as const),
			};
		}),
	);
	return rows;
}

export async function probeMachine(instanceId: string) {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	return controlPost(m, "/control/capability-probe", { comfy: true });
}

export async function selftestMachine(
	instanceId: string,
	kind: "txt2img" | "image_edit" | "i2v" | "t2v",
) {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	return controlPost(m, "/control/selftest", { kind });
}

export async function recycleMachine(instanceId: string, force = true) {
	const supabase = getServiceSupabase();
	const now = Date.now();
	const [m, occupancy] = await Promise.all([
		requireMachine(supabase, instanceId),
		loadOccupancy(supabase, now),
	]);
	const skip = recycleSkipReason(
		m,
		occupyingOn(occupancy, m.instanceId, now).length,
		{ instanceScoped: true },
	);
	if (skip) {
		throw new FleetOpError(skip, 409);
	}
	return controlPost(m, "/control/recycle", { force });
}

export async function reloadMachinePages(instanceId: string) {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	return controlPost(m, "/control/reload-pages", { force: false });
}

/** Stop or resume new work on a live box. Does not cancel the Clore order. */
export async function setMachineCordon(
	instanceId: string,
	cordoned: boolean,
	notes?: string | null,
) {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	const nowIso = new Date().toISOString();
	if (cordoned) {
		const stamp = (notes?.trim() || "cordoned").slice(0, 2000);
		const { error } = await supabase
			.from("worker_instances")
			.update({
				enabled: false,
				notes: stamp,
				updated_at: nowIso,
			})
			.eq("instance_id", instanceId);
		if (error) throw new FleetOpError(error.message, 500);
		return { ok: true, instanceId, enabled: false, cordoned: true, notes: stamp };
	}
	const keepNotes =
		m.notes && m.notes !== "cordoned" && !m.notes.startsWith("cordoned")
			? m.notes
			: null;
	const { error } = await supabase
		.from("worker_instances")
		.update({
			enabled: true,
			notes: keepNotes,
			updated_at: nowIso,
		})
		.eq("instance_id", instanceId);
	if (error) throw new FleetOpError(error.message, 500);
	return { ok: true, instanceId, enabled: true, cordoned: false, notes: keepNotes };
}

export async function setMachineLlm(instanceId: string, enabled: boolean) {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	if (enabled && m.llmAllowed === false) {
		throw new FleetOpError(
			"this box does not run language mode (Chrome, Comfy, and vision only)",
			409,
		);
	}
	return controlFetch(m, "/control/llm", {
		method: "POST",
		body: { enabled },
		// Spawn returns immediately (starting: true). Do not wait 180s here —
		// the Clore HTTPS gateway 504s around 50s and the default control
		// timeout is 15s. Drain waits locally for /health before SVG jobs.
		timeoutMs: enabled ? 25_000 : 20_000,
	});
}

/** In-Chrome Qwen 3.5 9B on a browser-editor box. Uses the control token. */
export async function completeChromeQwen9(
	instanceId: string,
	opts: {
		prompt: string;
		systemPrompt?: string;
		maxTokens?: number;
		temperature?: number;
		userId: string;
		timeoutMs?: number;
	},
): Promise<{ text: string; modelId?: string; fellBack?: boolean }> {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	const out = await controlFetch(m, "/v1/llm", {
		method: "POST",
		body: {
			prompt: opts.prompt,
			systemPrompt: opts.systemPrompt,
			maxTokens: opts.maxTokens,
			temperature: opts.temperature,
			userId: opts.userId,
			task: "contentWriting",
		},
		timeoutMs: opts.timeoutMs ?? 110_000,
	});
	const text = typeof out.body?.text === "string" ? out.body.text : "";
	// Pages from before the bridge reported its model leave these out.
	const modelId = typeof out.body?.modelId === "string" ? out.body.modelId : undefined;
	const fellBack = typeof out.body?.fellBack === "boolean" ? out.body.fellBack : undefined;
	return { text, modelId, fellBack };
}

export async function completeMachineLlm(
	instanceId: string,
	opts: {
		prompt?: string;
		systemPrompt?: string;
		maxTokens?: number;
		temperature?: number;
		/** Forwarded for newer worker images; current /control/llm/complete uses prompt. */
		messages?: Array<{ role: string; content: string }>;
		timeoutMs?: number;
	} = {},
) {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	const { timeoutMs, ...body } = opts;
	const out = await controlFetch(m, "/control/llm/complete", {
		method: "POST",
		body,
		timeoutMs: timeoutMs ?? 200_000,
	});
	return out.body ?? { ok: true };
}

export async function prefetchMachine(instanceId: string, bundle: string) {
	if (!isPrefetchBundle(bundle)) {
		throw new FleetOpError(`Unknown bundle "${bundle}"`, 400);
	}
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	const { data } = await supabase
		.from("machine_capabilities")
		.select("detail")
		.eq("instance_id", instanceId)
		.eq("feature", "prefetch_wanted")
		.maybeSingle();
	const existing = Array.isArray(
		(data?.detail as { bundles?: unknown } | null)?.bundles,
	)
		? ((data?.detail as { bundles: string[] }).bundles ?? [])
		: [];
	const bundles = [...new Set([...existing, bundle])];
	await supabase.from("machine_capabilities").upsert(
		{
			instance_id: instanceId,
			feature: "prefetch_wanted",
			status: "unknown",
			checked_at: new Date().toISOString(),
			detail: { bundles },
		},
		{ onConflict: "instance_id,feature" },
	);
	// Its next ask delivers what was written. The call below reaches only a machine with an address on its row.
	if (!m.controlUrl) await wakeIfSilent(supabase, m);
	return controlPost(m, "/control/prefetch", { bundle });
}

export async function setMachineRtmp(
	instanceId: string,
	rtmp: { url?: string; key?: string; playbackUrl?: string; platform?: string },
) {
	const supabase = getServiceSupabase();
	const m = await requireMachine(supabase, instanceId);
	const body: Record<string, unknown> = {};
	if (rtmp.url != null) {
		const url = rtmp.url.trim().replace(/\/$/, "");
		if (url && !/^rtmps?:\/\//i.test(url)) {
			throw new FleetOpError("url must be rtmp:// or rtmps://", 400);
		}
		body.url = url;
	}
	if (rtmp.key != null) body.key = rtmp.key.trim();
	if (rtmp.playbackUrl != null) body.playbackUrl = rtmp.playbackUrl;
	if (rtmp.platform != null) body.platform = rtmp.platform;
	return controlPost(m, "/control/stream/rtmp", body);
}

async function occupyAndEnsure(opts: {
	machine: MachineView;
	userId: string;
}) {
	// An agency's, a location's or this site's machine for workflow steps: no person's page opens there.
	if (isWorkflowMachineId(opts.machine.instanceId)) {
		throw new FleetOpError("this box runs HighLevel workflow steps only", 409);
	}
	if (opts.machine.livestreamMode === "live") {
		throw new FleetOpError("livestreamMode=live", 409);
	}
	if (opts.machine.gpuMode === "comfy") {
		throw new FleetOpError("gpuMode=comfy; Chrome tests cannot start", 409);
	}
	const appBaseUrl = machineOrigin();
	const supabase = getServiceSupabase();
	const now = Date.now();
	const occupancy = await loadOccupancy(supabase, now);
	const others = occupyingOn(occupancy, opts.machine.instanceId, now).filter(
		(r) => r.userId !== opts.userId,
	);
	// Room comes from the box: RAM on any image, one user when Comfy is on.
	// Each occupy still authorizes as this user, so their files stay theirs.
	if (others.length >= opts.machine.maxContexts) {
		throw new FleetOpError("box is occupied by another user", 409);
	}
	await applyOccupancyUpdates(
		[
			{
				op: "occupy",
				userId: opts.userId,
				instanceId: opts.machine.instanceId,
				jobsServedThisTurn: 0,
				jobClass: "chrome_interactive",
			},
		],
		now,
		supabase,
	);
	const authorizeUrl = mintAuthorizeUrl({
		userId: opts.userId,
		instanceId: opts.machine.instanceId,
		appBaseUrl,
	});
	if (!authorizeUrl) {
		throw new FleetOpError("WORKER_TOKEN_SECRET is not configured", 500);
	}
	await controlPost(opts.machine, "/control/ensure-worker", {
		userId: opts.userId,
		authorizeUrl,
	});
}

export async function useMachineForUser(opts: {
	userId: string;
	instanceId?: string | null;
	release?: boolean;
	provider?: MachineView["provider"];
}): Promise<{
	ok: true;
	instanceId: string | null;
	occupied: boolean;
	recommended: boolean;
}> {
	if (opts.release) {
		const supabase = getServiceSupabase();
		const now = Date.now();
		const occupancy = await loadOccupancy(supabase, now);
		const held = liveOccupancyForUser(
			occupancy,
			opts.userId,
			now,
			"chrome_interactive",
		);
		await releaseOccupancy(opts.userId, supabase, "chrome_interactive");
		if (held?.instanceId) {
			try {
				await recycleMachine(held.instanceId, false);
			} catch {
				// 409 livestream / comfy — occupancy already dropped.
			}
		}
		return { ok: true, instanceId: null, occupied: false, recommended: false };
	}
	const supabase = getServiceSupabase();
	const now = Date.now();
	const [machines, occupancy] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase, now),
	]);
	const requested = (opts.instanceId ?? "").trim();
	const recommended = !requested;
	const instanceId =
		requested ||
		recommendInstanceId({
			machines,
			occupancy,
			now,
			userId: opts.userId,
			provider: opts.provider ?? "clore",
		});
	if (!instanceId) {
		throw new FleetOpError(
			"No usable GPU box. worker_status.usable must be true (ready, not Comfy, not Qwen-pinned, not livestream-live, not dedicated to someone else).",
			409,
		);
	}
	const machine = machines.find((m) => m.instanceId === instanceId);
	if (!machine) throw new FleetOpError(`No live worker ${instanceId}`, 404);
	if (machine.dedicatedUserId && machine.dedicatedUserId !== opts.userId) {
		throw new FleetOpError("this box is dedicated to another user", 409);
	}
	if (!machine.enabled || machine.status !== "ready") {
		throw new FleetOpError(
			`box ${instanceId} is ${machine.status} (need ready)`,
			409,
		);
	}
	await occupyAndEnsure({ machine, userId: opts.userId });
	return { ok: true, instanceId, occupied: true, recommended };
}

async function enqueuePinnedJob(opts: {
	userId: string;
	instanceId: string;
	tool: string;
	args: Record<string, unknown>;
}): Promise<{ jobId: string }> {
	const supabase = getServiceSupabase();
	// A test of this box: the pin never lapses to another one (lib/fleet/retry-pin.ts).
	const args = {
		...opts.args,
		__workerOnly: true,
		__instanceId: opts.instanceId,
		__pinHard: true,
	};
	const { data, error } = await supabase
		.from("mcp_jobs")
		.insert({
			user_id: opts.userId,
			tool: opts.tool,
			args,
			status: "pending",
			instance_id: opts.instanceId,
			attempts: 0,
		})
		.select("id")
		.single();
	if (error || !data) {
		throw new FleetOpError(error?.message ?? "Failed to enqueue job", 500);
	}
	const jobId = data.id as string;
	offerJob({ id: jobId, tool: opts.tool, userId: opts.userId, args });
	return { jobId };
}

export async function runFleetTest(opts: {
	instanceId: string;
	kind: FleetTestKind;
	userId: string;
}): Promise<Record<string, unknown>> {
	const kind = opts.kind;
	if (!(FLEET_TEST_KINDS as readonly string[]).includes(kind)) {
		throw new FleetOpError(`Unknown test kind "${kind}"`, 400);
	}
	if (kind === "set_cuboid") {
		// The worker's /control/selftest has no set_cuboid workflow yet. Refuse
		// rather than fall through to the render_transcript path below.
		throw new FleetOpError("set_cuboid self-test is not supported by the worker yet", 501);
	}
	if (kind === "probe") {
		const out = await probeMachine(opts.instanceId);
		return { ok: true, kind, ...out.body, status: "accepted" };
	}
	if (
		kind === "txt2img" ||
		kind === "image_edit" ||
		kind === "i2v" ||
		kind === "t2v"
	) {
		const out = await selftestMachine(opts.instanceId, kind);
		return { ok: true, kind, ...out.body, status: "accepted" };
	}
	const supabase = getServiceSupabase();
	const machine = await requireMachine(supabase, opts.instanceId);
	if (kind === "llm" && machine.imageFamily !== "browser-editor") {
		// The llama-server 27B was retired 2026-11-03; language runs in the
		// browser-editor's Chrome now, so no other family has a model to test.
		throw new FleetOpError(
			`kind=llm tests the in-Chrome Qwen on browser-editor boxes; this box is ${machine.imageFamily ?? "of an unknown family"}`,
			409,
		);
	}
	if (machine.gpuMode === "llm") {
		throw new FleetOpError("gpuMode=llm; Chrome tests cannot start", 409);
	}
	await occupyAndEnsure({ machine, userId: opts.userId });

	if (kind === "llm") {
		const started = Date.now();
		const out = await completeChromeQwen9(opts.instanceId, {
			prompt: "Reply with the single word pong.",
			maxTokens: 16,
			temperature: 0,
			userId: opts.userId,
			// The Clore HTTPS gateway gives up around 50 s.
			timeoutMs: 48_000,
		});
		const answered = out.text.trim().length > 0;
		return {
			ok: answered && out.fellBack !== true,
			kind,
			status: "done",
			tier: machine.llmTier ?? null,
			modelId: out.modelId ?? null,
			fellBack: out.fellBack ?? null,
			text: out.text.trim().slice(0, 200),
			ms: Date.now() - started,
		};
	}

	if (kind === "transcribe") {
		const url = fixtureUrl("smoke.wav");
		const { jobId } = await enqueuePinnedJob({
			userId: opts.userId,
			instanceId: opts.instanceId,
			tool: "source_transcribe",
			args: {
				provider: "url",
				fileId: `fleet-smoke-${opts.instanceId}`,
				url,
				mediaType: "audio",
				name: "fleet-smoke.wav",
			},
		});
		return {
			ok: true,
			kind,
			status: "running",
			jobId,
			note: "Poll mcp_job_status with this jobId.",
		};
	}

	const srtUrl = fixtureUrl("transcript.srt");
	const created = await createTemplateForUser(opts.userId, {
		name: `__fleet_smoke_transcript_${opts.instanceId.slice(0, 8)}`,
		edit: {
			timeline: {
				background: "#111111",
				// Track 0 is drawn on top: the caption first, the full-frame still
				// behind it (the other way round, the still covered the caption).
				tracks: [
					{
						clips: [
							{
								start: 0,
								length: 4,
								asset: {
									type: "rich-caption",
									src: srtUrl,
									font: { family: "Inter", size: 42, color: "#ffffff" },
									animation: { style: "karaoke" },
								},
							},
						],
					},
					{
						clips: [
							{
								asset: {
									type: "image",
									src: fixtureUrl("still.png"),
								},
								start: 0,
								length: 4,
								fit: "cover",
							},
						],
					},
				],
			},
			output: { format: "mp4", fps: 30, size: { width: 720, height: 1280 } },
		},
	});
	if (!created.ok) {
		throw new FleetOpError(created.error, created.status);
	}
	const templateId = created.data.id as string;
	const { jobId } = await enqueuePinnedJob({
		userId: opts.userId,
		instanceId: opts.instanceId,
		tool: "template_render_video",
		args: {
			templateId,
			outputQuality: "720p",
			addToReviewQueue: false,
			title: "Fleet transcript smoke",
		},
	});
	return {
		ok: true,
		kind,
		status: "running",
		jobId,
		templateId,
		note: "Poll mcp_job_status with this jobId.",
	};
}

export async function dedicateMachine(opts: {
	instanceId: string;
	userId?: string | null;
	email?: string | null;
}) {
	const supabase = getServiceSupabase();
	await requireMachine(supabase, opts.instanceId);
	let userId: string;
	try {
		userId = await resolveUserId({
			userId: opts.userId,
			email: opts.email,
			supabase,
		});
	} catch (e) {
		throw new FleetOpError(e instanceof Error ? e.message : String(e), 400);
	}
	await stampDedicated({
		instanceId: opts.instanceId,
		userId,
		supabase,
	});
	return { ok: true, instanceId: opts.instanceId, dedicatedUserId: userId };
}

export async function undedicateMachine(instanceId: string) {
	const supabase = getServiceSupabase();
	await requireMachine(supabase, instanceId);
	const cleared = await clearDedicated({ instanceId, supabase });
	return { ok: true, instanceId, cleared };
}

/**
 * Rent one Clore box of a family through the same path the autoscaler uses,
 * so the order carries the family env, the SSH password and the family's
 * pinned image. serverId pins a marketplace host; otherwise the ranked pool.
 */
export async function rentFleetMachine(opts: {
	family: ImageFamily;
	serverId?: string | null;
	spot?: boolean;
	notes?: string;
}): Promise<{
	instanceId: string;
	family: ImageFamily;
	image: string;
	imageTag: string;
	ssh: string | null;
	sshPassword: string | null;
}> {
	if (opts.family !== "ai-image-video" && opts.family !== "browser-editor") {
		throw new FleetOpError(
			`${opts.family} runs on SaladCloud, not Clore; scale its container group instead`,
			400,
		);
	}
	const cfg = { ...parseFleetEnv(), workerAppBaseUrl: machineOrigin() };
	if (!cfg.cloreImage) throw new FleetOpError("CLORE_IMAGE is empty", 500);
	const clore = createCloreClient();
	if (!clore) throw new FleetOpError("no Clore client (CLORE_API_KEY)", 500);
	const serverId = (opts.serverId ?? "").trim() || null;
	if (serverId && cfg.serverDenylist.includes(serverId)) {
		throw new FleetOpError(`server ${serverId} denylisted`, 400);
	}
	const supabase = getServiceSupabase();
	const resolved = await resolveCloreCreateImage({ ...cfg, family: opts.family });
	const out = await rentSharedMachine({
		cfg,
		now: Date.now(),
		notes: opts.notes ?? `worker_rent ${opts.family}${serverId ? ` server ${serverId}` : ""}`,
		ignoreDryRun: true,
		spot: opts.spot === true,
		preferServerId: serverId,
		family: opts.family,
		clore,
		supabase,
	});
	if ("error" in out) throw new FleetOpError(out.error, 502);
	const { data: row } = await supabase
		.from("worker_instances")
		.select("ssh_host, ssh_port, ssh_password")
		.eq("instance_id", out.instanceId)
		.maybeSingle();
	const host = typeof row?.ssh_host === "string" ? row.ssh_host : null;
	const port = typeof row?.ssh_port === "number" ? row.ssh_port : null;
	return {
		instanceId: out.instanceId,
		family: opts.family,
		image: resolved.image,
		imageTag: resolved.imageTag,
		ssh: host && port ? `ssh -p ${port} root@${host}` : null,
		sshPassword: typeof row?.ssh_password === "string" ? row.ssh_password : null,
	};
}
