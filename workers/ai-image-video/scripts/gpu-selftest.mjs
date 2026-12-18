/**
 * gpu-selftest.mjs — Verify the GPU capabilities this worker depends on.
 *
 * Runs the same probes as `test/browser/webgpu-capability.spec.ts`, but inside
 * the worker container so the answer comes from the real SaladCloud GPU and the
 * real Chrome flags. GitHub's runners have no GPU, so this is how a CI run gets
 * genuine GPU coverage: dispatch to a node that has one.
 *
 * Deliberately self-contained — it launches its own short-lived browser rather
 * than borrowing the serving pool, so a self-test never competes with a render
 * in flight or leaves a poisoned context behind.
 *
 * Usage:
 *   node scripts/gpu-selftest.mjs              # human-readable + JSON, exit 1 on failure
 *   node scripts/gpu-selftest.mjs --json       # JSON only
 *   node scripts/gpu-selftest.mjs              # hardware required (default)
 *   REQUIRE_GPU_HARDWARE=0 node scripts/gpu-selftest.mjs   # allow SwiftShader
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { config, chromeArgs, chromeLaunchEnv } from "../src/config.mjs";
import { nvidiaSmiHasGpu } from "../src/nvidia-smi.mjs";
import { TimeoutError, withTimeout } from "../src/with-timeout.mjs";

/**
 * WebGPU is gated on a secure context, and `about:blank` is not one, so probing
 * there reports no GPU even on a healthy node. A blank document served from an
 * intercepted https origin is secure and needs no network.
 */
const PROBE_ORIGIN = "https://gpu-selftest.probe";
const BLANK_HTML =
	'<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';

const execFileAsync = promisify(execFile);

async function requireNvidiaSmi({ force = false } = {}) {
	if (!force && process.env.WORKER_REQUIRE_NVIDIA_SMI !== "1") return null;
	try {
		const { stdout } = await execFileAsync(
			"nvidia-smi",
			["--query-gpu=name,memory.total", "--format=csv,noheader"],
			{ timeout: 8000 },
		);
		if (!nvidiaSmiHasGpu(stdout)) {
			return "nvidia-smi has no gpu — Salad should replace this machine";
		}
		return null;
	} catch (e) {
		return e?.message ?? "nvidia-smi failed — Salad should replace this machine";
	}
}

