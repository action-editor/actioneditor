/**
 * config.mjs — Environment-driven configuration for the headless worker.
 *
 * All tunables come from env so the same image works across Salad container
 * groups. See ../.env.example and ../README.md for the full list.
 */

import { randomUUID } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { hostname, totalmem } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { detectImageFamily, detectImageTag } from "./image-family.mjs";
import { parseLlmTier, readStoredLlmTier } from "./llm-tier.mjs";
import { warnIfMirrorBaseUnusable } from "./model-mirror.mjs";
import { cpuEditorEnabled } from "./own-cloud.mjs";

function bool(v, dflt = false) {
	if (v == null) return dflt;
	return v === "1" || v.toLowerCase() === "true";
}

function int(v, dflt) {
	const n = Number.parseInt(v ?? "", 10);
	return Number.isFinite(n) ? n : dflt;
}

function list(v) {
	return (v ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

function clamp(value, min, max) {
	return Math.max(min, Math.min(max, value));
}

/**
 * RAM this container may actually use, in GB.
 *
 * `totalmem()` reports the *host's* memory, which on Salad is a multiple of what
 * the container group was allocated — sizing the pool from it is how you get a
 * container OOM-killed with three Chrome profiles open on a 16GB allocation. The
 * cgroup limit is the real number; `max` (v2) or a sentinel near 2^63 (v1) means
 * unlimited, and then the host figure is the truth.
 */
export function hostRamGb() {
	const hostGb = totalmem() / 1024 ** 3;
	const limitGb = cgroupMemoryLimitGb();
	const gb = limitGb && limitGb < hostGb ? limitGb : hostGb;
	return Math.round(gb * 10) / 10;
}

function cgroupMemoryLimitGb() {
	for (const path of [
		"/sys/fs/cgroup/memory.max",
		"/sys/fs/cgroup/memory/memory.limit_in_bytes",
	]) {
		try {
			const raw = readFileSync(path, "utf8").trim();
			if (!raw || raw === "max") continue;
			const bytes = Number(raw);
			// v1 writes a sentinel instead of a word when there is no limit.
			if (!Number.isFinite(bytes) || bytes <= 0 || bytes > 2 ** 62) continue;
			return bytes / 1024 ** 3;
		} catch {
			// No cgroup file (bare metal, macOS dev): fall through to host memory.
		}
	}
	return 0;
}

/**
 * How many users and how many held templates this box can carry.
 *
 * Mirrors `maxWorkerContexts` / `maxSessionPagesPerUser` in
 * lib/mcp/editor-session-lifecycle.ts — the app needs the same numbers to decide
 * admission, and test/editor-session-routing.test.ts pins the two together. Kept
 * as a copy rather than an import because this file runs on the box, where the
 * app's TypeScript does not exist.
 *
 * A context is a whole Chrome profile (~3GB); a session page is one tab inside an
 * existing profile (~1.5GB), which is why one user can hold more templates than
 * the box can hold users.
 */
export function ramDerivedCaps(ramGb, comfyEnabled) {
	if (comfyEnabled || !(ramGb > 0)) return { maxContexts: 1, maxSessionPages: 1 };
	return {
		maxContexts: clamp(Math.floor((ramGb - 6) / 3), 1, 8),
		maxSessionPages: clamp(Math.floor((ramGb - 6) / 1.5), 1, 12),
	};
}

const COMFY_ENABLED = bool(
	process.env.FLEET_ENABLE_COMFY,
	existsSync(
		import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..", "comfy", "ComfyUI", "main.py") : "",
	),
);

const HOST_RAM_GB = hostRamGb();

const IMAGE_TAG = detectImageTag();
const IMAGE_FAMILY = detectImageFamily();

/**
 * Pool defaults. The image is chosen from what the GPU can run — a 12 GB card
 * gets the browser-editor image because it cannot run Comfy — but the user
 * cap is not an image setting. Any box sizes its pool from RAM. Comfy is the
 * exception: Chromium has to quit to hand the GPU back, so that box stays at
 * one user and one page however much RAM it has.
 */
const POOL_DEFAULTS = ramDerivedCaps(HOST_RAM_GB, COMFY_ENABLED);

export const config = {
	// ── Networking ──────────────────────────────────────────────────────────
	port: int(process.env.PORT, 3000),

	/** Reported in the heartbeat so the app can size work for this box. */
	ramGb: HOST_RAM_GB,

	// ── App the headless browser loads ───────────────────────────────────────
	appBaseUrl: (
		process.env.WORKER_APP_BASE_URL ||
		process.env.PUBLIC_APP_URL ||
		""
	).replace(/\/$/, ""),

	// ── Secrets ──────────────────────────────────────────────────────────────
	// Per-machine control token only. WORKER_TOKEN_SECRET / GHL_SHARED_SECRET
	// must NEVER be set on a rented host — the app mints authorizeUrl.
	// Optional here solely so trusted local scripts (prewarm/spike) can mint.
	workerTokenSecret: process.env.WORKER_TOKEN_SECRET || "",
	// Guards /control/* (used by the app backend's fallback trigger).
	controlToken: process.env.SALAD_CONTROL_TOKEN || "",
	// Guards /v1/* (direct REST invocation). Comma-separated list.
	restApiKeys: list(process.env.WORKER_REST_API_KEYS),

	// REST identity — do not set WORKER_DEFAULT_USER_ID on rented P2P hosts.
	defaultUserId: process.env.WORKER_DEFAULT_USER_ID || "",

	/** Immutable tag the image was built as (`/opt/ec/image-tag`), else the order env. A label. */
	imageTag: IMAGE_TAG,
	/**
	 * Which image this is: the marker file the Dockerfile wrote, then the order
	 * env, then the tag mapping for older images (image-family.mjs). Null on a
	 * box that is none of the four (local dev).
	 */
	family: IMAGE_FAMILY,
	/** Chrome video editor. One image; the language model tier is probed at boot (llm-tier.mjs). */
	browserEditor: IMAGE_FAMILY === "browser-editor",
	/**
	 * An image built before the tiers merged (`browser-editor-light*`): its
	 * payload script keys off the tag and never fetches a Qwen, so the probe
	 * is skipped and the tier stays gemma270m (Qwen 3 0.6B) until the box is re-rented.
	 */
	legacyLightImage: IMAGE_FAMILY === "browser-editor" && IMAGE_TAG.startsWith("browser-editor-light"),
	/** Qwen3-VL box (the Salad vision image, or the Clore one built before it). No Qwen 9B. */
	browserEditorVision: IMAGE_FAMILY === "vision",
	/**
	 * The in-Chrome language model tier of an editor box: qwen9b | qwen4b |
	 * gemma270m. WORKER_LLM_TIER pins it; otherwise the tier the last probe
	 * stored (llm-tier.mjs) until this boot's probe replaces it, and the 9B
	 * before any probe has run. The controller assigns the probed value.
	 * Null off the editor.
	 */
	llmTier:
		IMAGE_FAMILY === "browser-editor"
			? IMAGE_TAG.startsWith("browser-editor-light")
				? "gemma270m"
				: (parseLlmTier(process.env.WORKER_LLM_TIER) ?? readStoredLlmTier() ?? "qwen9b")
			: null,
	appVersion: process.env.WORKER_APP_VERSION || "",
	comfyEnabled: COMFY_ENABLED,
	llmModelId: process.env.LLM_MODEL_ID || "qwen38-27b",
	angleBackend: (process.env.WORKER_ANGLE || "vulkan").toLowerCase(),
	hwDecode: bool(process.env.WORKER_HW_DECODE, false),
	diskCache: bool(process.env.WORKER_DISK_CACHE, false),

	// ── Browser / GPU ────────────────────────────────────────────────────────
	// A prewarmed Chrome profile (models cached) copied per-user on first use.
	templateProfileDir:
		process.env.CHROME_TEMPLATE_PROFILE || "/data/chrome-template",
	profilesRoot: process.env.CHROME_PROFILES_ROOT || "/data/chrome-profiles",
	// Turn GPU flags off to force software (for CPU-only debugging / spikes).
	// Default OFF: Vulkan ANGLE has been painting silent-black OpenReel exports
	// on Salad even with --disable-accelerated-video-decode. Set WORKER_GPU=1
	// only when WebGPU LLMs are needed and video paint is verified healthy.
	gpuEnabled: bool(process.env.WORKER_GPU, false),
	headless: bool(process.env.WORKER_HEADLESS, true),

	// ── Platform-wide drain loop ─────────────────────────────────────────────
	// When on, the controller polls the app for users with pending jobs and no
	// live browser/worker session, and drains them (up to maxContexts). This is
	// the platform fallback for disconnected tabs / underpowered devices.
	globalDrain: bool(process.env.WORKER_GLOBAL_DRAIN, false),
	globalDrainIntervalMs: int(
		process.env.WORKER_GLOBAL_DRAIN_INTERVAL_MS,
		15_000,
	),
	// A box with every slot running (or Comfy on the card) polls this often
	// instead; drain-policy nextPollMs.
	busyDrainIntervalMs: int(process.env.WORKER_BUSY_DRAIN_INTERVAL_MS, 60_000),
	// Heartbeat is a separate GET /pending so a long drain (llama wait /
	// Playwright ensure) cannot freeze last_seen_at and mark the box unhealthy.
	heartbeatMs: int(process.env.WORKER_HEARTBEAT_MS, 15_000),
	pendingTimeoutMs: int(process.env.WORKER_PENDING_TIMEOUT_MS, 8_000),

	// ── Background work (spare-capacity campaign transcription) ───────────────
	// A stable per-container id so the app can coordinate the reserve across
	// instances. Prefer Salad's machine id; else hostname + a random suffix.
	instanceId:
		process.env.SALAD_MACHINE_ID ||
		process.env.WORKER_INSTANCE_ID ||
		`${hostname()}-${randomUUID().slice(0, 8)}`,
	// When on (and globalDrain is on), the controller also drains reserve-gated
	// background jobs (campaign transcription) the app hands to the elected
	// leader. The app keeps WORKER_RESERVE_FOR_USERS instance(s) free for users.
	backgroundDrain: bool(process.env.WORKER_BACKGROUND_DRAIN, true),

	// ── Context pool ─────────────────────────────────────────────────────────
	// Concurrent users. Leave WORKER_MAX_CONTEXTS unset: every image sizes this
	// from RAM (see POOL_DEFAULTS) and a Comfy box stays at 1 because Chromium
	// has to quit to release VRAM. An explicit env value pins the box.
	maxContexts: int(process.env.WORKER_MAX_CONTEXTS, POOL_DEFAULTS.maxContexts),
	// Editor-session pages one user may hold inside their own context. A page is
	// much cheaper than a context (same Chrome profile, same warm model cache), but
	// each holds a hydrated timeline in memory, so it is still bounded.
	maxSessionPages: int(
		process.env.WORKER_MAX_SESSION_PAGES,
		POOL_DEFAULTS.maxSessionPages,
	),
	// When the pool is full and every context is mid-render, a new user waits
	// this long for a slot to free (queue behaviour) before we give up with 503.
	// A Comfy box is already one user, so this queues the next render behind
	// the current one instead of failing it outright.
	admissionWaitMs: int(process.env.WORKER_ADMISSION_WAIT_MS, 180 * 1000),
	admissionPollMs: int(process.env.WORKER_ADMISSION_POLL_MS, 2 * 1000),
	// Close a user's context after this much idle time.
	idleMs: int(process.env.WORKER_IDLE_MS, 10 * 60 * 1000),
	idleSweepMs: int(process.env.WORKER_IDLE_SWEEP_MS, 60 * 1000),
	// How long to wait for /worker to report window.__workerReady.
	readyTimeoutMs: int(process.env.WORKER_READY_TIMEOUT_MS, 90 * 1000),
	// How long to wait for window.__workerBridgeReady before REST calls.
	bridgeTimeoutMs: int(process.env.WORKER_BRIDGE_TIMEOUT_MS, 90 * 1000),

	// ── Watchdog / self-healing ──────────────────────────────────────────────
	// Periodically ping each Chrome page; recycle contexts whose renderer has
	// crashed or gone unresponsive, and restart the whole container if the
	// browser subsystem is wedged (so Salad brings up a fresh instance).
	healthCheckMs: int(process.env.WORKER_HEALTHCHECK_MS, 30 * 1000),
	// Per-page ping timeout. Generous so a briefly-busy render isn't misjudged.
	healthPingTimeoutMs: int(
		process.env.WORKER_HEALTH_PING_TIMEOUT_MS,
		10 * 1000,
	),
	// Consecutive missed pings before a single context is recycled (avoids
	// killing a context that's momentarily busy on the main thread).
	maxMissedPings: int(process.env.WORKER_MAX_MISSED_PINGS, 2),
	// The same for a page whose last answer showed a running job: Whisper on a
	// CPU holds the main thread for minutes while the job's Web Worker keeps
	// beating (missedPingLimit). 24 checks at 30 s is about a quarter of an hour.
	maxMissedPingsBusy: int(process.env.WORKER_MAX_MISSED_PINGS_BUSY, 24),
	// Consecutive watchdog ticks with a wedged browser (or launch failures)
	// before we exit(1) for a full container restart.
	maxBrowserFailures: int(process.env.WORKER_MAX_BROWSER_FAILURES, 3),

	// ── GPU gate degradation ─────────────────────────────────────────────────
	// How long a GPU instance that failed its self-test stays unready before it
	// starts serving anyway, flagged as degraded.
	//
	// Unready is how an instance asks SaladCloud to replace it, which is the right
	// answer when *this* node's GPU is broken and the next one's is fine. It is the
	// wrong answer when every node fails the test, because "replace me" then loops
	// forever: each cycle re-downloads a multi-GB image and completes no work, and
	// nothing in the group ever becomes routable. A bounded window keeps the useful
	// case and puts a floor under the pathological one — after it, degraded output
	// beats no output, and /readyz reports why.
	//
	// Measured from process start, not from the moment the self-test gives up — the
	// probe burns three attempts and two 15s retry delays first, so a failure-relative
	// window lands past the ~180s at which SaladCloud was observed to recycle an unready
	// instance, and would never be reached. 120s leaves margin under that 180s while
	// still outlasting the probe, so the verdict is always in before the window closes.
	//
	// Set to 0 to stay unready until the GPU probe passes. The browser-editor
	// image does not set that: its /readyz already requires a passing probe, and
	// a failed probe is retried (gpuGateHealIntervalMs) so Clore can recover.
	gpuGateDegradeAfterMs: int(process.env.GPU_GATE_DEGRADE_AFTER_MS, 120_000),

	// After the boot probe fails, try again this often until it passes.
	// A Clore rental is not replaced when /readyz stays 503.
	gpuGateHealIntervalMs: int(process.env.GPU_GATE_HEAL_INTERVAL_MS, 60_000),

	// Per-attempt bound on the self-test, so the gate always reaches a verdict.
	//
	// A broken GPU stack does not fail, it stops answering: requestDevice() and
	// mapAsync() were both observed never settling, and they run inside
	// page.evaluate, which has no default timeout. Without a bound the gate stays
	// at "pending" — neither pass nor fail — and the window above never applies,
	// because a window measured against a verdict needs a verdict to exist.
	//
	// Sized so the worst case (every attempt hanging) still concludes inside the
	// degrade window; test/gpu-gate-degradation.test.ts pins that relationship.
	gpuGateAttemptTimeoutMs: int(process.env.GPU_GATE_ATTEMPT_TIMEOUT_MS, 45_000),

	// Pause between self-test attempts. requestAdapter() races Chrome's GPU process
	// on a cold node and returns null perfectly often, so a retry is worth the wait.
	gpuGateRetryDelayMs: int(process.env.GPU_GATE_RETRY_DELAY_MS, 15_000),

	// ── Livestream sidecar (mediaMTX + playlist/live RTMP) ───────────────────
	livestreamEnabled: bool(process.env.LIVESTREAM_ENABLED, true),
	livestreamRtmpUrl: process.env.LIVESTREAM_RTMP_URL || "",
	livestreamRtmpKey: process.env.LIVESTREAM_RTMP_KEY || "",
	livestreamPlaybackUrl: process.env.LIVESTREAM_PLAYBACK_URL || "",
	livestreamPlatform: process.env.LIVESTREAM_PLATFORM || "",
	livestreamWidth: int(process.env.LIVESTREAM_WIDTH, 1920),
	livestreamHeight: int(process.env.LIVESTREAM_HEIGHT, 1080),
	livestreamFps: int(process.env.LIVESTREAM_FPS, 30),
	livestreamLoopDefault: bool(process.env.LIVESTREAM_LOOP, true),
	livestreamDataDir: process.env.LIVESTREAM_DATA_DIR || "/data/stream",
	mediamtxBin: process.env.MEDIAMTX_BIN || "/opt/mediamtx/mediamtx",
	mediamtxConfig: process.env.MEDIAMTX_CONFIG || "/opt/mediamtx/mediamtx.yml",

};

/**
 * The editor and vision images share three user slots. A fourth user pauses
 * whoever has already had a turn, and that user can be picked up again.
 * The editor keeps Chrome so its Qwen stays loaded.
 */
export const EDITOR_IMAGE_USER_SLOTS = 3;

/**
 * @param {{
 *   family?: string | null,
 *   browserEditor?: boolean,
 *   browserEditorVision?: boolean,
 *   maxContexts?: number,
 *   maxContextsPinned?: boolean,
 * }} input
 */
export function editorPoolPolicy(input) {
	const family =
		input.family !== undefined
			? input.family
			: input.browserEditor
				? "browser-editor"
				: input.browserEditorVision
					? "vision"
					: null;
	const editorImage = family === "browser-editor" || family === "vision";
	const pinned = Boolean(input.maxContextsPinned);
	return {
		maxContexts:
			editorImage && !pinned ? EDITOR_IMAGE_USER_SLOTS : input.maxContexts,
		keepChrome: family === "browser-editor",
	};
}

const editorPolicy = editorPoolPolicy({
	family: config.family,
	maxContexts: config.maxContexts,
	maxContextsPinned: Boolean(process.env.WORKER_MAX_CONTEXTS),
});
config.maxContexts = editorPolicy.maxContexts;
config.keepChrome = editorPolicy.keepChrome;

/**
 * Whether a page nobody uses stays open. The models of an editor machine live in its pages: a person's next job, and
 * the site's direct questions to the Qwen 9B (lib/fleet/qwen9-chat-run.ts; it loads for 38 s on a T4, and Clore's
 * gateway ends a request after about 50), are to find them loaded. A HighLevel workflow's machine is rented for steps
 * that come now and then, and no such question goes there: its idle page is closed, and the sign-in in it goes with it.
 * @param {{ keepChrome?: boolean, instanceId?: string | null }} [machine] This one, when left out.
 */
export function keepsIdlePages({ keepChrome, instanceId } = config) {
	return Boolean(keepChrome) && !String(instanceId ?? "").startsWith("wf-");
}

/**
 * Chromium launch args. WebGPU on Linux with an NVIDIA GPU needs
 * ANGLE-over-Vulkan and the unsafe-webgpu flag. `--no-sandbox` is required in
 * most container runtimes; `--disable-dev-shm-usage` avoids /dev/shm exhaustion
 * during heavy renders.
 *
 * Hardware video decode under ANGLE/Vulkan has painted silent black frames
 * during OpenReel export (even on the HTMLVideoElement/CPU path). Keep WebGPU
 * for LLMs, but force software video decode/encode so reframe/composite paint
 * real footage. `--disk-cache-size=1` avoids stale app chunks after deploys
 * (persistent Chrome profiles otherwise reuse old JS).
 */
export function chromeArgs(opts = {}) {
	const gpuOn = opts.gpuEnabled ?? config.gpuEnabled;
	const base = [
		"--no-sandbox",
		"--disable-dev-shm-usage",
		"--disable-gpu-sandbox",
		"--autoplay-policy=no-user-gesture-required",
		"--disable-background-timer-throttling",
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-accelerated-video-encode",
	];
	if (!config.hwDecode) {
		base.push("--disable-accelerated-video-decode");
	} else {
		base.push(
			"--enable-features=AcceleratedVideoDecodeLinuxZeroCopyGL,AcceleratedVideoDecodeLinuxGL,VaapiIgnoreDriverChecks,VaapiOnNvidiaGPUs",
		);
	}
	if (!config.diskCache) base.push("--disk-cache-size=1");
	if (!gpuOn) {
		// A user's own CPU machine (WORKER_CPU_EDITOR=1, HF Space or Modal CPU)
		// gets Kokoro's 92 MB model through the same 127.0.0.1 redirect as the
		// GPU boxes' big shards (hf-cache.mjs), so it needs the same check off.
		// Every other CPU launch keeps today's arguments.
		const own = cpuEditorEnabled() ? ["--disable-features=LocalNetworkAccessChecks"] : [];
		return [...base, "--disable-gpu", ...own];
	}
	if (config.angleBackend === "gl") {
		return [
			...base,
			"--use-angle=gl",
			"--enable-unsafe-webgpu",
			"--ignore-gpu-blocklist",
			"--enable-gpu-rasterization",
			"--disable-software-rasterizer",
		];
	}
	return [
		...base,
		"--use-angle=vulkan",
		"--use-gl=angle",
		"--enable-unsafe-webgpu",
		"--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan",
		// Big Qwen shards 307 to 127.0.0.1 on this container. Chrome blocks a
		// public page from fetching loopback unless this check is off. The
		// container only opens our own worker page.
		"--disable-features=LocalNetworkAccessChecks",
		"--ignore-gpu-blocklist",
		"--enable-gpu-rasterization",
		// If NVIDIA/Vulkan fails to init, ANGLE otherwise silently serves
		// SwiftShader and every WebGPU workload (Whisper fp32 encoder included)
		// runs on CPU at ~15–20× realtime. Better no adapter than a fake one.
		"--disable-software-rasterizer",
		// Dawn blocklists the WebGPU `shader-f16` feature on every NVIDIA GPU
		// under Vulkan, whatever the driver reports (crbug.com/42251215: f16 CTS
		// failures on older drivers). Chatterbox's q4f16 language model then
		// loads fine and dies mid-generate — "Program Cast requires f16 but the
		// device does not support it" — because the shader is only compiled on
		// the first run. Google calls the toggle unsafe for general browsing;
		// this container browses nothing but our own pages. Dawn ignores toggles
		// it doesn't know, so an older Chromium just keeps the blocklist, and
		// chatterbox-tts.worker.js drops to a non-f16 dtype when the adapter
		// really lacks the feature.
		"--enable-dawn-features=vulkan_enable_f16_on_nvidia",
	];
}

const NVIDIA_ICD_CANDIDATES = [
	"/etc/vulkan/icd.d/nvidia_icd.json",
	"/usr/share/vulkan/icd.d/nvidia_icd.json",
	"/usr/share/vulkan/icd.d/nvidia_icd.x86_64.json",
];

const NVIDIA_GL_ROOT = "/opt/nvidia-gl";

const MESA_DEVICE_SELECT_LAYER = "VK_LAYER_MESA_device_select";

/**
 * Matching host-driver GL/Vulkan libs extracted beside the image's newer
 * userspace (NVML version-mismatch). Chrome must see these via LD_LIBRARY_PATH
 * or it binds Mesa llvmpipe / SwiftShader instead of the card vulkaninfo sees.
 */
export function nvidiaGlLibDir(root = NVIDIA_GL_ROOT) {
	if (!existsSync(root)) return null;
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const ent of entries) {
		if (!ent.isDirectory()) continue;
		const dir = join(root, ent.name);
		if (existsSync(join(dir, "libGLX_nvidia.so.0"))) return dir;
	}
	return null;
}

const NVIDIA_LIB_SEARCH = [
	"/usr/lib/x86_64-linux-gnu",
	"/usr/lib64",
	"/lib/x86_64-linux-gnu",
	"/usr/lib/nvidia",
	"/usr/local/nvidia/lib64",
	"/usr/local/nvidia/lib",
	"/opt/nvidia/lib64",
	"/usr/lib/x86_64-linux-gnu/nvidia/current",
];

function findVersionedNvidiaGlx(dir) {
	if (!dir || !existsSync(dir)) return null;
	let names = [];
	try {
		names = readdirSync(dir);
	} catch {
		return null;
	}
	const hits = names.filter((name) => /^libGLX_nvidia\.so/.test(name));
	hits.sort((a, b) => {
		if (a === "libGLX_nvidia.so.0") return -1;
		if (b === "libGLX_nvidia.so.0") return 1;
		return a.localeCompare(b);
	});
	for (const name of hits) {
		const path = join(dir, name);
		if (existsSync(path)) return path;
	}
	return null;
}

export function findLibGlxNvidia() {
	const glDir = nvidiaGlLibDir();
	if (glDir) {
		const staged = findVersionedNvidiaGlx(glDir);
		if (staged) return staged;
	}
	for (const dir of NVIDIA_LIB_SEARCH) {
		const found = findVersionedNvidiaGlx(dir);
		if (found) return found;
	}
	return null;
}

/**
 * Copy a loadable libGLX_nvidia into /opt/nvidia-gl/host and write an ICD
 * with an absolute library_path. No-op when the staged dir already exists.
 * Returns the staged directory or null if the host never injected graphics.
 */
export function stageNvidiaGlFromDisk() {
	const existing = nvidiaGlLibDir();
	if (existing) return existing;
	const glx = findLibGlxNvidia();
	if (!glx) return null;
	const srcDir = dirname(glx);
	const dest = join(NVIDIA_GL_ROOT, "host");
	mkdirSync(dest, { recursive: true });
	let names = [];
	try {
		names = readdirSync(srcDir);
	} catch {
		names = [];
	}
	for (const name of names) {
		if (!/nvidia|GLX_nvidia|GLdispatch/i.test(name)) continue;
		try {
			copyFileSync(join(srcDir, name), join(dest, name));
		} catch {
			// unreadable host file
		}
	}
	const stagedGlx = join(dest, "libGLX_nvidia.so.0");
	if (!existsSync(stagedGlx)) {
		try {
			copyFileSync(glx, stagedGlx);
		} catch {
			return null;
		}
	}
	writeFileSync(
		join(dest, "nvidia_icd.json"),
		`${JSON.stringify({
			file_format_version: "1.0.1",
			ICD: { library_path: stagedGlx, api_version: "1.3" },
		})}\n`,
	);
	return dest;
}

function icdLibraryResolves(icdPath, libraryPath) {
	if (!libraryPath) return false;
	if (isAbsolute(libraryPath)) return existsSync(libraryPath);
	if (existsSync(join(dirname(icdPath), libraryPath))) return true;
	const glDir = nvidiaGlLibDir();
	if (glDir && existsSync(join(glDir, libraryPath))) return true;
	return NVIDIA_LIB_SEARCH.some((dir) => existsSync(join(dir, libraryPath)));
}

/** First NVIDIA Vulkan ICD whose library looks loadable. */
export function pickNvidiaIcd(candidates) {
	const extra = [];
	const glDir = nvidiaGlLibDir();
	if (glDir) extra.push(join(glDir, "nvidia_icd.json"));
	const list = candidates ?? [...extra, ...NVIDIA_ICD_CANDIDATES];
	for (const path of list) {
		if (!path || !existsSync(path)) continue;
		try {
			const json = JSON.parse(readFileSync(path, "utf8"));
			const lib = json?.ICD?.library_path;
			const hay = `${path} ${lib ?? ""}`;
			if (!lib || /mesa|lvp|lavapipe|swiftshader/i.test(hay)) continue;
			if (!/nvidia/i.test(hay)) continue;
			if (!icdLibraryResolves(path, lib)) continue;
			return path;
		} catch {
			// Unreadable ICD JSON is not a candidate.
		}
	}
	return null;
}

/**
 * Extra env Chromium needs to bind the NVIDIA Vulkan ICD instead of Mesa's
 * software stack. `mesa-vulkan-drivers` is in the image for diagnostics, but
 * `VK_LAYER_MESA_device_select` will steal the adapter if the loader sees both.
 *
 * Does not mutate `env`; callers merge it (see `chromeLaunchEnv`).
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function chromeGpuEnv(env = process.env) {
	// Host NVIDIA libs are often present without an ICD Chrome can see. Stage
	// them before the lookup, or Dawn binds SwiftShader and shader-f16 is gone.
	stageNvidiaGlFromDisk();
	const out = {};
	const visible = env.NVIDIA_VISIBLE_DEVICES;
	if (visible === "void" || visible === "") {
		out.NVIDIA_VISIBLE_DEVICES = "all";
	}

	const existingDisable = env.VK_LOADER_LAYERS_DISABLE || "";
	out.VK_LOADER_LAYERS_DISABLE = existingDisable
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.concat(MESA_DEVICE_SELECT_LAYER)
		.filter((v, i, a) => a.indexOf(v) === i)
		.join(",");

	const glDir = nvidiaGlLibDir();
	if (glDir) {
		const existing = env.LD_LIBRARY_PATH || "";
		out.LD_LIBRARY_PATH = existing ? `${glDir}:${existing}` : glDir;
	}

	const icd = env.WORKER_VK_ICD_FILENAMES || pickNvidiaIcd();
	if (icd) {
		out.VK_ICD_FILENAMES = icd;
		out.VK_DRIVER_FILES = icd;
	}
	return out;
}

/**
 * llama.cpp's Ubuntu zip is Vulkan. Without a loadable NVIDIA ICD it runs 27B
 * on CPU (hundreds of %CPU, ~0 MiB in nvidia-smi) and SVG jobs die at 40%.
 * Reuse Chrome's NVIDIA GL dir + ICD pin, and put /opt/llama first so SONAME
 * links next to llama-server resolve.
 *
 * @param {Record<string, string | undefined>} [base]
 */
export function llmLaunchEnv(base = process.env) {
	const gpu = chromeGpuEnv(base);
	const llamaLib = "/opt/llama";
	const parts = [llamaLib, gpu.LD_LIBRARY_PATH, base.LD_LIBRARY_PATH]
		.flatMap((p) => (typeof p === "string" ? p.split(":") : []))
		.filter(Boolean);
	return {
		...base,
		...gpu,
		CUDA_VISIBLE_DEVICES: base.CUDA_VISIBLE_DEVICES ?? "0",
		GGML_VK_VISIBLE_DEVICES: base.GGML_VK_VISIBLE_DEVICES ?? "0",
		LD_LIBRARY_PATH: parts.filter((v, i, a) => a.indexOf(v) === i).join(":"),
	};
}

/** Full env object to pass as Playwright's `env` (replaces, does not merge). */
export function chromeLaunchEnv(base = process.env) {
	if (!config.gpuEnabled) return { ...base };
	return { ...base, ...chromeGpuEnv(base) };
}

/** Fail fast on missing critical config. */
export function assertConfig() {
	const problems = [];
	if (!config.appBaseUrl) problems.push("WORKER_APP_BASE_URL is required");
	if (!config.controlToken && config.restApiKeys.length === 0)
		problems.push(
			"At least one of SALAD_CONTROL_TOKEN or WORKER_REST_API_KEYS is required",
		);
	// A broken mirror base is reported, never fatal. It is one tier of three (bucket,
	// app proxy, live network), so refusing to boot over it traded a degraded
	// optimisation for no worker at all — and since Salad reallocates a container that
	// never listens, the symptom was nodes cycling through download/start rather than
	// anything naming the variable. Only the entries below can stop a boot, and each of
	// them is something without which the worker cannot do its job at all.
	warnIfMirrorBaseUnusable();
	if (config.comfyEnabled && config.maxContexts > 1) {
		console.warn("[config] FLEET_ENABLE_COMFY forces WORKER_MAX_CONTEXTS=1");
		config.maxContexts = 1;
	}
	if (config.comfyEnabled && config.maxSessionPages > 1) {
		// Same reason as maxContexts: Chromium has to quit to hand the GPU back, so a
		// Comfy box cannot keep editor pages resident.
		console.warn("[config] FLEET_ENABLE_COMFY forces WORKER_MAX_SESSION_PAGES=1");
		config.maxSessionPages = 1;
	}
	if (problems.length) {
		throw new Error(`Invalid worker config:\n - ${problems.join("\n - ")}`);
	}
}
