/**
 * spike-webgpu.mjs — Validate the risky bits on a single Salad GPU node BEFORE
 * committing to the full build-out (plan Part 4 / phase 1).
 *
 * It answers three questions:
 *   1. Does headless Chrome expose WebGPU with a real (non-software) adapter?
 *   2. Is WebCodecs VideoEncoder available, and is hardware accel likely?
 *   3. Can we run one end-to-end generate render via the authorized /worker page
 *      and how long does the encode take (HW vs ffmpeg.wasm fallback)?
 *
 * Usage (on the GPU node / in the container):
 *   WORKER_APP_BASE_URL=https://your-app \
 *   WORKER_TOKEN_SECRET=... \
 *   SPIKE_USER_ID=<internal-user-id> \
 *   [SPIKE_PIPELINE_ID=<pipeline-id>] \
 *   node scripts/spike-webgpu.mjs
 *
 * Run once with WORKER_GPU=1 (default) and once with WORKER_GPU=0 to compare.
 */

import { chromium } from "playwright";
import { config, chromeArgs, chromeLaunchEnv } from "../src/config.mjs";
import { buildAuthorizeUrl } from "../src/worker-token.mjs";
import { chromeIgnoreHttpsErrors } from "../src/box-guards.mjs";

const userId = process.env.SPIKE_USER_ID || config.defaultUserId;
const pipelineId = process.env.SPIKE_PIPELINE_ID || null;

function log(section, data) {
	console.log(`\n=== ${section} ===`);
	console.log(JSON.stringify(data, null, 2));
}

async function main() {
	if (!config.appBaseUrl) throw new Error("WORKER_APP_BASE_URL required");
	if (!userId) throw new Error("SPIKE_USER_ID (or WORKER_DEFAULT_USER_ID) required");

	console.log("[spike] launching chromium", { gpuEnabled: config.gpuEnabled });
	const context = await chromium.launchPersistentContext("/tmp/spike-profile", {
		headless: config.headless,
		args: chromeArgs(),
		env: chromeLaunchEnv(),
		viewport: { width: 1280, height: 720 },
		// Only for a loopback app (src/box-guards.mjs).
		ignoreHTTPSErrors: chromeIgnoreHttpsErrors(config.appBaseUrl),
	});
	const page = context.pages()[0] ?? (await context.newPage());
	page.on("console", (m) => console.log(`[page:${m.type()}]`, m.text()));

	// 1 + 2: capability probe on a blank — but *secure* — page.
	//
	// It must not be about:blank: that is not a secure context, and WebGPU is
	// gated on one, so `navigator.gpu` is absent there even on a healthy GPU node.
	// Probing about:blank reports webgpu:false unconditionally. Serving a blank
	// document from an intercepted https origin keeps the probe isolated from the
	// app while giving it a secure context.
	await page.route("https://spike.probe/**", (route) =>
		route.fulfill({
			status: 200,
			contentType: "text/html",
			body: "<!doctype html><html><head><meta charset=\"utf-8\"></head><body></body></html>",
		}),
	);
	await page.goto("https://spike.probe/", { waitUntil: "domcontentloaded" });
	const caps = await page.evaluate(async () => {
		const out = { webgpu: false, adapter: null, webcodecs: false, encoderConfig: null };
		try {
			if (navigator.gpu) {
				const adapter = await navigator.gpu.requestAdapter();
				out.webgpu = !!adapter;
				if (adapter) {
					const info = adapter.info || (adapter.requestAdapterInfo
						? await adapter.requestAdapterInfo()
						: {});
					out.adapter = {
						vendor: info.vendor ?? null,
						architecture: info.architecture ?? null,
						description: info.description ?? null,
					};
				}
			}
		} catch (e) {
			out.adapterError = String(e);
		}
		try {
			if ("VideoEncoder" in window) {
				out.webcodecs = true;
				const support = await window.VideoEncoder.isConfigSupported({
					codec: "avc1.640028",
					width: 1080,
					height: 1920,
					bitrate: 6_000_000,
					framerate: 30,
					hardwareAcceleration: "prefer-hardware",
				});
				out.encoderConfig = {
					supported: support.supported,
					hardwareAcceleration: support.config?.hardwareAcceleration ?? null,
				};
			}
		} catch (e) {
			out.encoderError = String(e);
		}
		return out;
	});
	log("capabilities", caps);

	// 3: end-to-end render via the authorized worker page.
	const authorizeUrl = buildAuthorizeUrl({ userId, pipelineId });
	await page.goto(authorizeUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
	await page.waitForFunction(() => window.__workerReady === true, null, { timeout: config.readyTimeoutMs });
	await page.waitForFunction(() => window.__workerBridgeReady === true, null, {
		timeout: config.bridgeTimeoutMs,
	});
	log("worker", { ready: true });

	// Warm + time a TTS + LLM round-trip (cheap sanity that engines load on GPU).
	const t0 = Date.now();
	const tts = await page.evaluate(() => window.__worker.tts("Salad worker spike test."));
	log("tts", { ms: Date.now() - t0, audioBytesB64: tts.audioBase64.length, duration: tts.duration });

	const t1 = Date.now();
	const llm = await page.evaluate(() =>
		window.__worker.llm("Say hello in five words.", { maxTokens: 32 }),
	);
	log("llm", { ms: Date.now() - t1, text: llm.text?.slice(0, 120) });

	// Feed TTS audio back through STT to warm Whisper.
	const t2 = Date.now();
	const stt = await page.evaluate(
		(a) => window.__worker.stt({ audioBase64: a.audioBase64, mime: a.mime }),
		tts,
	);
	log("stt", { ms: Date.now() - t2, words: stt.words?.length ?? 0 });

	if (pipelineId) {
		console.log("\n[spike] Running a generate_run render (this can take minutes)…");
		const t3 = Date.now();
		try {
			const render = await page.evaluate(
				(a) => window.__worker.runTool("generate_run", { pipelineId: a.pipelineId, mode: "one" }),
				{ pipelineId },
			);
			log("generate_run", { ms: Date.now() - t3, result: render });
		} catch (e) {
			log("generate_run_error", { ms: Date.now() - t3, error: String(e) });
		}
	} else {
		console.log("\n[spike] Set SPIKE_PIPELINE_ID to also time a full generate_run render.");
	}

	await context.close();
	console.log("\n[spike] done. Compare WORKER_GPU=1 vs WORKER_GPU=0 encode times.");
}

main().catch((e) => {
	console.error("[spike] failed:", e);
	process.exit(1);
});
