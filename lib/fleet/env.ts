import { appOrigin } from "../site/app-origin";
import { isProjectHome } from "../site/project-home";
import type { ImageFamily } from "./image-family";
import { DEFAULT_COUNTRY_DENYLIST, DEFAULT_SERVER_DENYLIST, parseCudaVersion } from "./dedicated";

/**
 * Fleet env. Parsed at call time so tests can swap process.env.
 * Manual rent still reads CLORE_AUTOSCALE_DRY_RUN.
 */

function int(raw: string | undefined, dflt: number): number {
	const n = Number.parseInt(raw ?? "", 10);
	return Number.isFinite(n) ? n : dflt;
}

function num(raw: string | undefined, dflt: number): number {
	const n = Number.parseFloat(raw ?? "");
	return Number.isFinite(n) ? n : dflt;
}

function bool(raw: string | undefined, dflt: boolean): boolean {
	if (raw == null || raw === "") return dflt;
	return raw === "1" || raw.toLowerCase() === "true";
}

/** Mirrors `_WAN_ATTENTION_IMPORTS` plus sdpa in `openreel_locked/nodes.py`. */
export const WAN_ATTENTION_MODES = [
	"sdpa",
	"sageattn",
	"flash_attn_2",
	"flash_attn_3",
] as const;

/**
 * Drop an unrecognized mode here rather than passing it to the box. `nodes.py`
 * also falls back to sdpa, but a typo that survives create_order is baked into
 * the order env for the life of the rental and cannot be fixed without SSH.
 */
function wanAttention(raw: string | undefined): string {
	const mode = (raw ?? "").trim().toLowerCase();
	if (!mode) return "";
	return (WAN_ATTENTION_MODES as readonly string[]).includes(mode) ? mode : "";
}

