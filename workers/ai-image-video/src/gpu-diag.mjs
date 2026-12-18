/**
 * gpu-diag.mjs — Is there a GPU in this container at all?
 *
 * The existing self-test (scripts/gpu-selftest.mjs) asks Chromium what it got, and on
 * a Salad node billed as an RTX 3060 it answered `google/swiftshader` with no hardware
 * encoders. That verdict is real but it cannot distinguish the two explanations, which
 * have opposite fixes:
 *
 *   - the host never passed a GPU into the container, so there is nothing to find and
 *     the fix is placement/support, not code; or
 *   - the device is present and Chromium failed to reach it — a missing Vulkan ICD, a
 *     driver library the loader cannot see, wrong flags — which is ours to fix.
 *
 * So this probes below the browser: the DRM devices, the Vulkan loader's own view, and
 * the driver libraries. `vulkan-tools` is in the image for exactly this.
 *
 * Every probe is best-effort. A missing binary is an answer ("no NVIDIA userspace
 * here"), not an error, so nothing here throws and nothing here can wedge a request.
 */

import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { chromeArgs, chromeGpuEnv, config } from "./config.mjs";

/** Long enough for a cold vulkaninfo, short enough not to hold a control request. */
const PROBE_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

/**
 * Run a probe and describe the outcome rather than failing on it.
 *
 * ENOENT is reported as `missing` and kept distinct from a non-zero exit: "nvidia-smi
 * is not installed" and "nvidia-smi ran and found no devices" look the same in a
 * combined error string and mean different things.
 */
function probe(cmd, args) {
	return new Promise((resolve) => {
		execFile(
			cmd,
			args,
			{ timeout: PROBE_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES },
			(err, stdout, stderr) => {
				const out = (stdout || "").trim();
				const errText = (stderr || "").trim();
				if (err && err.code === "ENOENT") {
					resolve({ ran: false, missing: true, stdout: "", stderr: "" });
					return;
				}
				resolve({
					ran: true,
					missing: false,
					timedOut: err?.killed === true,
					exitCode: err?.code ?? 0,
					stdout: out,
					stderr: errText,
				});
			},
		);
	});
}

/** `/dev/dri` render nodes. Clore often mounts none and still exposes the GPU through nvidia-smi. */
async function listDri() {
	try {
		const entries = await readdir("/dev/dri");
		return { exists: true, entries };
	} catch (e) {
		return { exists: false, entries: [], error: e?.code ?? String(e) };
	}
}

/**
 * Vulkan ICD manifests. The loader finds drivers only through these, so an NVIDIA
 * device with no `nvidia_icd.json` is invisible to Dawn no matter how healthy it is —
 * and that is a container-runtime injection failure, which reads very differently from
 * an absent GPU.
 */
async function listIcds() {
	const dirs = [
		"/usr/share/vulkan/icd.d",
		"/etc/vulkan/icd.d",
		"/usr/local/share/vulkan/icd.d",
	];
	const found = [];
	for (const dir of dirs) {
		try {
			for (const name of await readdir(dir)) found.push(`${dir}/${name}`);
		} catch {
			// A missing search path is normal; absence across all of them is the signal.
		}
	}
	return found;
}

/** Driver userspace the NVIDIA container runtime is supposed to mount in. */
async function listDriverLibs() {
	const found = [];
	for (const dir of [
		"/usr/lib/x86_64-linux-gnu",
		"/usr/lib64",
		"/usr/local/lib",
	]) {
		let names;
		try {
			names = await readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (/^lib(nvidia|GLX_nvidia|EGL_nvidia|cuda)/.test(name)) {
				found.push(`${dir}/${name}`);
			}
		}
	}
	return found;
}

async function pathExists(p) {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

/**
 * One line naming which of the two explanations the evidence supports, so the endpoint
 * is readable without cross-referencing five probe outputs.
 */
export function verdictFrom({ dri, nvidiaSmi, icds, driverLibs }) {
	const renderNodes = dri.entries.filter((e) => /^(renderD|card)/.test(e));
	const nvidiaOk = nvidiaSmi.ran && nvidiaSmi.exitCode === 0;
	const hasGlx = (driverLibs ?? []).some((path) => /libGLX_nvidia\.so/.test(path));
	if (renderNodes.length === 0 && nvidiaOk) {
		return {
			gpuVisibleToContainer: true,
			summary: hasGlx
				? "nvidia-smi sees the NVIDIA GPU and libGLX_nvidia is present. /dev/dri was not mounted; Vulkan uses the staged ICD."
				: "nvidia-smi sees an NVIDIA GPU, but /dev/dri is absent and libGLX_nvidia is missing. Install the matching userspace GL libraries. This is not a missing device.",
		};
	}
	if (renderNodes.length === 0) {
		return {
			gpuVisibleToContainer: false,
			summary:
				"No DRM device in /dev/dri and nvidia-smi does not see a GPU. The host did not pass a GPU into this container. Nothing Chromium or the image can do about it — this is placement, not configuration.",
		};
	}
	if (nvidiaSmi.ran && nvidiaSmi.exitCode === 0 && icds.length === 0) {
		return {
			gpuVisibleToContainer: true,
			summary:
				"GPU present and nvidia-smi works, but no Vulkan ICD manifest was installed, so the loader cannot find the driver and Dawn falls back to SwiftShader. Fixable in the image.",
		};
	}
	if (renderNodes.length > 0 && driverLibs.length === 0 && nvidiaSmi.missing) {
		return {
			gpuVisibleToContainer: true,
			summary:
				"A DRM device exists but no NVIDIA userspace was injected. Either an AMD node (Mesa RADV path) or a runtime that mounted the device without the driver.",
		};
	}
	return {
		gpuVisibleToContainer: true,
		summary:
			"A GPU device is visible and drivers appear present; compare vulkaninfo's device list against the adapter gpu-selftest reported.",
	};
}

/**
 * Gather the host-level GPU facts. Callers get a plain object; nothing throws.
 */
export async function collectGpuDiagnostics() {
	const [dri, icds, driverLibs, nvidiaSmi, vulkanInfo] = await Promise.all([
		listDri(),
		listIcds(),
		listDriverLibs(),
		probe("nvidia-smi", [
			"--query-gpu=name,driver_version,memory.total",
			"--format=csv,noheader",
		]),
		probe("vulkaninfo", ["--summary"]),
	]);

	const vulkanLoader = await pathExists(
		"/usr/lib/x86_64-linux-gnu/libvulkan.so.1",
	);

	return {
		verdict: verdictFrom({ dri, nvidiaSmi, icds, driverLibs }),
		dri,
		vulkan: {
			loaderPresent: vulkanLoader,
			icdManifests: icds,
			info: vulkanInfo,
		},
		nvidia: {
			smi: nvidiaSmi,
			driverLibraries: driverLibs,
			envVisibleDevices: process.env.NVIDIA_VISIBLE_DEVICES ?? null,
			envDriverCapabilities: process.env.NVIDIA_DRIVER_CAPABILITIES ?? null,
		},
		// The flags Chromium is actually launched with, so a report is self-contained
		// rather than needing the reader to guess at the config.
		chromium: {
			gpuEnabled: config.gpuEnabled,
			requireHardware: process.env.REQUIRE_GPU_HARDWARE !== "0",
			args: chromeArgs(),
			env: chromeGpuEnv(),
		},
	};
}
