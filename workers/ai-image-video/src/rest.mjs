/**
 * rest.mjs — HTTP surface for the headless worker.
 *
 *   GET  /healthz                     liveness
 *   GET  /readyz                      readiness (browser reachable + GPU verified
 *                                     when WORKER_GPU=1)
 *   POST /control/wake               (control token) the site sent a job, or sees
 *                                    whether it reaches this box: answer
 *                                    `received: true` now, then ask for work
 *   POST /control/ensure-worker       (control token) spin up a user's context
 *                                     for the relay-drain fallback path
 *   POST /control/recycle            (control token) close idle Chrome; `{ force: true }`
 *                                    drops leftover tabs with sticky activeJobs
 *   POST /control/selftest           (control token) `{ kind: txt2img|image_edit|i2v|t2v }`
 *   POST /control/llm                (control token) `{ enabled: boolean }` pin Qwen / llama-server
 *   POST /control/llm/complete       (control token) smoke prompt → timings / images / tools
 *   POST /control/llm/agent          (control token) allowlisted tool loop
 *   POST /control/qc                 (control token) FFmpeg + the nudity check + optional Qwen layout
 *   POST /control/compare            (control token) face keep/discard
 *   POST /control/vision-index       (control token) FFmpeg stills + face/DINO/YOLOS
 *   POST /control/nudenet            (control token) gate one still (no PUT)
 *   POST /control/reload-pages       (control token) page.reload() on /worker contexts
 *   POST /control/stream/rtmp        (control token) `{ url, key }` runtime outbound dest
 *   POST /control/prefetch            (control token) pull/retry a closed bundle
 *   POST /control/comfy-install       (control token) retry first-boot Comfy install
 *   POST /control/comfy-env           (control token) read/set the allowlisted Comfy
 *                                     start env (WORKER_WAN_ATTENTION) without a re-rent
 *   GET/POST /control/comfy-deps      (control token) report/repair the soft-failing
 *                                     pip deps a box rented before they were added lacks
 *   POST /control/gpu-selftest        (control token) verify WebGPU + WebCodecs
 *                                     on this node; 503 when a check fails
 *   GET  /control/gpu-diag            (control token) host-level GPU facts, for when
 *                                     the self-test reports a software adapter
 *   POST /v1/tts | /stt | /llm | /svg (REST key) raw AI via window.__worker.*
 *   POST /v1/render                   (REST key) full video via template_render_video
 *   POST /v1/tool/:name               (REST key) any registered relay tool
 *
 * Direct /v1 calls run inside an authorized /worker page (per user), reusing the
 * exact in-browser engines. `userId` defaults to WORKER_DEFAULT_USER_ID.
 */

