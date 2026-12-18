/**
 * Playwright images (the vision editor and the full editor) do not get NVIDIA
 * GL from the container runtime. Clore mounts CUDA only: nvidia-smi works,
 * /dev/dri is absent, and libGLX_nvidia.so.0 is missing, so Chrome binds
 * SwiftShader. The Comfy image sets WORKER_NO_CHROME and already has the
 * runtime, so it must not download a driver userspace.
 *
 * Clore also replaces /root/onstart.sh with its own stub, so the shell hook
 * in the image does not run. The GPU gate calls this before Chrome starts.
 * Never install a kernel module. A missing nvidia-smi means the rented
 * hardware is not an NVIDIA GPU, and this stays a no-op.
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config, findLibGlxNvidia } from "./config.mjs";

const STAGE_SCRIPT = join(
	import.meta.url ? dirname(fileURLToPath(import.meta.url)) : "",
	"..",
	"scripts",
	"stage-nvidia-gl.sh",
);
const STAGE_TIMEOUT_MS = 10 * 60 * 1000;
// The GPU gate's heal loop is the retry; this only stops two callers from
// downloading the same .run twice. A mirror miss or a slow nvidia.com used
// to cost ten minutes before the next try.
export const RETRY_COOLDOWN_MS = 3 * 60 * 1000;

let lastAttemptAt = 0;
/** What the last stage attempt did, for /readyz (`vulkan`). */
const last = { at: null, installed: null, reason: null, driver: null };
/** @type {Promise<{ installed: boolean, reason: string, driAbsent: boolean }> | null} */
let inFlight = null;

export function nvidiaGlInstallPlan({
	noChrome,
	vulkanLlm = false,
	nvidiaSmiOk,
	libGlxPresent,
	driAbsent = false,
	eglVendorPresent = true,
}) {
	// The vision image has no Chrome, but its llama-server is the Vulkan build.
	// Without the NVIDIA ICD, Vulkan is llvmpipe and Qwen3-VL runs on the CPU.
	if (noChrome && !vulkanLlm) return { install: false, reason: "comfy-image" };
	if (!nvidiaSmiOk) return { install: false, reason: "no-nvidia-gpu" };
	if (!libGlxPresent) return { install: true, reason: "libGLX-missing" };
	// Libs without the EGL vendor or DRM nodes still leave Vulkan on llvmpipe.
	if (driAbsent || !eglVendorPresent) return { install: true, reason: "finish-vulkan" };
	return { install: false, reason: "libGLX-present" };
}

/** True when the host mounted no DRM render node. Clore does this on purpose. */
export function driRenderNodeAbsent(dir = "/dev/dri") {
	let entries;
	try {
		entries = readdirSync(dir);
	} catch {
		return true;
	}
	return !entries.some((name) => /^(renderD|card)/.test(name));
}

function exec(cmd, args, timeout) {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
			resolve({
				ok: !err,
				missing: err?.code === "ENOENT",
				stdout: String(stdout || ""),
				stderr: String(stderr || ""),
			});
		});
	});
}

/**
 * Download the matching NVIDIA userspace GL when this container has an NVIDIA
 * GPU and libGLX_nvidia is not already on disk. /dev/dri being absent does
 * not skip the install: that is the Clore layout the install is for.
 */
export function ensureNvidiaGlUserspace(env = process.env) {
	// A second caller during the install waits for it instead of reading the
	// cooldown as "done" and launching on llvmpipe.
	if (!inFlight) {
		inFlight = installNvidiaGlUserspace(env).finally(() => {
			inFlight = null;
		});
	}
	return inFlight;
}

/**
 * llama-server reads the Vulkan ICD once, at launch. Wait out an install that
 * is running, and start one when libGLX is missing, but do not rerun the
 * stage for a box that already has the driver.
 */
export async function nvidiaGlReadyForLaunch(env = process.env) {
	if (inFlight) await inFlight.catch(() => {});
	if (!findLibGlxNvidia()) await ensureNvidiaGlUserspace(env).catch(() => {});
}

async function installNvidiaGlUserspace(env) {
	const noChrome = env.WORKER_NO_CHROME === "1";
	// The Salad vision image bakes a CUDA llama-server, so it never needs
	// the host's Vulkan ICD; only the Vulkan build on a Clore vision box does.
	const cudaLlm = existsSync(env.LLAMA_SERVER_CUDA_BIN || "/opt/llama/llama-server-cuda");
	const vulkanLlm = config.browserEditorVision && !cudaLlm;
	const driAbsent = driRenderNodeAbsent();
	if (noChrome && !vulkanLlm) return { installed: false, reason: "comfy-image", driAbsent };
	const smi = await exec(
		"nvidia-smi",
		["--query-gpu=name,driver_version", "--format=csv,noheader"],
		15_000,
	);
	const nvidiaSmiOk = smi.ok && /nvidia/i.test(smi.stdout);
	const libGlxPresent = Boolean(findLibGlxNvidia());
	const eglVendorPresent = existsSync("/usr/share/glvnd/egl_vendor.d/10_nvidia.json");
	const plan = nvidiaGlInstallPlan({
		noChrome,
		vulkanLlm,
		nvidiaSmiOk,
		libGlxPresent,
		driAbsent,
		eglVendorPresent,
	});
	if (!plan.install) {
		return { installed: false, reason: plan.reason, driAbsent };
	}
	if (Date.now() - lastAttemptAt < RETRY_COOLDOWN_MS) {
		return { installed: false, reason: "cooldown", driAbsent };
	}
	lastAttemptAt = Date.now();
	last.at = lastAttemptAt;
	last.driver = smi.stdout.trim().split("\n")[0]?.split(",").pop()?.trim() || null;
	const gpu = smi.stdout.trim().split("\n")[0] || "NVIDIA GPU";
	console.log(
		`[nvidia-gl] ${gpu}: libGLX_nvidia is missing${driAbsent ? " and /dev/dri is absent" : ""}; staging userspace GL`,
	);
	if (!existsSync(STAGE_SCRIPT)) {
		console.warn("[nvidia-gl] stage-nvidia-gl.sh is not in this image");
		return { installed: false, reason: "no-stage-script", driAbsent };
	}
	const run = await exec("bash", [STAGE_SCRIPT], STAGE_TIMEOUT_MS);
	const present = Boolean(findLibGlxNvidia());
	if (!present) {
		console.warn(
			"[nvidia-gl] stage did not produce libGLX_nvidia:",
			(run.stderr || run.stdout).slice(-400),
		);
		last.installed = false;
		last.reason = "stage-failed";
		return { installed: false, reason: "stage-failed", driAbsent };
	}
	last.installed = true;
	last.reason = "staged";
	return { installed: true, reason: "staged", driAbsent };
}

/** For /readyz: is the NVIDIA userspace on disk, and what did the last stage do. */
export function nvidiaGlStatus() {
	return {
		libGlx: Boolean(findLibGlxNvidia()),
		eglVendor: existsSync("/usr/share/glvnd/egl_vendor.d/10_nvidia.json"),
		driAbsent: driRenderNodeAbsent(),
		inFlight: Boolean(inFlight),
		lastAttemptAt: last.at,
		lastInstalled: last.installed,
		lastReason: last.reason,
		cooldownMs: RETRY_COOLDOWN_MS,
	};
}
