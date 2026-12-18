/**
 * A Salad node billed as an RTX 3060 reported `google/swiftshader` with no hardware
 * encoders. gpu-selftest is right about that, but its verdict cannot separate the two
 * causes, and they have opposite fixes: a GPU the host never passed in is placement
 * (nothing in this repo helps), while a device Chromium cannot reach is ours — a
 * missing Vulkan ICD, uninjected driver libraries, wrong flags.
 *
 * So /control/gpu-diag probes underneath the browser. These tests pin the part that has
 * to be right for the report to be worth reading: that each evidence shape maps to the
 * cause it actually implies, and in particular that "no DRM device" is never reported as
 * something the image could fix.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { verdictFrom } from "../workers/ai-image-video/src/gpu-diag.mjs";
import { nvidiaGlInstallPlan } from "../workers/ai-image-video/src/nvidia-gl-install.mjs";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const noSmi = { ran: false, missing: true, stdout: "", stderr: "" };
const workingSmi = {
	ran: true,
	missing: false,
	exitCode: 0,
	stdout: "NVIDIA GeForce RTX 3060, 550.90.07, 12288 MiB",
	stderr: "",
};

test("no DRM device is reported as placement, not a fixable image problem", () => {
	const v = verdictFrom({
		dri: { exists: false, entries: [] },
		nvidiaSmi: noSmi,
		icds: [],
		driverLibs: [],
	});
	assert.equal(v.gpuVisibleToContainer, false);
	// The distinction the whole endpoint exists to make: don't send someone to patch
	// the Dockerfile when the host handed over no GPU.
	assert.match(v.summary, /placement/i);
});

test("nvidia-smi plus a missing libGLX is an install, even with no /dev/dri", () => {
	const v = verdictFrom({
		dri: { exists: false, entries: [] },
		nvidiaSmi: workingSmi,
		icds: [],
		driverLibs: ["/usr/lib/x86_64-linux-gnu/libcuda.so.1"],
	});
	assert.equal(v.gpuVisibleToContainer, true);
	assert.match(v.summary, /libGLX_nvidia is missing/);
	assert.match(v.summary, /\/dev\/dri is absent/);
});

test("staged libGLX with no /dev/dri is still a visible NVIDIA GPU", () => {
	const v = verdictFrom({
		dri: { exists: false, entries: [] },
		nvidiaSmi: workingSmi,
		icds: [],
		driverLibs: ["/usr/lib/x86_64-linux-gnu/libGLX_nvidia.so.0"],
	});
	assert.equal(v.gpuVisibleToContainer, true);
	assert.match(v.summary, /libGLX_nvidia is present/);
});

test("userspace GL is installed only for an NVIDIA GPU that does not already have it", () => {
	assert.deepEqual(
		nvidiaGlInstallPlan({ noChrome: false, nvidiaSmiOk: true, libGlxPresent: false }),
		{ install: true, reason: "libGLX-missing" },
	);
	assert.equal(
		nvidiaGlInstallPlan({ noChrome: true, nvidiaSmiOk: true, libGlxPresent: false }).install,
		false,
	);
	// The vision image has no Chrome, but its Vulkan llama-server needs the NVIDIA ICD.
	assert.deepEqual(
		nvidiaGlInstallPlan({
			noChrome: true,
			vulkanLlm: true,
			nvidiaSmiOk: true,
			libGlxPresent: false,
		}),
		{ install: true, reason: "libGLX-missing" },
	);
	assert.equal(
		nvidiaGlInstallPlan({ noChrome: false, nvidiaSmiOk: false, libGlxPresent: false }).reason,
		"no-nvidia-gpu",
	);
	assert.equal(
		nvidiaGlInstallPlan({ noChrome: false, nvidiaSmiOk: true, libGlxPresent: true }).reason,
		"libGLX-present",
	);
	assert.equal(
		nvidiaGlInstallPlan({
			noChrome: false,
			nvidiaSmiOk: true,
			libGlxPresent: true,
			driAbsent: true,
		}).reason,
		"finish-vulkan",
	);
	assert.equal(
		nvidiaGlInstallPlan({
			noChrome: false,
			nvidiaSmiOk: true,
			libGlxPresent: true,
			eglVendorPresent: false,
		}).reason,
		"finish-vulkan",
	);
});

test("an empty /dev/dri counts as no GPU even though the directory exists", () => {
	// The mount can be present and carry no render node; treating "exists" as "has a
	// GPU" would report a GPU-less container as a driver problem.
	const v = verdictFrom({
		dri: { exists: true, entries: [] },
		nvidiaSmi: noSmi,
		icds: [],
		driverLibs: [],
	});
	assert.equal(v.gpuVisibleToContainer, false);
});

test("a working GPU with no ICD manifest is named as the image's problem", () => {
	const v = verdictFrom({
		dri: { exists: true, entries: ["card0", "renderD128"] },
		nvidiaSmi: workingSmi,
		icds: [],
		driverLibs: ["/usr/lib/x86_64-linux-gnu/libnvidia-glcore.so.550.90.07"],
	});
	assert.equal(v.gpuVisibleToContainer, true);
	assert.match(v.summary, /ICD/);
	assert.match(v.summary, /image/i);
});

test("a device with no NVIDIA userspace points at AMD or a bare mount", () => {
	const v = verdictFrom({
		dri: { exists: true, entries: ["card0", "renderD128"] },
		nvidiaSmi: noSmi,
		icds: ["/usr/share/vulkan/icd.d/radeon_icd.x86_64.json"],
		driverLibs: [],
	});
	assert.equal(v.gpuVisibleToContainer, true);
	assert.match(v.summary, /AMD|RADV/i);
});

test("a healthy-looking container still gets a verdict rather than silence", () => {
	const v = verdictFrom({
		dri: { exists: true, entries: ["card0", "renderD128"] },
		nvidiaSmi: workingSmi,
		icds: ["/usr/share/vulkan/icd.d/nvidia_icd.json"],
		driverLibs: ["/usr/lib/x86_64-linux-gnu/libnvidia-glcore.so.550.90.07"],
	});
	assert.equal(v.gpuVisibleToContainer, true);
	assert.ok(v.summary.length > 0);
});

test("the endpoint is control-gated and answers 200 with bad news", () => {
	const rest = read("workers/ai-image-video/src/rest.mjs");
	const route = rest.slice(rest.indexOf('"/control/gpu-diag"'));
	assert.match(
		route.slice(0, 400),
		/requireControl/,
		"gpu-diag exposes host paths and driver inventory; it must not be public",
	);
	// A 503 for "this node has no GPU" would be indistinguishable from the endpoint
	// itself failing, which is the one thing a diagnostic must never be ambiguous about.
	assert.doesNotMatch(route.slice(0, 400), /res\.status\(5\d\d\)/);
});

test("diagnostics never throw, so a probe cannot wedge a control request", async () => {
	// Runs against whatever this machine is — a laptop with no /dev/dri and no
	// nvidia-smi is a perfectly good test of the missing-binary paths.
	const { collectGpuDiagnostics } = await import(
		"../workers/ai-image-video/src/gpu-diag.mjs"
	);
	const report = await collectGpuDiagnostics();
	assert.ok(report.verdict, "a report always carries a verdict");
	assert.equal(typeof report.verdict.summary, "string");
	assert.ok(Array.isArray(report.chromium.args));
	assert.ok(
		report.chromium.args.length > 0,
		"the report must include the flags Chromium actually launched with",
	);
	assert.ok(
		report.chromium.env && typeof report.chromium.env === "object",
		"the report must include the Vulkan/ICD env Chromium is launched with",
	);
});

test("Chrome GPU env disables the Mesa device-select layer and remaps void", async () => {
	const { chromeGpuEnv } = await import("../workers/ai-image-video/src/config.mjs");
	const env = chromeGpuEnv({
		NVIDIA_VISIBLE_DEVICES: "void",
		VK_LOADER_LAYERS_DISABLE: "VK_LAYER_KHRONOS_validation",
	});
	assert.equal(env.NVIDIA_VISIBLE_DEVICES, "all");
	assert.match(env.VK_LOADER_LAYERS_DISABLE, /VK_LAYER_MESA_device_select/);
	assert.match(env.VK_LOADER_LAYERS_DISABLE, /VK_LAYER_KHRONOS_validation/);
});

test("Chrome GPU env pins an NVIDIA ICD and skips Mesa software ICDs", async () => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { pickNvidiaIcd } = await import("../workers/ai-image-video/src/config.mjs");
	const dir = mkdtempSync(join(tmpdir(), "ec-nvidia-icd-"));
	try {
		const nvidia = join(dir, "nvidia_icd.json");
		const mesa = join(dir, "lvp_icd.json");
		const lib = join(dir, "libGLX_nvidia.so.0");
		writeFileSync(lib, "");
		writeFileSync(
			nvidia,
			JSON.stringify({
				file_format_version: "1.0.0",
				ICD: { library_path: lib, api_version: "1.3" },
			}),
		);
		writeFileSync(
			mesa,
			JSON.stringify({
				file_format_version: "1.0.0",
				ICD: { library_path: "/usr/lib/libvulkan_lvp.so", api_version: "1.3" },
			}),
		);
		assert.equal(pickNvidiaIcd([mesa, nvidia]), nvidia);
		assert.equal(pickNvidiaIcd([mesa]), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pickNvidiaIcd rejects a relative library_path that is not on disk", async () => {
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { pickNvidiaIcd } = await import("../workers/ai-image-video/src/config.mjs");
	const dir = mkdtempSync(join(tmpdir(), "ec-nvidia-icd-missing-"));
	try {
		const nvidia = join(dir, "nvidia_icd.json");
		writeFileSync(
			nvidia,
			JSON.stringify({
				file_format_version: "1.0.0",
				ICD: { library_path: "libGLX_nvidia_not_installed.so.0", api_version: "1.3" },
			}),
		);
		assert.equal(pickNvidiaIcd([nvidia]), null);
		writeFileSync(join(dir, "libGLX_nvidia_not_installed.so.0"), "");
		assert.equal(pickNvidiaIcd([nvidia]), nvidia);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("llmLaunchEnv reuses Chrome NVIDIA ICD pinning and puts /opt/llama first", async () => {
	const { llmLaunchEnv } = await import("../workers/ai-image-video/src/config.mjs");
	const env = llmLaunchEnv({
		LD_LIBRARY_PATH: "/usr/lib",
		VK_LOADER_LAYERS_DISABLE: "VK_LAYER_KHRONOS_validation",
		CUDA_VISIBLE_DEVICES: "0",
	});
	assert.match(env.LD_LIBRARY_PATH, /^\/opt\/llama/);
	assert.match(env.LD_LIBRARY_PATH, /\/usr\/lib/);
	assert.match(env.VK_LOADER_LAYERS_DISABLE, /VK_LAYER_MESA_device_select/);
	assert.equal(env.CUDA_VISIBLE_DEVICES, "0");
});

test("WORKER_VK_ICD_FILENAMES overrides the auto-picked ICD", async () => {
	const { chromeGpuEnv } = await import("../workers/ai-image-video/src/config.mjs");
	const env = chromeGpuEnv({
		WORKER_VK_ICD_FILENAMES: "/tmp/custom_nvidia_icd.json",
	});
	assert.equal(env.VK_ICD_FILENAMES, "/tmp/custom_nvidia_icd.json");
	assert.equal(env.VK_DRIVER_FILES, "/tmp/custom_nvidia_icd.json");
});

test("every Chromium launch passes chromeLaunchEnv so ICD pinning actually reaches Chrome", () => {
	const configSrc = read("workers/ai-image-video/src/config.mjs");
	assert.match(
		configSrc,
		/--disable-software-rasterizer/,
		"SwiftShader must not be a silent fallback when WORKER_GPU=1",
	);
	assert.match(
		configSrc.slice(configSrc.indexOf("export function chromeGpuEnv")),
		/stageNvidiaGlFromDisk\(\)/,
		"Chrome must stage the host NVIDIA ICD before it looks one up, or WebGPU stays on SwiftShader",
	);
	for (const file of [
		"workers/ai-image-video/src/context-pool.mjs",
		"workers/ai-image-video/scripts/gpu-selftest.mjs",
		"workers/ai-image-video/scripts/prewarm.mjs",
		"workers/ai-image-video/scripts/spike-webgpu.mjs",
	]) {
		assert.match(
			read(file),
			/env:\s*chromeLaunchEnv\(\)/,
			`${file} must pass the NVIDIA Vulkan env into Playwright`,
		);
	}
	assert.match(
		read("workers/ai-image-video/src/gpu-diag.mjs"),
		/REQUIRE_GPU_HARDWARE !== "0"/,
		"gpu-diag must report the same hardware-by-default as the boot gate",
	);
	assert.match(
		read("workers/ai-image-video/scripts/gpu-selftest.mjs"),
		/REQUIRE_GPU_HARDWARE !== "0"/,
		"CLI/self-test default must match the boot gate (hardware unless explicitly 0)",
	);
	assert.doesNotMatch(
		read("workers/ai-image-video/scripts/gpu-selftest.mjs"),
		/no hardware video encoder/,
		"chromeArgs disable NVENC on purpose; that must not fail a GPU-class gate",
	);
	assert.match(
		read("workers/ai-image-video/src/rest.mjs"),
		/REQUIRE_GPU_HARDWARE !== "0"/,
		"/control/gpu-selftest must default to hardware required",
	);
});

test("llama-server waits for a running NVIDIA install before it reads the Vulkan ICD", () => {
	const install = read("workers/ai-image-video/src/nvidia-gl-install.mjs");
	assert.match(install, /if \(!inFlight\) \{\s*inFlight = installNvidiaGlUserspace\(env\)/);
	assert.match(install, /if \(inFlight\) await inFlight/);
	const llm = read("workers/ai-image-video/src/llm-runtime.mjs");
	assert.match(llm, /await nvidiaGlReadyForLaunch\(\);[\s\S]{0,700}env: wantCpu \? \{ \.\.\.llmLaunchEnv\(\), CUDA_VISIBLE_DEVICES: "" \} : llmLaunchEnv\(\)/);
});
