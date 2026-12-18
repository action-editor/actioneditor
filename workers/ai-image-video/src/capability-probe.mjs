/**
 * capability-probe.mjs — Chrome battery in a throwaway browser; Comfy only when idle.
 * Posts each feature to POST /api/fleet/probe. Returns { probeId } immediately
 * from the HTTP handler; this module runs the work.
 */

import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { config, chromeArgs, chromeLaunchEnv } from "./config.mjs";
import { runGpuSelfTest } from "../scripts/gpu-selftest.mjs";
import { bundleReady } from "./comfy-bundle-status.mjs";
import { comfyEnabled, comfyHasNode, runLockedWorkflow, startComfy, stopComfy } from "./comfy-runtime.mjs";
import { getGpuMode } from "./gpu-mode-state.mjs";
import { livestreamBinariesPresent } from "./livestream-state.mjs";
import { upscaleBinariesPresent } from "./upscale-binaries.mjs";

const PROBE_ORIGIN = "https://gpu-selftest.probe";
const BLANK_HTML =
	'<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';

const queuedFeatures = [];

/** Marks a failure the heartbeat's file check must not turn back into a pass. */
function provenFailure() {
	return { source: "probe", at: new Date().toISOString() };
}

function postFeature(_instanceId, _probeId, feature, status, extra = {}) {
	const { done: _done, ...rest } = extra;
	queuedFeatures.push({ feature, status, ...rest });
}

