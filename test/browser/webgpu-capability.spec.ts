import { expect, test } from "@playwright/test";
import {
	ADAPTER_ATTEMPTS,
	ADAPTER_RETRY_MS,
	gotoHarness,
	isSoftwareAdapter,
} from "./harness";

/**
 * Preconditions for any GPU-dependent test.
 *
 * The mask specs are Canvas2D, so they pass with or without a GPU. This file is
 * the opposite: it asserts WebGPU and hardware video encoding are actually
 * reachable, which is what the SaladCloud worker depends on.
 *
 * It mirrors the probe in `workers/ai-image-video/scripts/spike-webgpu.mjs` so a local run
 * and a Salad node answer the same questions in the same shape.
 *
 * Adapter classes differ by environment and that difference is the point:
 *   - headed local Chrome    -> real GPU (vendor "apple" on Apple Silicon)
 *   - headless Chrome        -> SwiftShader software fallback (vendor "google")
 *   - GPU-less CI runner     -> software fallback, or none at all
 *
 * So a software adapter is reported rather than failed by default. Set
 * `REQUIRE_GPU_HARDWARE=1` (as a Salad GPU run should) to make software a
 * failure instead.
 *
 * Scoped to the `webgpu` project by `testMatch` in playwright.config.ts, the only
 * project that launches Chrome with GPU flags.
 */

const requireHardware = process.env.REQUIRE_GPU_HARDWARE === "1";

interface AdapterInfo {
	vendor: string | null;
	architecture: string | null;
	description: string | null;
}

test.describe("GPU capability", () => {
	test("WebGPU exposes an adapter", async ({ page }, testInfo) => {
		await gotoHarness(page);

		const probe = await page.evaluate(async ({ attempts, delayMs }) => {
			const out: {
				hasNavigatorGpu: boolean;
				adapter: AdapterInfo | null;
				attempts?: number;
				error?: string;
			} = { hasNavigatorGpu: !!navigator.gpu, adapter: null };
			if (!navigator.gpu) return out;
			try {
				let adapter: GPUAdapter | null = null;
				for (let i = 0; i < attempts && !adapter; i++) {
					out.attempts = i + 1;
					adapter = await navigator.gpu.requestAdapter();
					if (!adapter) await new Promise((r) => setTimeout(r, delayMs));
				}
				if (adapter) {
					// `adapter.info` is newer than the WebGPU types available here, and
					// older Chrome exposed the same data via `requestAdapterInfo()`.
					const probeable = adapter as unknown as {
						info?: Partial<AdapterInfo>;
						requestAdapterInfo?: () => Promise<Partial<AdapterInfo>>;
					};
					const info =
						probeable.info ??
						(probeable.requestAdapterInfo
							? await probeable.requestAdapterInfo()
							: {});
					out.adapter = {
						vendor: info.vendor ?? null,
						architecture: info.architecture ?? null,
						description: info.description ?? null,
					};
				}
			} catch (e) {
				out.error = String(e);
			}
			return out;
		}, { attempts: ADAPTER_ATTEMPTS, delayMs: ADAPTER_RETRY_MS });

		// Recorded so a Salad run shows which GPU actually served the tests.
		await testInfo.attach("webgpu-adapter.json", {
			body: JSON.stringify(probe, null, 2),
			contentType: "application/json",
		});

		expect(
			probe.hasNavigatorGpu,
			"navigator.gpu missing — is the page on a secure origin?",
		).toBe(true);
		expect(probe.adapter, `no adapter: ${probe.error ?? "requestAdapter returned null"}`).not.toBeNull();

		const software = probe.adapter ? isSoftwareAdapter(probe.adapter) : true;
		testInfo.annotations.push({
			type: "adapter",
			description: `${probe.adapter?.vendor ?? "unknown"}${software ? " (software fallback)" : " (hardware)"}`,
		});

		if (requireHardware) {
			expect(
				software,
				`REQUIRE_GPU_HARDWARE=1 but got a software adapter: ${JSON.stringify(probe.adapter)}`,
			).toBe(false);
		}
	});

	test("the GPU runs a compute pass end to end", async ({ page }) => {
		await gotoHarness(page);

		const result = await page.evaluate(async ({ attempts, delayMs }) => {
			if (!navigator.gpu) return { skipped: true as const };
			let adapter: GPUAdapter | null = null;
			for (let i = 0; i < attempts && !adapter; i++) {
				adapter = await navigator.gpu.requestAdapter();
				if (!adapter) await new Promise((r) => setTimeout(r, delayMs));
			}
			if (!adapter) return { skipped: true as const };
			const device = await adapter.requestDevice();

			// Doubles four numbers on the GPU: the smallest end-to-end proof that
			// shader compilation, dispatch and readback all work.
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
			return { skipped: false as const, out };
		}, { attempts: ADAPTER_ATTEMPTS, delayMs: ADAPTER_RETRY_MS });

		test.skip(result.skipped, "No WebGPU adapter available");
		expect(result.out).toEqual([2, 4, 6, 8]);
	});

	test("WebCodecs offers at least one usable video encoder", async ({
		page,
	}, testInfo) => {
		await gotoHarness(page);

		// Probed across two axes, because collapsing them makes the result
		// misleading. Measured in Playwright's headless Chromium, every codec here
		// (including H.264) reports supported under "no-preference" and
		// unsupported under "prefer-hardware" — so a single prefer-hardware probe
		// reads as "no encoders at all" on a software-only browser.
		// The export path only needs *some* encoder (ffmpeg.wasm is the last
		// resort), so that is the assertion; hardware support is reported.
		const matrix = await page.evaluate(async () => {
			if (!("VideoEncoder" in window)) return null;
			const codecs = [
				{ label: "h264", codec: "avc1.640028" },
				{ label: "vp9", codec: "vp09.00.10.08" },
				{ label: "vp8", codec: "vp8" },
				{ label: "av1", codec: "av01.0.04M.08" },
			];
			const modes: Array<"no-preference" | "prefer-hardware"> = [
				"no-preference",
				"prefer-hardware",
			];
			const results: Record<string, Record<string, boolean | string>> = {};
			for (const { label, codec } of codecs) {
				results[label] = {};
				for (const mode of modes) {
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
						// An unsupported codec string can reject outright rather than
						// resolving with supported:false.
						results[label][mode] = `error: ${String(e).slice(0, 80)}`;
					}
				}
			}
			return results;
		});

		test.skip(matrix === null, "WebCodecs VideoEncoder unavailable");

		await testInfo.attach("video-encoders.json", {
			body: JSON.stringify(matrix, null, 2),
			contentType: "application/json",
		});

		const anyMode = (mode: string) =>
			Object.entries(matrix ?? {})
				.filter(([, v]) => v[mode] === true)
				.map(([k]) => k);

		const software = anyMode("no-preference");
		const hardware = anyMode("prefer-hardware");
		testInfo.annotations.push({
			type: "encoders",
			description: `any: ${software.join(", ") || "none"} | hardware: ${
				hardware.join(", ") || "none"
			}`,
		});

		expect(
			software.length,
			`no usable video encoder in any mode; matrix: ${JSON.stringify(matrix)}`,
		).toBeGreaterThan(0);

		if (requireHardware) {
			expect(
				hardware.length,
				`REQUIRE_GPU_HARDWARE=1 but no hardware encoder; matrix: ${JSON.stringify(matrix)}`,
			).toBeGreaterThan(0);
		}
	});
});