import { createReadStream, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { safeTokenEqual, safeTokenIn } from "./box-guards.mjs";
import { join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import express from "express";
import { config } from "./config.mjs";
import { gpuGateAllowsTraffic, gpuGateStatus } from "./gpu-gate.mjs";
import { browserEditorReady } from "./browser-editor-ready.mjs";
import { getImagePayloadStatus } from "./image-payload.mjs";
import { nvidiaGlStatus } from "./nvidia-gl-install.mjs";
import { getGpuMode, switchToIdle, switchToLlm } from "./gpu-mode-state.mjs";
import {
	chromeOpenFailure,
	noteChromeOpenFailure,
	noteChromeOpenSuccess,
} from "./chrome-open-error.mjs";
import {
	completeLlm,
	isLlmPinned,
	llmAlive,
	llmBinariesPresent,
	llmStatus,
	llmVisionReady,
	llmWeightsPresent,
	runLlmAgent,
	setLlmWanted,
} from "./llm-runtime.mjs";
import { runQcOnVideo } from "./qc-job.mjs";
import { nudenetReady } from "./nudenet.mjs";
import { gateGeneratedBatch, gateGeneratedStill } from "./gate-still.mjs";
import { runVisionIndex } from "./vision-index.mjs";
import { comfyAlive } from "./comfy-runtime.mjs";
import { modelsDiskStat } from "./comfy-bundle-status.mjs";
import { getComfyPrefetchStatus, prioritizePrefetch, startComfyPrefetch } from "./comfy-prefetch.mjs";
import {
	boxCloneStatus,
	ensureSshd,
	getComfyInstallStatus,
	retryComfyInstall,
} from "./comfy-install.mjs";
import { getLivestreamMode, livestreamBinariesPresent } from "./livestream-state.mjs";
import { upscaleBinariesPresent } from "./upscale-binaries.mjs";
import { editorGpuPass } from "./own-cloud.mjs";
import { translateOnBox, translateRequest } from "./translate-box.mjs";
import {
	captionsLive,
	seekStream,
	setIdlePath,
	setTemplate,
	skipCurrent,
	speakCancel,
	speakLive,
	speakMarkReady,
	speakMarkRendering,
	speakQueueStatus,
	setStreamRtmp,
	startStream,
	stopStream,
	streamStatus,
	syncPlaylist,
} from "./stream-runtime.mjs";

function bearer(req) {
	const h = req.headers.authorization || "";
	const m = h.match(/^Bearer\s+(.+)$/i);
	return m ? m[1] : null;
}

function requireControl(req, res, next) {
	if (!config.controlToken || !safeTokenEqual(bearer(req), config.controlToken)) {
		return res.status(401).json({ error: "unauthorized" });
	}
	next();
}

function requireRestKey(req, res, next) {
	const key = bearer(req);
	// Fleet already stores this box's control token. /v1/llm is how the
	// extension planner and fleet schedules reach in-Chrome Qwen 3.5 9B.
	// Constant-time on both (src/box-guards.mjs); a match on either opens the route.
	const control = safeTokenEqual(key, config.controlToken);
	const restKey = safeTokenIn(key, config.restApiKeys);
	if (!key || !(control || restKey)) {
		return res.status(401).json({ error: "unauthorized" });
	}
	next();
}

function resolveUser(body) {
	const userId = body?.userId || config.defaultUserId;
	if (!userId) {
		const err = new Error("userId is required (or set WORKER_DEFAULT_USER_ID)");
		err.status = 400;
		throw err;
	}
	return userId;
}

const asyncH = (fn) => (req, res) =>
	Promise.resolve(fn(req, res)).catch((e) => {
		const status = e?.status ?? 500;
		console.error(`[rest] ${req.method} ${req.path} failed:`, e?.message ?? e);
		res.status(status).json({ error: e?.message ?? "internal_error" });
	});

/** Kokoro or Chatterbox on the command line. Does not start Chrome. */
async function synthCliTts({ text, voiceId, referenceAudioUrl }) {
	const dir = await mkdtemp(join(tmpdir(), "clore-tts-"));
	const out = join(dir, "out.wav");
	let ref = "";
	try {
		if (typeof referenceAudioUrl === "string" && /^https?:\/\//i.test(referenceAudioUrl)) {
			const res = await fetch(referenceAudioUrl, { signal: AbortSignal.timeout(60_000) });
			if (res.ok) {
				ref = join(dir, "ref");
				await writeFile(ref, Buffer.from(await res.arrayBuffer()));
			}
		}
		const script = join(process.cwd(), "scripts", "tts-synth.py");
		const args = [
			script,
			"--text",
			String(text),
			"--voice",
			String(voiceId || "af_heart"),
			"--out",
			out,
		];
		if (ref) args.push("--ref-audio", ref);
		const code = await new Promise((resolveCode) => {
			const child = spawn("python3", args, {
				stdio: "ignore",
				env: { ...process.env, CHATTERBOX_DEVICE: "cpu" },
			});
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolveCode(1);
			}, ref ? 10 * 60_000 : 120_000);
			child.on("exit", (c) => {
				clearTimeout(timer);
				resolveCode(c ?? 1);
			});
			child.on("error", () => {
				clearTimeout(timer);
				resolveCode(1);
			});
		});
		if (code !== 0 || !existsSync(out)) return null;
		const wav = await readFile(out);
		if (wav.byteLength < 44) return null;
		return {
			audioBase64: Buffer.from(wav).toString("base64"),
			mime: "audio/wav",
			duration: 0,
		};
	} catch {
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** What POST /control/wake runs: the controller's claim loop, set with onControlWake. */
let controlWake = null;

/** The controller hands its claim loop's wake here (controller.mjs). */
export function onControlWake(fn) {
	controlWake = typeof fn === "function" ? fn : null;
}

export function createRestApp(pool) {
	const app = express();
	app.use(express.json({ limit: "64mb" }));

	// Liveness: process is up. Keep this cheap and always-200 while the event
	// loop runs — the watchdog handles hard restarts via process.exit(1).
	app.get("/healthz", (_req, res) => res.json({ ok: true }));
	// Files bigger than Playwright's path-fulfill limit (Chatterbox speech
	// encoder, 591MB). Chrome follows a 307 to this URL. Weights are public.
	app.get(/^\/baked-models\/(.+)$/, async (req, res) => {
		const root = resolve(process.env.HF_MODELS_DIR || "/opt/models");
		let rel = "";
		try {
			rel = decodeURIComponent(req.params[0] || "");
		} catch {
			return res.status(400).end();
		}
		const file = resolve(root, rel);
		if (file !== root && !file.startsWith(root + sep)) return res.status(400).end();
		let info;
		try {
			info = await stat(file);
		} catch {
			return res.status(404).end();
		}
		if (!info.isFile()) return res.status(404).end();
		const headers = {
			"access-control-allow-origin": "*",
			"access-control-allow-private-network": "true",
			"accept-ranges": "bytes",
			"content-type": "application/octet-stream",
			"cache-control": "public, max-age=31536000, immutable",
		};
		const range = String(req.headers.range || "");
		const match = /^bytes=(\d*)-(\d*)$/.exec(range);
		if (match && (match[1] || match[2])) {
			const start = match[1] ? Number(match[1]) : 0;
			const end = match[2] ? Number(match[2]) : info.size - 1;
			if (start > end || end >= info.size) return res.status(416).end();
			res.status(206);
			res.set({
				...headers,
				"content-range": `bytes ${start}-${end}/${info.size}`,
				"content-length": String(end - start + 1),
			});
			createReadStream(file, { start, end }).pipe(res);
			return;
		}
		res.set({ ...headers, "content-length": String(info.size) });
		createReadStream(file).pipe(res);
	});
	// Readiness: reflect real browser health so Salad pulls a wedged instance out
	// of rotation (and restarts it) instead of routing jobs into a hung Chrome.
	// A GPU instance also has to have proved its GPU (see gpu-gate.mjs): every
	// generative feature degrades to a non-GPU fallback rather than failing, so an
	// unready-until-verified node is the only way that surfaces.
	app.get("/readyz", (_req, res) => {
		const gpu = gpuGateStatus();
		const mode = getGpuMode();
		const chromeOpen = chromeOpenFailure();
		let ready = false;
		if (config.browserEditor || config.browserEditorVision) {
			// Stay 503 until the GPU, the weights of this box's tier, and the
			// group env (including the /v1/llm key) are all present. Salad
			// replaces a replica that never becomes ready; Clore keeps the box
			// while the payload loads.
			const gate = gpuGateStatus();
			const check = browserEditorReady({
				family: config.family,
				tier: config.llmTier,
				gpuPass: gpuGateAllowsTraffic() && editorGpuPass(gate.status),
			});
			ready = check.ok;
			res.status(ready ? 200 : 503).json({
				ready,
				...(check.problems.length ? { problems: check.problems } : {}),
				gpuMode: mode,
				contexts: pool.size(),
				...(chromeOpen ? { chromeOpen } : {}),
				imageTag: config.imageTag || null,
				family: config.family || null,
				tier: config.llmTier || null,
				appVersion: config.appVersion || null,
				instanceId: config.instanceId,
				comfyInstall: getComfyInstallStatus(),
				comfyPrefetch: getComfyPrefetchStatus(),
				// Where the after-boot weight loader is (retrying, ready) and
				// whether the NVIDIA userspace is staged, so a 503 says why.
				payload: getImagePayloadStatus(),
				vulkan: nvidiaGlStatus(),
				livestream: {
					binaries: livestreamBinariesPresent(),
					enabled: config.livestreamEnabled,
					mode: getLivestreamMode(),
				},
				upscale: { binaries: upscaleBinariesPresent() },
				gpu: {
					status: gate.status,
					...(gate.servingDegraded ? { servingDegraded: true } : {}),
					...(gate.failures.length > 0 ? { failures: gate.failures } : {}),
				},
			});
			return;
		}
		if (mode === "comfy") {
			ready = comfyAlive();
		} else if (mode === "idle") {
			ready = true;
		} else {
			ready = pool.isHealthy() && gpuGateAllowsTraffic();
		}
		res.status(ready ? 200 : 503).json({
			ready,
			gpuMode: mode,
			contexts: pool.size(),
			...(chromeOpen ? { chromeOpen } : {}),
			imageTag: config.imageTag || null,
			family: config.family || null,
			appVersion: config.appVersion || null,
			instanceId: config.instanceId,
			comfyInstall: getComfyInstallStatus(),
			comfyPrefetch: getComfyPrefetchStatus(),
			livestream: {
				binaries: livestreamBinariesPresent(),
				enabled: config.livestreamEnabled,
				mode: getLivestreamMode(),
			},
			upscale: { binaries: upscaleBinariesPresent() },
			gpu: {
				status: gpu.status,
				...(gpu.servingDegraded ? { servingDegraded: true } : {}),
				...(gpu.failures.length > 0 ? { failures: gpu.failures } : {}),
			},
		});
	});

	// ── Control: the site sent a job (lib/fleet/job-offer.ts) ────────────────
	// Answer at once; the claim that follows is what tells the site the job is ours.
	// The call also ends a time in which the box asks for nothing (wake-cadence.mjs).
	app.post("/control/wake", requireControl, (_req, res) => {
		controlWake?.();
		res.json({ received: true, instanceId: config.instanceId, gpuMode: getGpuMode() });
	});

	// ── Control: relay-drain fallback trigger (from the app backend) ──────────
	app.post(
		"/control/ensure-worker",
		requireControl,
		asyncH(async (req, res) => {
		if (getGpuMode() === "comfy") {
			return res.status(409).json({ error: "gpuMode=comfy; will not start Chrome" });
		}
		if (getGpuMode() === "llm" && req.body?.gpuChrome === true) {
			return res.status(409).json({ error: "gpuMode=llm; WebGPU Chrome refused" });
		}
		if (getLivestreamMode() === "live") {
			return res.status(409).json({
				error: "livestreamMode=live; compositor holds Chrome",
			});
		}
			const userId = resolveUser(req.body);
			const authorizeUrl = req.body?.authorizeUrl;
			if (!authorizeUrl) {
				return res.status(400).json({
					error: "authorizeUrl is required (app-minted); this container cannot mint tokens",
				});
			}
			const already = pool.has(userId);
			void pool
				.ensure({
					userId,
					authorizeUrl,
					pipelineId: req.body?.pipelineId ?? null,
				})
				.then(() => noteChromeOpenSuccess())
				.catch(async (e) => {
					console.warn(`[control] ensure ${userId} failed:`, e?.message ?? e);
					noteChromeOpenFailure(e?.message ?? e, userId);
					if (
						pool.size() === 0 &&
						getGpuMode() === "chrome" &&
						getLivestreamMode() === "off" &&
						!config.keepChrome
					) {
						await switchToIdle(pool).catch(() => {});
					}
				});
			res.json({ ok: true, userId, queued: !already, contexts: pool.size() });
		}),
	);

	app.post(
		"/control/render-public-page",
		requireControl,
		asyncH(async (req, res) => {
			const url = typeof req.body?.url === "string" ? req.body.url : "";
			if (!url) return res.status(400).json({ error: "url is required" });
			const { renderPublicPage } = await import("./render-public-page.mjs");
			try {
				const html = await renderPublicPage(url);
				res.json({ ok: true, html });
			} catch (e) {
				const status = e?.statusCode || 422;
				res.status(status).json({ error: e?.message || String(e) });
			}
		}),
	);

	app.post(
		"/control/recycle",
		requireControl,
		asyncH(async (req, res) => {
			const force = req.body?.force === true;
			if (getLivestreamMode() === "live") {
				return res.status(409).json({
					ok: false,
					error: "livestreamMode=live",
					force,
					contexts: pool.size(),
				});
			}
			if (getGpuMode() === "comfy") {
				return res.json({
					ok: true,
					noop: true,
					reason: "gpuMode=comfy",
					force,
					contexts: pool.size(),
				});
			}
			if (isLlmPinned() || getGpuMode() === "llm") {
				return res.status(409).json({
					ok: false,
					error: "gpuMode=llm",
					force,
					contexts: pool.size(),
				});
			}
			await pool.closeIdle({ force });
			if (pool.size() === 0 && getGpuMode() !== "idle") {
				await switchToIdle(pool);
			}
			res.json({
				ok: true,
				force,
				contexts: pool.size(),
				gpuMode: getGpuMode(),
			});
		}),
	);

	app.post(
		"/control/prefetch",
		requireControl,
		asyncH(async (req, res) => {
			const bundle = String(req.body?.bundle ?? "").trim();
			if (!bundle) {
				return res.status(400).json({ error: "bundle is required" });
			}
			res.json(prioritizePrefetch(bundle));
		}),
	);

	app.post(
		"/control/comfy-install",
		requireControl,
		asyncH(async (_req, res) => {
			const comfyInstall = await retryComfyInstall();
			startComfyPrefetch();
			res.json({
				ok: true,
				comfyInstall,
				comfyPrefetch: getComfyPrefetchStatus(),
			});
		}),
	);

	app.post(
		"/control/translate",
		requireControl,
		asyncH(async (req, res) => {
			const input = translateRequest(req.body);
			if (!input) return res.status(400).json({ error: "text, source, and target are required" });
			try {
				// The app's browser translation models; an image from before them keeps Argos until rebuilt.
				const out = await translateOnBox(input, { legacyScript: join(process.cwd(), "scripts", "translate-script.py") });
				res.json({ text: out.text, source: input.source, target: input.target });
			} catch (err) {
				res.status(503).json({ error: (err instanceof Error ? err.message : String(err)).slice(0, 240) || "This machine cannot translate yet." });
			}
		}),
	);

	app.post(
		"/control/sshd",
		requireControl,
		asyncH(async (_req, res) => {
			const sshd = await ensureSshd();
			res.json({ ok: sshd.ok === true, sshd });
		}),
	);

	app.get(
		"/control/box-stat",
		requireControl,
		asyncH(async (_req, res) => {
			res.json({
				ok: true,
				comfyInstall: getComfyInstallStatus(),
				clones: boxCloneStatus(),
				disk: await modelsDiskStat(),
				sshd: {
					binary: existsSync("/usr/sbin/sshd"),
				},
			});
		}),
	);

	// Attention mode is read once, when Comfy loads Wan, so an A/B used to mean
	// renting a second box. Stop Comfy after storing it and the next job starts
	// a process that picks it up.
	const comfyEnvHandler = asyncH(async (req, res) => {
		const {
			activeWanAttention,
			comfyBusy,
			readComfyEnvOverrides,
			stopComfy,
			writeComfyEnvOverrides,
		} = await import("./comfy-runtime.mjs");
		// An absent body parses to {}, so "did the caller name a key" is the only
		// safe read/write signal — a bare probe must not bounce Comfy.
		const patch =
			req.body && typeof req.body === "object" && !Array.isArray(req.body)
				? req.body
				: {};
		if (Object.keys(patch).length === 0) {
			return res.json({
				ok: true,
				env: readComfyEnvOverrides(),
				attention: activeWanAttention(),
			});
		}
		if (comfyBusy()) {
			return res.status(409).json({ error: "comfy is busy" });
		}
		let env;
		try {
			env = writeComfyEnvOverrides(patch);
		} catch (e) {
			return res.status(400).json({ error: e?.message ?? String(e) });
		}
		await stopComfy().catch(() => {});
		res.json({ ok: true, env, attention: activeWanAttention(), restarted: true });
	});

	// GET so a readiness probe cannot be a write no matter how the body parses.
	app.get("/control/comfy-env", requireControl, comfyEnvHandler);
	app.post("/control/comfy-env", requireControl, comfyEnvHandler);

	// install-comfy.sh runs once at first boot, so a box rented before a package
	// was added to it never gets that package — and these two fail soft, which
	// makes the box look fine while it quietly produces worse output.
	app.get(
		"/control/comfy-deps",
		requireControl,
		asyncH(async (_req, res) => {
			const { depStatus } = await import("./comfy-deps-repair.mjs");
			res.json({ ok: true, deps: await depStatus() });
		}),
	);

	app.post(
		"/control/comfy-deps",
		requireControl,
		asyncH(async (req, res) => {
			const { repairComfyDeps } = await import("./comfy-deps-repair.mjs");
			const { comfyBusy } = await import("./comfy-runtime.mjs");
			if (comfyBusy()) {
				return res.status(409).json({ error: "comfy is busy" });
			}
			const groups = Array.isArray(req.body?.groups)
				? req.body.groups.map((g) => String(g))
				: [];
			try {
				res.json(await repairComfyDeps(groups));
			} catch (e) {
				res.status(400).json({ error: e?.message ?? String(e) });
			}
		}),
	);

	app.post(
		"/control/capability-probe",
		requireControl,
		asyncH(async (req, res) => {
			const { runCapabilityProbe } = await import("./capability-probe.mjs");
			const probeId = crypto.randomUUID();
			void runCapabilityProbe({
				pool,
				comfy: req.body?.comfy === true,
			}).catch((e) => console.warn("[probe] failed:", e?.message ?? e));
			res.json({ probeId, accepted: true });
		}),
	);

	app.post(
		"/control/selftest",
		requireControl,
		asyncH(async (req, res) => {
			if (getLivestreamMode() === "live") {
				return res.status(409).json({ error: "livestreamMode=live" });
			}
			const kind = String(req.body?.kind ?? "").trim();
			const { runSelftest, SELFTEST_KINDS, assertSelftestCanStart } =
				await import("./selftest.mjs");
			if (!SELFTEST_KINDS.includes(kind)) {
				return res.status(400).json({
					error: `kind must be one of ${SELFTEST_KINDS.join(", ")}`,
				});
			}
			try {
				assertSelftestCanStart(kind, pool);
			} catch (e) {
				return res.status(e?.status ?? 400).json({ error: e?.message ?? String(e) });
			}
			const probeId = crypto.randomUUID();
			res.json({ probeId, accepted: true, kind, status: "accepted" });
			void runSelftest({ kind, pool, probeId }).catch((e) =>
				console.warn("[selftest] failed:", e?.message ?? e),
			);
		}),
	);

	app.post(
		"/control/reload-pages",
		requireControl,
		asyncH(async (req, res) => {
			if (getLivestreamMode() === "live") {
				return res.status(409).json({ error: "livestreamMode=live" });
			}
			if (isLlmPinned() || getGpuMode() === "llm") {
				return res.status(409).json({ error: "gpuMode=llm" });
			}
			const force = req.body?.force === true;
			const out = await pool.reloadPages({ force });
			res.json(out);
		}),
	);

	// ── Control: GPU self-test ────────────────────────────────────────────────
	// Lets CI get real GPU coverage: GitHub's runners have no GPU, so a workflow
	// calls this on a Salad node instead. Launches its own short-lived browser
	// rather than using the serving pool, so a self-test cannot disturb a render
	// in flight. Imported lazily to keep it off the startup path.
	app.post(
		"/control/gpu-selftest",
		requireControl,
		asyncH(async (req, res) => {
			const { runGpuSelfTest } = await import("../scripts/gpu-selftest.mjs");
			const report = await runGpuSelfTest({
				requireHardware:
					req.body?.requireHardware ?? process.env.REQUIRE_GPU_HARDWARE !== "0",
			});
			// 200 with ok:false would make a curl-based gate look green; reflect the
			// verdict in the status so callers can rely on HTTP alone.
			res.status(report.ok ? 200 : 503).json(report);
		}),
	);

	// ── Control: GPU diagnostics ──────────────────────────────────────────────
	// The self-test says what Chromium got; this says what the container was given.
	// Needed because a software adapter on a node billed as an RTX 3060 has two very
	// different causes — no device passed in, or a device Chromium cannot reach — and
	// the browser's answer is identical either way.
	//
	// Always 200 when the probes ran: "no GPU here" is a successful diagnosis, and a
	// non-2xx would make it indistinguishable from the endpoint being broken.
	app.get(
		"/control/gpu-diag",
		requireControl,
		asyncH(async (_req, res) => {
			const { collectGpuDiagnostics } = await import("./gpu-diag.mjs");
			res.json(await collectGpuDiagnostics());
		}),
	);

	// ── Direct REST: raw AI ───────────────────────────────────────────────────
	app.post(
		"/v1/tts",
		requireRestKey,
		asyncH(async (req, res) => {
			const { text, voiceId, speed, referenceAudioUrl, exaggeration } = req.body ?? {};
			if (!text) return res.status(400).json({ error: "text is required" });
			// The browser editor speaks inside Chrome (Kokoro and baked Chatterbox).
			// Every other image, including Clore, uses the CPU command-line tools
			// so a voice for Comfy does not switch the GPU into Chrome.
			if (config.browserEditor || config.browserEditorVision) {
				const userId = resolveUser(req.body);
				const out = await pool.evaluate(
					{ userId },
					(a) =>
						window.__worker.tts(a.text, {
							voiceId: a.voiceId,
							speed: a.speed,
							referenceAudioUrl: a.referenceAudioUrl,
							exaggeration: a.exaggeration,
						}),
					{ text, voiceId, speed, referenceAudioUrl, exaggeration },
				);
				return res.json(out);
			}
			const out = await synthCliTts({ text, voiceId, referenceAudioUrl });
			if (!out) {
				return res.status(503).json({
					error: "CLI TTS failed. This machine does not open Chrome for voice.",
				});
			}
			return res.json(out);
		}),
	);

	app.post(
		"/v1/stt",
		requireRestKey,
		asyncH(async (req, res) => {
			const userId = resolveUser(req.body);
			const { url, audioBase64, mime } = req.body ?? {};
			if (!url && !audioBase64)
				return res.status(400).json({ error: "url or audioBase64 required" });
			const out = await pool.evaluate(
				{ userId },
				(a) => window.__worker.stt(a),
				{ url, audioBase64, mime },
			);
			res.json(out);
		}),
	);

	app.post(
		"/control/llm",
		requireControl,
		asyncH(async (req, res) => {
			if (getLivestreamMode() === "live") {
				return res.status(409).json({ error: "livestreamMode=live" });
			}
			if (!llmBinariesPresent()) {
				return res.status(409).json({
					error: "llama-server binary missing — rebuild CLORE_IMAGE",
				});
			}
			const enabled = req.body?.enabled !== false;
			if (enabled) {
				try {
					// Spawn then return. waitForLlm is 180s; the app controlFetch
					// default is 15s and the Clore HTTPS gateway 504s around 50s,
					// so blocking here made pins look failed while llama kept loading.
					// Drain waits locally (no proxy) before claiming SVG jobs.
					await switchToLlm(pool, { waitReady: false });
				} catch (e) {
					return res.status(409).json({ error: e?.message ?? String(e) });
				}
			}
			const status = await setLlmWanted(enabled, { wait: false });
			if (status && status.ok === false) {
				return res.status(409).json({
					error: status.error || "llm not started",
				});
			}
			if (!enabled) {
				await switchToIdle(pool);
			}
			res.json({
				ok: true,
				enabled,
				starting: enabled && getGpuMode() !== "llm",
				gpuMode: getGpuMode(),
				llm: llmStatus(),
			});
		}),
	);

	app.post(
		"/control/llm/complete",
		requireControl,
		asyncH(async (req, res) => {
			if (!llmWeightsPresent()) {
				return res.status(409).json({
					error: "qwen38-27b GGUF is not on disk — prefetch first",
				});
			}
			if (getLivestreamMode() === "live") {
				return res.status(409).json({ error: "livestreamMode=live" });
			}
			try {
				await switchToLlm(pool);
			} catch (e) {
				return res.status(409).json({ error: e?.message ?? String(e) });
			}
			const prompt =
				typeof req.body?.prompt === "string" && req.body.prompt.trim()
					? req.body.prompt
					: "Reply with the single word pong.";
			const images = Array.isArray(req.body?.images) ? req.body.images : [];
			const tools = Array.isArray(req.body?.tools) ? req.body.tools : undefined;
			const out = await completeLlm({
				prompt,
				systemPrompt:
					typeof req.body?.systemPrompt === "string"
						? req.body.systemPrompt
						: undefined,
				images,
				tools,
				maxTokens: Number(req.body?.maxTokens) > 0 ? Number(req.body.maxTokens) : 32,
				temperature: req.body?.temperature == null ? 0 : Number(req.body.temperature),
			});
			res.json({
				ok: true,
				kind: "llm",
				text: out.text,
				tool_calls: out.tool_calls,
				visionReady: llmVisionReady(),
				prompt_tok_s: out.prompt_tok_s,
				predicted_tok_s: out.predicted_tok_s,
				timings: out.timings,
				usage: out.usage,
				gpuMode: getGpuMode(),
			});
		}),
	);

	app.post(
		"/control/llm/agent",
		requireControl,
		asyncH(async (req, res) => {
			if (!llmWeightsPresent()) {
				return res.status(409).json({
					error: "qwen38-27b GGUF is not on disk — prefetch first",
				});
			}
			if (getLivestreamMode() === "live") {
				return res.status(409).json({ error: "livestreamMode=live" });
			}
			try {
				await switchToLlm(pool);
			} catch (e) {
				return res.status(409).json({ error: e?.message ?? String(e) });
			}
			const prompt = typeof req.body?.prompt === "string" ? req.body.prompt : "";
			if (!prompt.trim()) {
				return res.status(400).json({ error: "prompt is required" });
			}
			const out = await runLlmAgent({
				prompt,
				systemPrompt: req.body?.systemPrompt,
				tools: req.body?.tools,
				allowlist: req.body?.allowlist,
				toolUrl: req.body?.toolUrl,
				toolHeaders: req.body?.toolHeaders,
				maxRounds: req.body?.maxRounds,
				scheduleId: req.body?.scheduleId,
			});
			res.json({ ok: true, ...out, gpuMode: getGpuMode(), llm: llmStatus() });
		}),
	);

	app.post(
		"/control/qc",
		requireControl,
		asyncH(async (req, res) => {
			if (getLivestreamMode() === "live") {
				return res.status(409).json({ error: "livestreamMode=live" });
			}
			if (getGpuMode() === "comfy") {
				return res.status(409).json({ error: "gpuMode=comfy" });
			}
			const videoUrl = typeof req.body?.videoUrl === "string" ? req.body.videoUrl : "";
			if (!videoUrl) return res.status(400).json({ error: "videoUrl is required" });
			if (llmVisionReady() && req.body?.layout !== false) {
				try {
					await switchToLlm(pool);
				} catch (e) {
					return res.status(409).json({ error: e?.message ?? String(e) });
				}
			}
			const fetched = await fetch(videoUrl);
			if (!fetched.ok) {
				return res.status(422).json({ error: `fetch video ${fetched.status}` });
			}
			const videoBytes = new Uint8Array(await fetched.arrayBuffer());
			const out = await runQcOnVideo({
				videoBytes,
				uploadUrl: req.body?.uploadUrl ?? null,
				times: req.body?.times,
			});
			res.json({ ok: true, ...out, nudenetReady: nudenetReady() });
		}),
	);

	app.post(
		"/control/compare",
		requireControl,
		asyncH(async (req, res) => {
			const images = Array.isArray(req.body?.images) ? req.body.images : [];
			const refUrl =
				typeof req.body?.referenceImage === "string"
					? req.body.referenceImage
					: "";
			if (images.length === 0) {
				return res.status(400).json({ error: "images is required" });
			}
			const load = async (url) => {
				const r = await fetch(url);
				if (!r.ok) throw new Error(`fetch ${r.status}`);
				return Buffer.from(await r.arrayBuffer());
			};
			let reference = null;
			if (refUrl) reference = await load(refUrl);
			const loaded = [];
			for (const url of images) {
				if (typeof url !== "string") continue;
				loaded.push({ url, bytes: await load(url) });
			}
			const gated = await gateGeneratedBatch(loaded, {
				referenceBytes: reference,
				minFace: req.body?.minFaceSimilarity,
				minBody: req.body?.minBodySimilarity,
				requireFace: req.body?.requireFace,
				strict: req.body?.strict === true,
			});
			res.json({
				ok: true,
				kept: gated.kept.map((k) => ({
					url: k.url,
					face: k.face,
					body: k.body,
					nsfw: k.nsfw,
				})),
				discarded: gated.discarded,
			});
		}),
	);

	app.post(
		"/control/vision-index",
		requireControl,
		asyncH(async (req, res) => {
			if (getLivestreamMode() === "live") {
				return res.status(409).json({ error: "livestreamMode=live" });
			}
			if (getGpuMode() === "comfy") {
				return res.status(409).json({ error: "gpuMode=comfy" });
			}
			const out = await runVisionIndex(req.body ?? {});
			res.json(out);
		}),
	);

	app.post(
		"/control/nudenet",
		requireControl,
		asyncH(async (req, res) => {
			const b64 = typeof req.body?.b64 === "string" ? req.body.b64 : "";
			if (!b64) return res.status(400).json({ error: "b64 is required" });
			const bytes = Buffer.from(b64, "base64");
			let referenceBytes = null;
			if (typeof req.body?.referenceB64 === "string" && req.body.referenceB64) {
				referenceBytes = Buffer.from(req.body.referenceB64, "base64");
			}
			const out = await gateGeneratedStill(bytes, {
				referenceBytes,
				minFace: req.body?.minFaceSimilarity,
				minBody: req.body?.minBodySimilarity,
				requireFace: req.body?.requireFace,
				strict: req.body?.strict === true,
			});
			res.json({ ok: true, ...out, nudenetReady: nudenetReady() });
		}),
	);

	app.post(
		"/v1/llm",
		requireRestKey,
		asyncH(async (req, res) => {
			const userId = resolveUser(req.body);
			const { prompt, ...opts } = req.body ?? {};
			if (!prompt) return res.status(400).json({ error: "prompt is required" });
			// Browser-editor images answer in Chrome (the tier's Qwen, or the 0.6B
			// on the gemma270m tier and the vision image). Do not start
			// llama-server for text.
			if (
				!config.browserEditor &&
				!config.browserEditorVision &&
				(llmAlive() || llmWeightsPresent())
			) {
				try {
					await switchToLlm(pool);
					const out = await completeLlm({ prompt, ...opts });
					return res.json(out);
				} catch (e) {
					if (llmAlive()) {
						return res.status(e?.status ?? 500).json({
							error: e?.message ?? String(e),
						});
					}
				}
			}
			const out = await pool.evaluate(
				{ userId },
				(a) => window.__worker.llm(a.prompt, a.opts),
				{ prompt, opts },
			);
			res.json(out);
		}),
	);

	app.post(
		"/v1/svg",
		requireRestKey,
		asyncH(async (req, res) => {
			const userId = resolveUser(req.body);
			const out = await pool.evaluate(
				{ userId },
				(a) => window.__worker.svg(a),
				req.body?.svg ?? req.body ?? {},
			);
			res.json(out);
		}),
	);

	// ── Direct REST: full render + arbitrary relay tools ──────────────────────
	app.post(
		"/v1/render",
		requireRestKey,
		asyncH(async (req, res) => {
			const userId = resolveUser(req.body);
			const { userId: _u, ...args } = req.body ?? {};
			const out = await pool.evaluate(
				{
					userId,
					pipelineId: req.body?.pipelineId ?? null,
				},
				(a) => window.__worker.runTool("template_render_video", a),
				args,
			);
			res.json(out);
		}),
	);

	app.post(
		"/v1/tool/:name",
		requireRestKey,
		asyncH(async (req, res) => {
			const userId = resolveUser(req.body);
			const args = req.body?.args ?? {};
			const out = await pool.evaluate(
				{
					userId,
					pipelineId: req.body?.pipelineId ?? args?.pipelineId ?? null,
				},
				(a) => window.__worker.runTool(a.name, a.args),
				{ name: req.params.name, args },
			);
			res.json(out);
		}),
	);

	app.post(
		"/control/stream/start",
		requireControl,
		asyncH(async (req, res) => {
			const out = await startStream(req.body ?? {}, pool);
			res.json(out);
		}),
	);
	app.post(
		"/control/stream/stop",
		requireControl,
		asyncH(async (_req, res) => {
			res.json(await stopStream(pool));
		}),
	);
	app.get(
		"/control/stream/status",
		requireControl,
		asyncH(async (_req, res) => {
			res.json(streamStatus());
		}),
	);
	app.post(
		"/control/stream/rtmp",
		requireControl,
		asyncH(async (req, res) => {
			res.json(await setStreamRtmp(req.body ?? {}));
		}),
	);
	app.post(
		"/control/stream/seek",
		requireControl,
		asyncH(async (req, res) => {
			res.json(await seekStream(req.body ?? {}, pool));
		}),
	);
	app.post(
		"/control/stream/captions",
		requireControl,
		asyncH(async (req, res) => {
			res.json(await captionsLive(req.body ?? {}, pool));
		}),
	);
	app.post(
		"/control/stream/speak",
		requireControl,
		asyncH(async (req, res) => {
			const delivery = req.body?.delivery === "playlist" ? "playlist" : "live";
			if (delivery === "playlist") {
				if (getLivestreamMode() === "live") {
					return res.status(409).json({ error: "playlist speak is blocked while live" });
				}
				speakMarkRendering();
				return res.json({ ok: true, delivery: "playlist", rendering: true });
			}
			if (!req.body?.text) return res.status(400).json({ error: "text is required" });
			res.json(await speakLive(req.body, pool));
		}),
	);
	app.post(
		"/control/stream/speak-ready",
		requireControl,
		asyncH(async (req, res) => {
			res.json({
				ok: true,
				turn: speakMarkReady(req.body?.id, req.body?.queueItemId),
			});
		}),
	);
	app.get(
		"/control/stream/speak-queue",
		requireControl,
		asyncH(async (_req, res) => {
			res.json({ speakQueue: speakQueueStatus() });
		}),
	);
	app.post(
		"/control/stream/speak-cancel",
		requireControl,
		asyncH(async (req, res) => {
			res.json(speakCancel(req.body?.id));
		}),
	);
	app.post(
		"/control/stream/sync",
		requireControl,
		asyncH(async (req, res) => {
			res.json(await syncPlaylist(req.body ?? {}));
		}),
	);
	app.post(
		"/control/stream/skip",
		requireControl,
		asyncH(async (_req, res) => {
			res.json(await skipCurrent());
		}),
	);
	app.post(
		"/control/stream/template",
		requireControl,
		asyncH(async (req, res) => {
			res.json(setTemplate(req.body?.templateId));
		}),
	);
	app.post(
		"/control/stream/idle",
		requireControl,
		asyncH(async (req, res) => {
			res.json(await setIdlePath(req.body?.queueItemId, req.body?.url));
		}),
	);

	return app;
}