function list(raw: string | undefined): string[] {
	return (raw ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

export interface FleetEnv {
	minReadyMachines: number;
	maxMachines: number;
	replacementLeadHours: number;
	maxDrainMin: number;
	quantumJobs: number;
	quantumSec: number;
	maxConcurrentCommissions: number;
	allowSpot: boolean;
	exploreEveryN: number;
	minVramGb: number;
	minComfyVramGb: number;
	minGpuArch: string;
	minMaxRentalHours: number;
	minDownMbps: number;
	minReliability: number;
	countryDenylist: string[];
	countryAllowlist: string[];
	serverDenylist: string[];
	maxUsdPerHour: number | null;
	maxOfferUsdPerHour: number;
	minDiskGb: number;
	minRamGb: number;
	minCuda: number;
	minUpMbps: number;
	dailySpendCap: number | null;
	maxLifetimeHours: number | null;
	contentionWaitSec: number;
	contentionUsers: number;
	idleGraceMultiplier: number;
	lostHeartbeatMin: number;
	minRunwayHours: number;
	probeTimeoutMin: number;
	preferredGpuCount: number;
	enableComfy: boolean;
	autoscaleEnabled: boolean;
	autoscaleDryRun: boolean;
	cloreImage: string;
	/** Latest bake pin (`clore-sha-<git>`). Overrides the mirror pin when set. */
	cloreImageSha: string;
	cloreImageDigest: string;
	hfMirrorBase: string;
	workerAppBaseUrl: string;
	livestreamEnabled: boolean;
	livestreamRtmpUrl: string;
	livestreamRtmpKey: string;
	livestreamPlaybackUrl: string;
	livestreamPlatform: string;
	/**
	 * Wan attention backend on the box (`nodes.py` `_wan_attention`). Empty means
	 * leave the worker default (sdpa). `sageattn` is the INT8 Ampere path and is
	 * opt-in per box so it can be A/B'd without an image rebuild.
	 */
	wanAttention: string;
	/** Clore create_order ssh_key (public). Private key stays off Vercel. */
	sshPublicKey: string;
}

/**
 * Offer filters for one family, over the Comfy defaults in `FleetEnv`. The
 * editor image runs Chrome and a 9B LLM on a 12 GB card and installs no
 * ComfyUI, so it needs a fraction of the disk and RAM a 3090 Comfy box does.
 */
export function familyRentProfile(family: ImageFamily, cfg: FleetEnv): FleetEnv {
	if (family === "browser-editor") {
		return {
			...cfg,
			minVramGb: Math.min(cfg.minVramGb, 10),
			// Never Comfy on the editor: no VRAM floor can pass.
			minComfyVramGb: Number.POSITIVE_INFINITY,
			minDiskGb: Math.min(cfg.minDiskGb, 60),
			minRamGb: Math.min(cfg.minRamGb, 16),
		};
	}
	return cfg;
}

export function buildCreateOrderEnv(opts: {
	instanceId: string;
	controlToken: string;
	vramGb: number;
	cfg: FleetEnv;
	/** Which image the order runs. The box reads it when its marker file is missing. */
	family?: ImageFamily;
	/**
	 * Ignored. The tag used to be sent as WORKER_IMAGE_TAG, which overrode the
	 * image's own tag and made an editor box classify itself as the Comfy image.
	 * The image bakes its tag; the order env names only the family.
	 */
	imageTag?: string | null;
}): Record<string, string> {
	const family = opts.family ?? "ai-image-video";
	const env: Record<string, string> = {
		WORKER_IMAGE_FAMILY: family,
		WORKER_INSTANCE_ID: opts.instanceId,
		SALAD_CONTROL_TOKEN: opts.controlToken,
		WORKER_APP_BASE_URL: opts.cfg.workerAppBaseUrl,
		WORKER_GPU: "1",
		REQUIRE_GPU_HARDWARE: "1",
		WORKER_GLOBAL_DRAIN: "1",
		WORKER_BACKGROUND_DRAIN: "1",
		// Leave WORKER_MAX_CONTEXTS unset. The process sizes the pool from the
		// container's RAM on whatever image the hardware can run, and stays at
		// one user only when Comfy is on (workers/ai-image-video/src/config.mjs). An order
		// that sets the env pins the box for the life of the rental.
		PORT: "3000",
	};
	// The published images name the project's own copy of the model files, which only its own site's
	// machines use: those of another site that keeps no copy download from Hugging Face itself.
	const app = opts.cfg.workerAppBaseUrl;
	const models = opts.cfg.hfMirrorBase || (app && !isProjectHome(app) ? "https://huggingface.co" : "");
	if (models) env.HF_MIRROR_BASE = models;
	if (opts.cfg.wanAttention) env.WORKER_WAN_ATTENTION = opts.cfg.wanAttention;
	const comfyFamily = family === "ai-image-video";
	if (comfyFamily && opts.vramGb >= opts.cfg.minComfyVramGb) {
		env.FLEET_ENABLE_COMFY = "1";
		env.INSTALL_COMFY_ON_BOOT = "1";
		env.INSTALL_COMFY_RIG = "1";
	}
	if (!comfyFamily) {
		// The editor never installs Comfy.
		env.FLEET_ENABLE_COMFY = "0";
		env.INSTALL_COMFY_ON_BOOT = "0";
	}
	if (opts.cfg.livestreamEnabled) {
		env.LIVESTREAM_ENABLED = "1";
		if (opts.cfg.livestreamRtmpUrl) env.LIVESTREAM_RTMP_URL = opts.cfg.livestreamRtmpUrl;
		if (opts.cfg.livestreamRtmpKey) env.LIVESTREAM_RTMP_KEY = opts.cfg.livestreamRtmpKey;
		if (opts.cfg.livestreamPlaybackUrl) {
			env.LIVESTREAM_PLAYBACK_URL = opts.cfg.livestreamPlaybackUrl;
		}
		if (opts.cfg.livestreamPlatform) env.LIVESTREAM_PLATFORM = opts.cfg.livestreamPlatform;
	} else {
		env.LIVESTREAM_ENABLED = "0";
	}
	return env;
}

export function parseFleetEnv(
	env: Record<string, string | undefined> = process.env,
): FleetEnv {
	const minReadyMachines = Math.max(0, int(env.FLEET_MIN_READY_MACHINES, 2));
	const requestedMax = int(env.FLEET_MAX_MACHINES, 4);
	const maxMachines = Math.max(requestedMax, minReadyMachines + 1);
	const extraDeny = list(env.FLEET_COUNTRY_DENYLIST).map((s) => s.toUpperCase());
	const extraServerDeny = list(env.FLEET_SERVER_DENYLIST);
	return {
		minReadyMachines,
		maxMachines,
		replacementLeadHours: num(env.FLEET_REPLACEMENT_LEAD_HOURS, 2),
		maxDrainMin: num(env.FLEET_MAX_DRAIN_MIN, 30),
		quantumJobs: Math.max(1, int(env.FLEET_QUANTUM_JOBS, 1)),
		quantumSec: Math.max(0, int(env.FLEET_QUANTUM_SEC, 0)),
		maxConcurrentCommissions: Math.max(1, int(env.FLEET_MAX_CONCURRENT_COMMISSIONS, 2)),
		allowSpot: bool(env.FLEET_ALLOW_SPOT, false),
		exploreEveryN: Math.max(0, int(env.FLEET_EXPLORE_EVERY_N, 10)),
		minVramGb: num(env.FLEET_MIN_VRAM_GB, 23),
		minComfyVramGb: num(env.FLEET_MIN_COMFY_VRAM_GB, 23),
		minGpuArch: (env.FLEET_MIN_GPU_ARCH || "turing").toLowerCase(),
		minMaxRentalHours: num(env.FLEET_MIN_MAX_RENTAL_HOURS, 72),
		minDownMbps: num(env.FLEET_MIN_DOWN_MBPS, 50),
		minReliability: num(env.FLEET_MIN_RELIABILITY, 0.7),
		countryDenylist: [
			...new Set([...DEFAULT_COUNTRY_DENYLIST, ...extraDeny]),
		],
		countryAllowlist: list(env.FLEET_COUNTRY_ALLOWLIST).map((s) => s.toUpperCase()),
		serverDenylist: [
			...new Set([...DEFAULT_SERVER_DENYLIST, ...extraServerDeny].map(String)),
		],
		maxUsdPerHour: env.FLEET_MAX_USD_PER_HOUR
			? num(env.FLEET_MAX_USD_PER_HOUR, 0)
			: null,
		maxOfferUsdPerHour: num(env.FLEET_MAX_OFFER_USD_PER_HOUR, 0.1),
		minDiskGb: num(env.FLEET_MIN_DISK_GB, 200),
		minRamGb: num(env.FLEET_MIN_RAM_GB, 31),
		// Same major + minor/100 scale as an offer's cuda_version ("12.4" -> 12.04).
		minCuda: parseCudaVersion(env.FLEET_MIN_CUDA) ?? 12,
		minUpMbps: num(env.FLEET_MIN_UP_MBPS, 20),
		dailySpendCap: env.FLEET_DAILY_SPEND_CAP
			? num(env.FLEET_DAILY_SPEND_CAP, 0)
			: env.FLEET_MAX_DAILY_SPEND_USD
				? num(env.FLEET_MAX_DAILY_SPEND_USD, 0)
				: null,
		maxLifetimeHours: env.FLEET_MAX_LIFETIME_HOURS
			? num(env.FLEET_MAX_LIFETIME_HOURS, 0)
			: null,
		contentionWaitSec: num(env.FLEET_CONTENTION_WAIT_SEC, 60),
		contentionUsers: Math.max(1, int(env.FLEET_CONTENTION_USERS, 2)),
		idleGraceMultiplier: num(env.FLEET_IDLE_GRACE_MULTIPLIER, 1),
		lostHeartbeatMin: num(env.FLEET_LOST_HEARTBEAT_MIN, 5),
		minRunwayHours: num(env.FLEET_MIN_RUNWAY_HOURS, 24),
		probeTimeoutMin: num(env.FLEET_PROBE_TIMEOUT_MIN, 40),
		preferredGpuCount: Math.max(1, int(env.FLEET_PREFERRED_GPU_COUNT, 1)),
		enableComfy: bool(env.FLEET_ENABLE_COMFY, true),
		autoscaleEnabled: bool(env.CLORE_AUTOSCALE_ENABLED, false),
		autoscaleDryRun: bool(env.CLORE_AUTOSCALE_DRY_RUN, true),
		cloreImage: env.CLORE_IMAGE || "",
		cloreImageSha: (env.CLORE_IMAGE_SHA || "").trim(),
		cloreImageDigest: (env.CLORE_IMAGE_DIGEST || "").trim(),
		hfMirrorBase: env.HF_MIRROR_BASE || "",
		livestreamEnabled: bool(env.LIVESTREAM_ENABLED, true),
		livestreamRtmpUrl: env.LIVESTREAM_RTMP_URL || "",
		livestreamRtmpKey: env.LIVESTREAM_RTMP_KEY || "",
		livestreamPlaybackUrl: env.LIVESTREAM_PLAYBACK_URL || "",
		livestreamPlatform: env.LIVESTREAM_PLATFORM || "",
		wanAttention: wanAttention(env.WORKER_WAN_ATTENTION),
		sshPublicKey: env.CLORE_SSH_PUBLIC_KEY || "",
		workerAppBaseUrl: appOrigin({ env, worker: true, forOthers: true }) ?? "",
	};
}

/** Make-before-break needs room for the successor. */
export function fleetCapacityValid(cfg: FleetEnv): string | null {
	if (cfg.maxMachines < cfg.minReadyMachines + 1) {
		return `FLEET_MAX_MACHINES (${cfg.maxMachines}) must be >= FLEET_MIN_READY_MACHINES (${cfg.minReadyMachines}) + 1`;
	}
	return null;
}

export function isAutoscaleOn(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return parseFleetEnv(env).autoscaleEnabled;
}