async function flushFeatures(instanceId, probeId, { done = false } = {}) {
	if (queuedFeatures.length === 0 && !done) return true;
	try {
		const res = await fetch(`${config.appBaseUrl}/api/fleet/probe`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${config.controlToken}`,
			},
			body: JSON.stringify({
				instanceId,
				probeId,
				features: queuedFeatures.splice(0, queuedFeatures.length),
				done,
			}),
		});
		return res.ok;
	} catch (e) {
		console.warn("[probe] batch post failed:", e?.message ?? e);
		return false;
	}
}

/**
 * The Blender mark alone, with no Chrome: a person's own CPU Space (studio-space-blender.md stage 4)
 * never runs the boot probe (its GPU gate is "not-applicable"), so it says at start whether its image
 * has Blender. Recorded only (done stays false): it changes nothing else about the machine.
 */
export async function postBlenderMark(instanceId = config.instanceId) {
	const blenderBin = existsSync("/opt/blender/blender");
	postFeature(instanceId, null, "comfy_set_cuboid", blenderBin ? "pass" : "fail", {
		detail: { blender: blenderBin, script: existsSync("/app/scripts/set-cuboid.py"), source: "boot" },
	});
	return flushFeatures(instanceId, randomUUID());
}

async function withProbePage(fn) {
	let browser;
	try {
		browser = await chromium.launch({
			headless: config.headless,
			args: chromeArgs(),
			env: chromeLaunchEnv(),
		});
		const page = await browser.newPage();
		await page.route(`${PROBE_ORIGIN}/**`, (route) =>
			route.fulfill({ status: 200, contentType: "text/html", body: BLANK_HTML }),
		);
		await page.goto(`${PROBE_ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 20_000 });
		return await fn(page);
	} finally {
		try {
			await browser?.close();
		} catch {
			try {
				browser?.process()?.kill("SIGKILL");
			} catch {
				// gone
			}
		}
	}
}

async function probeRenderExportNotBlack(page) {
	return page.evaluate(async () => {
		const canvas = document.createElement("canvas");
		canvas.width = 64;
		canvas.height = 64;
		const ctx = canvas.getContext("2d");
		ctx.fillStyle = "#e11d48";
		ctx.fillRect(0, 0, 64, 64);
		const pix = ctx.getImageData(8, 8, 1, 1).data;
		const notBlack = pix[0] > 80 && pix[1] < 80;
		let encoded = 0;
		if ("VideoEncoder" in window && "VideoFrame" in window) {
			try {
				const frame = new VideoFrame(canvas, { timestamp: 0 });
				await new Promise((resolve, reject) => {
					const enc = new VideoEncoder({
						output: (chunk) => {
							encoded += chunk.byteLength;
						},
						error: reject,
					});
					enc.configure({
						codec: "avc1.42001f",
						width: 64,
						height: 64,
						bitrate: 200_000,
						hardwareAcceleration: "prefer-software",
					});
					enc.encode(frame, { keyFrame: true });
					frame.close();
					enc.flush().then(() => {
						enc.close();
						resolve();
					}, reject);
				});
			} catch {
				// encoder optional; pixel check is the black-frame assertion
			}
		}
		return { notBlack, encoded, r: pix[0], g: pix[1], b: pix[2] };
	});
}

export async function runCapabilityProbe({ pool, comfy = false } = {}) {
	queuedFeatures.length = 0;
	const probeId = randomUUID();
	const instanceId = config.instanceId;
	const started = Date.now();

	// A self-test that throws (the budget ran out, Playwright is missing)
	// used to end the whole probe before anything posted, and worker_test
	// reported "accepted" with no rows ever arriving.
	let gpu;
	try {
		gpu = await runGpuSelfTest({
			requireHardware: process.env.REQUIRE_GPU_HARDWARE !== "0",
		});
	} catch (e) {
		gpu = {
			ok: false,
			failures: [e?.message ?? String(e)],
			details: { error: e?.message ?? String(e) },
			durationMs: Date.now() - started,
		};
	}
	await postFeature(
		instanceId,
		probeId,
		"webgpu_adapter",
		gpu.ok || gpu.details?.adapter ? "pass" : "fail",
		{ durationMs: gpu.durationMs, detail: gpu.details, missing: gpu.failures },
	);
	const f16 = gpu.details?.adapter?.shaderF16 === true;
	await postFeature(instanceId, probeId, "webgpu_f16", f16 ? "pass" : "fail", {
		detail: { shaderF16: f16 },
	});
	const h264 = gpu.details?.encoders?.h264?.["no-preference"] === true;
	await postFeature(instanceId, probeId, "webcodecs_h264", h264 ? "pass" : "fail", {
		detail: { encoders: gpu.details?.encoders },
	});

	try {
		const render = await withProbePage((page) => probeRenderExportNotBlack(page));
		await postFeature(
			instanceId,
			probeId,
			"render_export",
			render.notBlack ? "pass" : "fail",
			{
				durationMs: Date.now() - started,
				detail: render,
			},
		);
		await postFeature(
			instanceId,
			probeId,
			"hw_decode_safe",
			config.hwDecode && render.notBlack ? "pass" : "fail",
			{ detail: { hwDecode: config.hwDecode, angle: config.angleBackend } },
		);
	} catch (e) {
		await postFeature(instanceId, probeId, "render_export", "fail", {
			detail: { error: e?.message ?? String(e) },
		});
	}

	const streamOk = livestreamBinariesPresent();
	await postFeature(instanceId, probeId, "livestream", streamOk ? "pass" : "fail", {
		detail: { mediamtx: streamOk, path: "/opt/mediamtx/mediamtx" },
	});

	const upscaleOk = upscaleBinariesPresent();
	await postFeature(instanceId, probeId, "comfy_upscale", upscaleOk ? "pass" : "fail", {
		detail: {
			bin: "/opt/realesrgan/realesrgan-ncnn-vulkan",
			note: "Real-ESRGAN ncnn; baked on INCLUDE_COMFY=1, not a first-boot 14B bundle",
		},
	});
	// The Chrome battery lands even if the Comfy stage below dies.
	await flushFeatures(instanceId, probeId);

	if (comfy && comfyEnabled() && getGpuMode() !== "chrome" && pool?.size?.() === 0) {
		try {
			const up = await startComfy();
			if (up) {
				try {
					await runLockedWorkflow({
						name: "txt2img",
						inputs: { prompt: "a red cube on a table", steps: 8 },
					});
					await postFeature(instanceId, probeId, "comfy_txt2img", "pass");
				} catch (e) {
					await postFeature(instanceId, probeId, "comfy_txt2img", "fail", {
						detail: { error: e?.message ?? String(e) },
					});
				}
				try {
					const editDisk = bundleReady("flux2-klein");
					if (editDisk) {
						await postFeature(instanceId, probeId, "comfy_image_edit", "pass", {
							detail: {
								weights: true,
								note: "FLUX.2 klein 4B + Qwen3 4B encoder + FLUX.2 VAE on disk",
							},
						});
					} else {
						await postFeature(instanceId, probeId, "comfy_image_edit", "unknown", {
							detail: {
								weights: false,
								note: "flux2-klein bundle not on disk yet",
							},
						});
					}
				} catch (e) {
					await postFeature(instanceId, probeId, "comfy_image_edit", "fail", {
						detail: { error: e?.message ?? String(e) },
					});
				}
				try {
					const hasLocked = await comfyHasNode("TrellisProductMesh");
					const trellisDisk = bundleReady("trellis");
					if (hasLocked && trellisDisk) {
						await postFeature(instanceId, probeId, "comfy_trellis", "pass", {
							detail: {
								node: true,
								weights: true,
								note: "TRELLIS packshot node and weights on disk",
							},
						});
					} else if (hasLocked) {
						await postFeature(instanceId, probeId, "comfy_trellis", "unknown", {
							detail: {
								node: true,
								weights: false,
								note: "TrellisProductMesh present; trellis bundle not on disk yet",
							},
						});
					} else if (trellisDisk) {
						await postFeature(instanceId, probeId, "comfy_trellis", "fail", {
							detail: {
								...provenFailure(),
								node: false,
								weights: true,
								note: "weights on disk but TrellisProductMesh did not import",
							},
						});
					} else {
						await postFeature(instanceId, probeId, "comfy_trellis", "unknown", {
							detail: {
								node: false,
								weights: false,
								note: "trellis bundle not on disk yet",
							},
						});
					}
				} catch (e) {
					await postFeature(instanceId, probeId, "comfy_trellis", "fail", {
						detail: { error: e?.message ?? String(e) },
					});
				}
				try {
					const hasWan = await comfyHasNode("WanVideoModelLoader");
					const hasLocked = await comfyHasNode("ImageToVideo");
					const wanDisk = bundleReady("wan-i2v-14b");
					if (hasWan && hasLocked && wanDisk) {
						await postFeature(instanceId, probeId, "comfy_i2v", "pass", {
							detail: {
								wan: true,
								weights: true,
								note: "Wan 2.2 I2V 14B nodes and weights on disk",
							},
						});
					} else if (hasWan && hasLocked) {
						await postFeature(instanceId, probeId, "comfy_i2v", "unknown", {
							detail: {
								wan: true,
								weights: false,
								note: "nodes present; Wan 2.2 I2V 14B weights not on disk yet",
							},
						});
					} else {
						await postFeature(instanceId, probeId, "comfy_i2v", "fail", {
							detail: {
								...(wanDisk ? provenFailure() : {}),
								wan: hasWan,
								imageToVideo: hasLocked,
								weights: wanDisk,
							},
						});
					}
				} catch (e) {
					await postFeature(instanceId, probeId, "comfy_i2v", "fail", {
						detail: { error: e?.message ?? String(e) },
					});
				}
				try {
					// Native Comfy nodes, not Kijai's wrapper — a box can have the
					// I2V path fully working and still not be able to run S2V.
					const hasSound = await comfyHasNode("WanSoundImageToVideo");
					const hasEncoder = await comfyHasNode("AudioEncoderLoader");
					const hasLocked = await comfyHasNode("SpeechToVideo");
					const s2vDisk = bundleReady("wan-s2v-14b");
					const nodes = hasSound && hasEncoder && hasLocked;
					if (nodes && s2vDisk) {
						await postFeature(instanceId, probeId, "comfy_s2v", "pass", {
							detail: {
								weights: true,
								note: "Wan 2.2 S2V 14B nodes and weights on disk",
							},
						});
					} else if (nodes) {
						await postFeature(instanceId, probeId, "comfy_s2v", "unknown", {
							detail: {
								weights: false,
								note: "nodes present; Wan 2.2 S2V 14B weights not on disk yet",
							},
						});
					} else {
						await postFeature(instanceId, probeId, "comfy_s2v", "fail", {
							detail: {
								...(s2vDisk ? provenFailure() : {}),
								wanSoundImageToVideo: hasSound,
								audioEncoderLoader: hasEncoder,
								speechToVideo: hasLocked,
								weights: s2vDisk,
							},
						});
					}
				} catch (e) {
					await postFeature(instanceId, probeId, "comfy_s2v", "fail", {
						detail: { error: e?.message ?? String(e) },
					});
				}
				await stopComfy();
			} else {
				await postFeature(instanceId, probeId, "comfy_txt2img", "unknown", {
					detail: { error: "comfy not installed" },
				});
			}
		} catch (e) {
			await postFeature(instanceId, probeId, "comfy_txt2img", "fail", {
				detail: { error: e?.message ?? String(e) },
			});
			try {
				await stopComfy();
			} catch {
				// ignore
			}
		}
	}

	const blenderBin = existsSync("/opt/blender/blender");
	await postFeature(instanceId, probeId, "comfy_set_cuboid", blenderBin ? "pass" : "fail", {
		detail: { blender: blenderBin, script: existsSync("/app/scripts/set-cuboid.py") },
	});

	postFeature(instanceId, probeId, "webgpu_adapter", gpu.ok ? "pass" : "fail", {
		durationMs: Date.now() - started,
	});
	// `posted`: the server took the last batch, so the box's own run after boot
	// (boot-probe.mjs) knows to try again when it did not.
	const posted = await flushFeatures(instanceId, probeId, { done: true });

	return { probeId, durationMs: Date.now() - started, posted };
}
