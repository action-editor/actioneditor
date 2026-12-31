import type { ImageFamily } from "./image-family";
/** Shared fleet types. Pure data — no I/O. */

/**
 * own_gpu: a user's own GPU machine (lib/fleet/own-gpu.ts).
 * runpod / hf_space / modal: a user's own cloud machine running the
 * browser-editor image for their own jobs (lib/fleet/own-cloud.ts).
 */
export type Provider = "clore" | "salad" | "manual" | "own_gpu" | "runpod" | "hf_space" | "modal";

export type MachineStatus =
	| "provisioning"
	| "warming"
	| "ready"
	| "degraded"
	| "draining"
	| "unhealthy"
	| "terminated";

export type GpuMode = "chrome" | "comfy" | "llm" | "idle";

export type FeatureStatus = "pass" | "fail" | "degraded" | "unknown";

export type JobClass =
	| "chrome_interactive"
	| "comfy_interactive"
	| "llm_interactive"
	| "chrome_background";

export const MACHINE_STATUSES: MachineStatus[] = [
	"provisioning",
	"warming",
	"ready",
	"degraded",
	"draining",
	"unhealthy",
	"terminated",
];

export const GPU_MODES: GpuMode[] = ["chrome", "comfy", "llm", "idle"];

export interface OccupancyRow {
	userId: string;
	instanceId: string;
	occupying: boolean;
	assignedAt: number;
	lastServedAt: number | null;
	jobsServedThisTurn: number;
	/** Missing on pre-migration rows / older tests → chrome_interactive. */
	jobClass?: JobClass;
}

/** Reported by the box each poll (workers/ai-image-video/src/drain-timing.mjs). */
export interface DrainTiming {
	tickMs: number;
	slowStep: string | null;
	slowMs: number;
}

export interface MachineView {
	instanceId: string;
	provider: Provider;
	status: MachineStatus;
	enabled: boolean;
	controlUrl: string | null;
	controlToken: string | null;
	maxContexts: number;
	gpuMode: GpuMode;
	contexts: number;
	/** When it was last heard of: its last report, or now while it is silent because it was told to be (lib/fleet/quiet.ts lastHeardAt). */
	lastSeenAt: number;
	/** Idle, and told to send nothing until then. Missing on a database without the column. */
	quietUntil?: number | null;
	/** When a call of the site last reached it. Missing on a database without the column. */
	reachedAt?: number | null;
	priceUsdPerHour: number | null;
	gpuModel: string | null;
	gpuArch: string | null;
	gpuCount: number | null;
	vramGb: number | null;
	/**
	 * System RAM the box reported for itself, in GB. Null until it heartbeats one.
	 * Bounds how many editor sessions may be held there — a Chrome profile and a
	 * hydrated timeline are memory, not VRAM.
	 */
	ramGb?: number | null;
	cpuCores: number | null;
	cpuModel: string | null;
	countryCode: string | null;
	features: Record<string, FeatureStatus>;
	expireAt: number | null;
	retireAt: number | null;
	commissionedAt: number | null;
	commissionSeconds: number | null;
	spot: boolean;
	imageTag: string | null;
	/** Which image the box runs (lib/fleet/image-family.ts). Null on own-machine and manual rows. */
	imageFamily?: ImageFamily | null;
	/** Clore SSH endpoint recorded at create_order. The password stays off this view. */
	sshHost?: string | null;
	sshPort?: number | null;
	/** In-Chrome model tier a browser-editor box picked at boot: qwen9b | qwen4b | gemma270m. */
	llmTier?: string | null;
	/** Host NVIDIA driver the box reported. */
	driverVersion?: string | null;
	appVersion: string | null;
	notes: string | null;
	/** False: Chrome, Comfy, and vision are allowed; language mode is not. */
	llmAllowed?: boolean;
	/**
	 * Rented as the language box: Qwen 3.8 holds the card and Chrome never
	 * opens there, whatever gpu_mode the heartbeat shows between questions.
	 * From the "llm-only" note the rerent wrote (registry.ts isLlmOnlyNotes).
	 */
	llmOnly?: boolean;
	/** Playlist copy ingest is CPU — box stays in the render pool. Live holds GPU. */
	livestreamMode?: "off" | "playlist" | "live";
	/** The box's last finished drain tick: wall time and its slowest step. */
	drainTiming?: DrainTiming | null;
	/** Internal users.id when this box is a Dedicated AI Machine. */
	dedicatedUserId?: string | null;
	/** A Hugging Face Space: the people its owner shares it with now (lib/fleet/shared-space.ts). */
	sharedWith?: readonly string[];
	dedicatedAt?: number | null;
	providerServerId?: string | null;
	providerOrderId?: string | null;
	/** Lanes this machine is not given until the owner clears them (lib/fleet/lane-holds.ts). */
	heldLanes?: string[];
}

export interface PendingJob {
	id?: string;
	userId: string;
	tool: string;
	args: Record<string, unknown>;
	createdAt: number;
	queuePosition?: number | null;
	status?: string;
	/**
	 * The job's own user's AI key answers it (the fleet gate's read,
	 * lib/llm/own-keys/job-gate.ts). Set by the pending route only, never from
	 * args: their own Space's light tier may then run clip ideas or social copy.
	 */
	ownKeyAnswers?: boolean;
}

export interface AssignedUser {
	userId: string;
	pendingCount: number;
	pipelineId: string | null;
	stalled?: boolean;
	jobClass: JobClass;
	yield: boolean;
}

export interface AssignedComfyJob {
	jobId: string;
	userId: string;
	tool: string;
	args: Record<string, unknown>;
	pipelineId: string | null;
}

export type OccupancyUpdate =
	| {
			op: "occupy";
			userId: string;
			instanceId: string;
			jobsServedThisTurn: number;
			jobClass: JobClass;
	  }
	| {
			op: "renew";
			userId: string;
			instanceId: string;
			jobsServedThisTurn: number;
			jobClass: JobClass;
	  }
	| {
			op: "yield";
			userId: string;
			instanceId: string;
			lastServedAt: number;
			jobClass: JobClass;
	  }
	/** The person's seat among this site's machines; a HighLevel workflow machine's runs out by itself. */
	| { op: "release"; userId: string; jobClass?: JobClass };

export interface AssignResult {
	users: AssignedUser[];
	comfyJobs: AssignedComfyJob[];
	transcribeJobs: AssignedComfyJob[];
	backgroundUsers: AssignedUser[];
	yield: boolean;
	occupancyUpdates: OccupancyUpdate[];
}

export const OCCUPANCY_LEASE_MS = 90_000;
export const PRESENCE_WINDOW_MS = 90_000;
export const SYNTHETIC_SALAD_INSTANCE_ID = "salad-env";