function envMs(name, fallback) {
	const n = Number.parseInt(process.env[name] ?? "", 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Every step is bounded, because a broken GPU stack does not report an error —
 * it stops answering. `requestDevice()` and `mapAsync()` are the two calls
 * observed to never settle on such a node, and they run inside `page.evaluate`,
 * which has no default timeout. Unbounded, they leave the caller with no verdict
 * at all, which is the one outcome the gate around this has no answer for.
 *
 * A single shared budget rather than a per-step timeout each, because per-step
 * timeouts *sum*: five 20s steps is a 100s call, which would outlive the caller's
 * own bound and get abandoned mid-probe — and an abandoned call never reaches the
 * `finally` that closes the browser, so the node in trouble also leaks a Chrome.
 * The budget keeps the whole function comfortably inside that bound.
 */
const BUDGET_MS = envMs("GPU_SELFTEST_BUDGET_MS", 30_000);
const PROBE_TIMEOUT_MS = envMs("GPU_SELFTEST_PROBE_TIMEOUT_MS", 20_000);
const CLOSE_TIMEOUT_MS = envMs("GPU_SELFTEST_CLOSE_TIMEOUT_MS", 10_000);

/**
 * A browser whose GPU process is wedged can ignore a graceful close, and the
 * self-test is retried — so a close that hangs turns one bad node into a node
 * leaking a Chrome (and its VRAM) per attempt. SIGKILL is the backstop.
 */
async function closeBrowser(browser) {
	if (!browser) return;
	try {
		await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, "browser close");
	} catch {
		try {
			browser.process()?.kill("SIGKILL");
		} catch {
			// nothing left to try
		}
	}
}

/** Adapters that are CPU implementations rather than a real GPU. */
function isSoftwareAdapter(info) {
	const haystack = [info?.vendor, info?.architecture, info?.description]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	if (!haystack) return false;
	return (
		/swiftshader|lavapipe|llvmpipe|basic render|software/.test(haystack) ||
		info?.vendor?.toLowerCase() === "google"
	);
}

/**
 * `requestAdapter()` races Chrome's GPU process startup on a cold launch and
 * returns null perfectly often (measured ~4 of 6 runs locally) before settling.
 * Retrying briefly turns a flaky probe into a reliable one; a machine with no GPU
 * still reports null after every attempt, so this does not mask real failures.
 */
const ADAPTER_ATTEMPTS = 12;
const ADAPTER_RETRY_MS = 250;

async function probeAdapter(page) {
	return page.evaluate(
		async ({ attempts, delayMs }) => {
			const out = {
				hasNavigatorGpu: !!navigator.gpu,
				adapter: null,
				error: null,
				attempts: 0,
			};
			if (!navigator.gpu) return out;
			try {
				let adapter = null;
				for (let i = 0; i < attempts && !adapter; i++) {
					out.attempts = i + 1;
					adapter = await navigator.gpu.requestAdapter();
					if (!adapter) await new Promise((r) => setTimeout(r, delayMs));
				}
				if (adapter) {
					const info =
						adapter.info ??
						(adapter.requestAdapterInfo
							? await adapter.requestAdapterInfo()
							: {});
					out.adapter = {
						vendor: info.vendor ?? null,
						architecture: info.architecture ?? null,
						description: info.description ?? null,
						// Whether --enable-dawn-features=vulkan_enable_f16_on_nvidia
						// actually took: without it Dawn hides shader-f16 on NVIDIA and
						// voice cloning falls back to the slower non-f16 weights.
						shaderF16: !!adapter.features?.has("shader-f16"),
					};
				}
			} catch (e) {
				out.error = String(e);
			}
			return out;
		},
		{ attempts: ADAPTER_ATTEMPTS, delayMs: ADAPTER_RETRY_MS },
	);
}

async function probeComputePass(page) {
	return page.evaluate(
		async ({ attempts, delayMs }) => {
			if (!navigator.gpu) return { ran: false, reason: "no navigator.gpu" };
			let adapter = null;
			for (let i = 0; i < attempts && !adapter; i++) {
				adapter = await navigator.gpu.requestAdapter();
				if (!adapter) await new Promise((r) => setTimeout(r, delayMs));
			}
			if (!adapter) return { ran: false, reason: "no adapter" };
			try {
				const device = await adapter.requestDevice();
				const input = new Float32Array([1, 2, 3, 4]);
				const storage = device.createBuffer({
					size: input.byteLength,
					usage:
						GPUBufferUsage.STORAGE |
						GPUBufferUsage.COPY_SRC |
						GPUBufferUsage.COPY_DST,
				});
				device.queue.writeBuffer(storage, 0, input);

				const module = device.createShaderModule({
					code: `
					@group(0) @binding(0) var<storage, read_write> data: array<f32>;
					@compute @workgroup_size(4)
					fn main(@builtin(global_invocation_id) id: vec3<u32>) {
						data[id.x] = data[id.x] * 2.0;
					}
				`,
				});
				const pipeline = device.createComputePipeline({
					layout: "auto",
					compute: { module, entryPoint: "main" },
				});
				const bindGroup = device.createBindGroup({
					layout: pipeline.getBindGroupLayout(0),
					entries: [{ binding: 0, resource: { buffer: storage } }],
				});

				const encoder = device.createCommandEncoder();
				const pass = encoder.beginComputePass();
				pass.setPipeline(pipeline);
				pass.setBindGroup(0, bindGroup);
				pass.dispatchWorkgroups(1);
				pass.end();

				const readback = device.createBuffer({
					size: input.byteLength,
					usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
				});
				encoder.copyBufferToBuffer(storage, 0, readback, 0, input.byteLength);
				device.queue.submit([encoder.finish()]);

				await readback.mapAsync(GPUMapMode.READ);
				const out = Array.from(new Float32Array(readback.getMappedRange()));
				readback.unmap();
				device.destroy();
				return { ran: true, out };
			} catch (e) {
				return { ran: false, reason: String(e) };
			}
		},
		{ attempts: ADAPTER_ATTEMPTS, delayMs: ADAPTER_RETRY_MS },
	);
}

async function probeEncoders(page) {
	return page.evaluate(async () => {
		if (!("VideoEncoder" in window)) return null;
		const codecs = [
			{ label: "h264", codec: "avc1.640028" },
			{ label: "vp9", codec: "vp09.00.10.08" },
			{ label: "vp8", codec: "vp8" },
			{ label: "av1", codec: "av01.0.04M.08" },
		];
		const results = {};
		for (const { label, codec } of codecs) {
			results[label] = {};
			for (const mode of ["no-preference", "prefer-hardware"]) {
				try {
					const probe = await window.VideoEncoder.isConfigSupported({
						codec,
						width: 1080,
						height: 1920,
						bitrate: 6_000_000,
						framerate: 30,
						hardwareAcceleration: mode,
					});
					results[label][mode] = !!probe.supported;
				} catch (e) {
					results[label][mode] = `error: ${String(e).slice(0, 80)}`;
				}
			}
		}
		return results;
	});
}

/**
 * Runs every probe and returns `{ ok, failures, details }`.
 *
 * Exported so the worker's control endpoint can serve the same result over HTTP.
 */
export async function runGpuSelfTest({
	requireHardware = process.env.REQUIRE_GPU_HARDWARE !== "0",
} = {}) {
	const started = Date.now();
	const failures = [];
	let browser;
	let details = {};

	const driver = await requireNvidiaSmi();
	if (driver) {
		return {
			ok: false,
			failures: [driver],
			details: { nvidiaSmi: false },
			durationMs: Date.now() - started,
			requireHardware,
		};
	}

	// The 3090 image has no Chrome. Launching Playwright throws, and the gate
	// then reports gpu:fail even when nvidia-smi can see the card.
	if (process.env.WORKER_NO_CHROME === "1") {
		const hardware = await requireNvidiaSmi({ force: true });
		if (hardware) {
			return {
				ok: false,
				failures: [hardware],
				details: { nvidiaSmi: false, chrome: "skipped" },
				durationMs: Date.now() - started,
				requireHardware,
			};
		}
		return {
			ok: true,
			failures: [],
			details: { nvidiaSmi: true, chrome: "skipped", adapter: null },
			durationMs: Date.now() - started,
			requireHardware,
		};
	}

	// What is left of the budget, for the step about to run. Throwing when it is gone
	// keeps the report honest — the step did not fail, it never got to run.
	const deadline = started + BUDGET_MS;
	const left = (label) => {
		const ms = deadline - Date.now();
		if (ms <= 0) {
			throw new TimeoutError(
				`${label} skipped: the ${BUDGET_MS}ms self-test budget was already spent`,
			);
		}
		return Math.min(PROBE_TIMEOUT_MS, ms);
	};

	try {
		browser = await chromium.launch({
			headless: config.headless,
			args: chromeArgs(),
			env: chromeLaunchEnv(),
			timeout: Math.max(1, deadline - Date.now()),
		});
		const page = await browser.newPage();
		await page.route(`${PROBE_ORIGIN}/**`, (route) =>
			route.fulfill({
				status: 200,
				contentType: "text/html",
				body: BLANK_HTML,
			}),
		);
		await page.goto(`${PROBE_ORIGIN}/`, {
			waitUntil: "domcontentloaded",
			timeout: left("probe navigation"),
		});

		const adapter = await withTimeout(
			probeAdapter(page),
			left("adapter probe"),
			"adapter probe",
		);
		const compute = await withTimeout(
			probeComputePass(page),
			left("compute-pass probe"),
			"compute-pass probe",
		);
		const encoders = await withTimeout(
			probeEncoders(page),
			left("encoder probe"),
			"encoder probe",
		);

		const software = adapter.adapter
			? isSoftwareAdapter(adapter.adapter)
			: null;
		const anyMode = (mode) =>
			Object.entries(encoders ?? {})
				.filter(([, v]) => v[mode] === true)
				.map(([k]) => k);
		const softwareEncoders = anyMode("no-preference");
		const hardwareEncoders = anyMode("prefer-hardware");

		details = {
			gpuFlagsEnabled: config.gpuEnabled,
			headless: config.headless,
			adapter: adapter.adapter,
			adapterIsSoftware: software,
			adapterError: adapter.error,
			computePass: compute,
			encoders,
			encodersAny: softwareEncoders,
			encodersHardware: hardwareEncoders,
		};

		if (!adapter.hasNavigatorGpu) failures.push("navigator.gpu is unavailable");
		if (!adapter.adapter)
			failures.push(
				`no WebGPU adapter (${adapter.error ?? "requestAdapter returned null"})`,
			);
		if (!compute.ran)
			failures.push(`compute pass did not run: ${compute.reason}`);
		else if (JSON.stringify(compute.out) !== JSON.stringify([2, 4, 6, 8])) {
			failures.push(
				`compute pass returned ${JSON.stringify(compute.out)}, expected [2,4,6,8]`,
			);
		}
		if (encoders === null)
			failures.push("WebCodecs VideoEncoder is unavailable");
		else if (softwareEncoders.length === 0)
			failures.push("no usable video encoder in any mode");

		if (requireHardware) {
			if (software)
				failures.push(
					`REQUIRE_GPU_HARDWARE=1 but adapter is software: ${JSON.stringify(adapter.adapter)}`,
				);
			// Do not fail the gate on missing NVENC. chromeArgs() forces
			// --disable-accelerated-video-encode so OpenReel paint is not
			// silent-black; prefer-hardware is expected to be empty.
		}
		if (
			process.env.REQUIRE_SHADER_F16 === "1" &&
			adapter.adapter &&
			!adapter.adapter.shaderF16
		) {
			failures.push(
				"REQUIRE_SHADER_F16=1 but the WebGPU adapter has no shader-f16 — Qwen 9B q4f16 cannot load",
			);
		}
	} catch (e) {
		failures.push(`self-test threw: ${e?.message ?? String(e)}`);
	} finally {
		await closeBrowser(browser);
	}

	return {
		ok: failures.length === 0,
		failures,
		details,
		durationMs: Date.now() - started,
		requireHardware,
	};
}

// CLI mode: print the report and set a meaningful exit code.
const isMain = process.argv[1]?.endsWith("gpu-selftest.mjs");
if (isMain) {
	const jsonOnly = process.argv.includes("--json");
	const report = await runGpuSelfTest();

	if (jsonOnly) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(
			`\n=== GPU self-test: ${report.ok ? "PASS" : "FAIL"} (${report.durationMs}ms) ===`,
		);
		console.log(JSON.stringify(report.details, null, 2));
		if (!report.ok) {
			console.error("\nFailures:");
			for (const f of report.failures) console.error(` - ${f}`);
		}
	}

	process.exit(report.ok ? 0 : 1);
}
