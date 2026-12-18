/**
 * SaladCloud vision server: Qwen3-VL 8B on a CUDA llama-server, the ONNX
 * index, CLIP sentence windows, the nudity check, YuNet + AuraFace and translation. No
 * transcription (the transcribe image has it). No Chrome, no Comfy, no runtime pack. Everything it
 * needs is baked (workers/vision/Dockerfile); /readyz stays 503 only while a
 * baked file is missing. The card and llama-server are reported, not required:
 * with llama-server down the box still takes the index, OCR, CLIP, the nudity check,
 * and compare, and leaves captions and describes to other machines
 * by reporting `vision: 0`.
 *
 * Jobs: the same vision dispatch as the Clore boxes
 * (workers/ai-image-video/src/vision-dispatch.mjs) on the shared Salad loop
 * (workers/ai-image-video/src/salad-job-loop.mjs), which saves as it goes, adopts an
 * orphan and dies cleanly on SIGTERM.
 *
 * Control: POST /control/compare (face keep/discard, the same handler
 * as rest.mjs), POST /control/translate (opus-mt / M2M100, translate-box.mjs), POST /control/embed-text
 * (a CLIP search query on the CPU, beside whatever job runs) and POST
 * /control/embed-query (a meaning search's words as a bge-small vector, the
 * same way; lib/text-embed/query.ts), all behind the control token; GET
 * /healthz and /readyz for Salad's probes.
 */

import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { config } from "../../ai-image-video/src/config.mjs";
import { EMBED_CARDS_TOOL, runTextEmbedQuery, textEmbedFilesReady } from "../../ai-image-video/src/embed-cards.mjs";
import { gateGeneratedBatch } from "../../ai-image-video/src/gate-still.mjs";
import {
	llmAlive,
	llmBusy,
	llmStatus,
	llmVisionReady,
	startLlm,
	stopLlm,
	waitForLlm,
} from "../../ai-image-video/src/llm-runtime.mjs";
import { nvidiaVramMiB } from "../../ai-image-video/src/llm-tier.mjs";
import { nudenetReady } from "../../ai-image-video/src/nudenet.mjs";
import { nvidiaDriverVersion } from "../../ai-image-video/src/nvidia-smi.mjs";
import { ortBackends, releaseCardSessions } from "../../ai-image-video/src/ort-session.mjs";
import { createSaladJobLoop, withResume } from "../../ai-image-video/src/salad-job-loop.mjs";
import { safeTokenEqual } from "../../ai-image-video/src/box-guards.mjs";
import { faceCompareReady } from "../../ai-image-video/src/similarity.mjs";
import { speakersReady } from "../../ai-image-video/src/speakers.mjs";
import { runSegmentQueryNow, segmentBackend, segmentsClipReady } from "../../ai-image-video/src/segment-embed.mjs";
import { textOcrReady } from "../../ai-image-video/src/text-ocr.mjs";
import { translateOnBox, translateRequest } from "../../ai-image-video/src/translate-box.mjs";
import { isVisionDispatchTool, runVisionTool } from "../../ai-image-video/src/vision-dispatch.mjs";
import {
	CUDA_RETRY_MS,
	CUDA_START_FAILURES,
	nextLlmServing,
	visionCpuCaptionsAllowed,
	visionCudaAvailable,
	visionLlmBackend,
	visionMissingFiles,
	visionReadiness,
	visionToolNeedsLlm,
} from "../../ai-image-video/src/vision-ready.mjs";

const PORT = Number(process.env.PORT || 3000);
const WORKER_ROOT = process.env.WORKER_IMAGE_ROOT || process.cwd();
const POLL_MS = Number(process.env.WORKER_DRAIN_INTERVAL_MS || 15_000);
/** The access domain of this container group, so the app can POST /control/compare. */
const CONTROL_URL = String(process.env.WORKER_CONTROL_URL || "").replace(/\/$/, "");

let llmStarting = null;
let startedBackend = null;
/** A start that has not answered yet; if the process dies, the start failed. */
let startUnproven = false;
let cudaFailures = 0;
let cudaRetryAt = 0;
let llmState = { serving: false, misses: 0 };

function llmBackendNow() {
	const now = Date.now();
	if (cudaFailures >= CUDA_START_FAILURES && now >= cudaRetryAt) cudaFailures = 0;
	return visionLlmBackend({
		gpuOk: nvidiaVramMiB() > 0,
		cudaFailures,
		cpuCaptions: visionCpuCaptionsAllowed(),
	});
}

/** Start llama-server with the projector where it can run; coalesce callers. */
function ensureLlm() {
	if (llmStarting) return llmStarting;
	if (startUnproven && !llmAlive()) {
		startUnproven = false;
		if (startedBackend === "cuda") {
			cudaFailures += 1;
			cudaRetryAt = Date.now() + CUDA_RETRY_MS;
		}
	}
	const backend = llmBackendNow();
	if (!backend) return Promise.resolve(false);
	if (llmAlive() && (startedBackend === backend || llmBusy())) return Promise.resolve(true);
	startedBackend = backend;
	startUnproven = true;
	llmStarting = startLlm({ wait: false, withMmproj: true, cpu: backend === "cpu" })
		.catch((e) => {
			console.warn("[vision] llama-server start failed:", e?.message ?? e);
			return false;
		})
		.finally(() => {
			llmStarting = null;
		});
	return llmStarting;
}

async function llmReady() {
	if (!llmVisionReady()) return false;
	await ensureLlm();
	if (!llmAlive()) return false;
	return llmBusy() || waitForLlm(2_000);
}

async function checkLlm() {
	const ok = await llmReady();
	if (ok) {
		startUnproven = false;
		if (startedBackend === "cuda") cudaFailures = 0;
	}
	llmState = nextLlmServing(llmState, { ok, alive: llmAlive() });
	return llmState.serving;
}

export async function readiness() {
	const gpuOk = nvidiaVramMiB() > 0;
	const missing = visionMissingFiles();
	const serving = await checkLlm();
	return {
		...visionReadiness({ gpuOk, llmReady: serving, missing }),
		family: "vision",
		instanceId: config.instanceId,
		llm: { ...llmStatus(), backend: serving ? startedBackend : null, cudaFailures, cpuCaptions: visionCpuCaptionsAllowed() },
		driverVersion: nvidiaDriverVersion() || null,
		vramMiB: nvidiaVramMiB(),
		jobs: loop.activeJobs(),
		clip: segmentBackend(),
		cudaFiles: visionCudaAvailable(),
		onnx: ortBackends(),
		// bge-small-en-v1.5 on disk: card meaning vectors and meaning-search queries.
		textEmbed: textEmbedFilesReady(),
		lastPending: loop.lastPending(),
	};
}

function heartbeatParams() {
	const params = {
		family: "vision",
		gpuMode: "llm",
		maxContexts: "1",
		// What answers right now, not what is on disk: "0" sends captions,
		// describes and QC to other machines (lib/fleet/features.ts).
		vision: llmVisionReady() && llmState.serving ? "1" : "0",
		visionIndex: existsSync("/opt/vision-index/dinov2-small.onnx") && existsSync("/opt/vision-index/yolos-tiny.onnx") ? "1" : "0",
		textOcr: textOcrReady() ? "1" : "0",
		nudenet: nudenetReady() ? "1" : "0",
		faceCompare: faceCompareReady() ? "1" : "0",
		speakers: speakersReady() ? "1" : "0",
		// CLIP sentence windows and their search (lib/fleet/features.ts segments_clip).
		segmentsClip: segmentsClipReady() ? "1" : "0",
		// bge-small card meaning vectors and query vectors (lib/fleet/features.ts text_embed).
		textEmbed: textEmbedFilesReady() ? "1" : "0",
	};
	if (config.imageTag) params.imageTag = config.imageTag;
	if (config.appVersion) params.appVersion = config.appVersion;
	const driver = nvidiaDriverVersion();
	if (driver) params.driverVersion = driver;
	if (CONTROL_URL) params.controlUrl = CONTROL_URL;
	return params;
}

const loop = createSaladJobLoop({
	name: "vision",
	// Claims through /api/worker/claim once the app turns claim v2 on for it.
	runnerKind: "salad_vision",
	instanceId: config.instanceId,
	appBaseUrl: config.appBaseUrl,
	controlToken: config.controlToken,
	pollMs: POLL_MS,
	heartbeatParams,
	// The scheduler lists a vision box's jobs under comfyJobs (chromeLessSidecar
	// in lib/fleet/scheduler.ts).
	pendingKeys: ["comfyJobs"],
	// An offer made before llama-server went down, or an orphan, is left alone.
	// A card embed is left alone while the bge files are missing (the
	// heartbeat says textEmbed 0 then, so none should be offered).
	accept: (job) => isVisionDispatchTool(job.tool) && (!visionToolNeedsLlm(job.tool) || llmState.serving) && (job.tool !== EMBED_CARDS_TOOL || textEmbedFilesReady()),
	ready: async () => {
		const r = await readiness();
		return { ok: r.ok, reason: r.problems.join(", ") };
	},
	run: async (claimed, ctx) => {
		// `args.resume`, or `job.resume` when only a v2 claim carried it.
		const job = withResume(claimed);
		try {
			const out = await runVisionTool(job, {
				patchJob: ctx.patchJob,
				instanceId: ctx.instanceId,
				appBaseUrl: config.appBaseUrl,
				controlToken: config.controlToken,
			});
			if (!out.handled) throw new Error(`${job.tool} does not run on the vision image`);
		} finally {
			// The ONNX arena has no size limit, and llama-server needs the room.
			await releaseCardSessions().catch(() => {});
		}
	},
	// Progress and chunks were saved as the job ran; nothing more to write.
	// The row keeps `running` and the next box adopts it.
	onShutdown: async () => {
		await stopLlm().catch(() => {});
	},
});

function readJson(req) {
	return new Promise((resolve, reject) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
			if (raw.length > 4_000_000) {
				reject(new Error("body too large"));
				req.destroy();
			}
		});
		req.on("end", () => {
			try {
				resolve(raw ? JSON.parse(raw) : {});
			} catch (e) {
				reject(e);
			}
		});
		req.on("error", reject);
	});
}

function send(res, status, body) {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify(body));
}

function controlAuthorized(req) {
	const h = req.headers.authorization || "";
	const m = h.match(/^Bearer\s+(.+)$/i);
	return Boolean(m?.[1] && config.controlToken && safeTokenEqual(m[1], config.controlToken));
}

async function compare(body) {
	const images = Array.isArray(body?.images) ? body.images : [];
	const refUrl = typeof body?.referenceImage === "string" ? body.referenceImage : "";
	if (images.length === 0) return { status: 400, body: { error: "images is required" } };
	const load = async (url) => {
		const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
		if (!r.ok) throw new Error(`fetch ${r.status}`);
		return Buffer.from(await r.arrayBuffer());
	};
	const reference = refUrl ? await load(refUrl) : null;
	const loaded = [];
	for (const url of images) {
		if (typeof url !== "string") continue;
		loaded.push({ url, bytes: await load(url) });
	}
	const gated = await gateGeneratedBatch(loaded, {
		referenceBytes: reference,
		minFace: body?.minFaceSimilarity,
		minBody: body?.minBodySimilarity,
		requireFace: body?.requireFace,
		strict: body?.strict === true,
	});
	return {
		status: 200,
		body: {
			ok: true,
			kept: gated.kept.map((k) => ({ url: k.url, face: k.face, body: k.body, nsfw: k.nsfw })),
			discarded: gated.discarded,
		},
	};
}

async function translate(body) {
	const input = translateRequest(body);
	if (!input) return { status: 400, body: { error: "text, source, and target are required" } };
	try {
		// The app's browser translation models; an image from before them keeps Argos until rebuilt.
		const out = await translateOnBox(input, { legacyScript: join(WORKER_ROOT, "scripts", "translate-script.py") });
		return { status: 200, body: { text: out.text, source: input.source, target: input.target } };
	} catch (err) {
		return { status: 503, body: { error: (err instanceof Error ? err.message : String(err)).slice(-500) || "This machine cannot translate yet." } };
	}
}

const server = createServer(async (req, res) => {
	const path = (req.url || "/").split("?")[0];
	try {
		if (req.method === "GET" && path === "/healthz") return send(res, 200, { ok: true });
		if (req.method === "GET" && path === "/readyz") {
			const r = await readiness();
			return send(res, r.ok ? 200 : 503, r);
		}
		if (path.startsWith("/control/")) {
			if (!controlAuthorized(req)) return send(res, 401, { error: "unauthorized" });
			if (req.method === "GET" && path === "/control/status") {
				return send(res, 200, await readiness());
			}
			if (req.method === "POST" && path === "/control/wake") {
				// The site sent a job (lib/fleet/job-offer.ts): say so, then claim it.
				loop.wake();
				return send(res, 200, { received: true, instanceId: config.instanceId, jobs: loop.activeCount() });
			}
			if (req.method === "POST" && path === "/control/compare") {
				const out = await compare(await readJson(req));
				return send(res, out.status, out.body);
			}
			if (req.method === "POST" && path === "/control/embed-text") {
				// A looks-like search query, outside the one job slot: an index
				// holds the slot for hours (lib/media/search/visual-runner.ts).
				const body = await readJson(req);
				const out = await runSegmentQueryNow({ query: body?.query });
				return send(res, out.ok ? 200 : 400, out);
			}
			if (req.method === "POST" && path === "/control/embed-query") {
				// A meaning search's words, outside the job slot as above
				// (lib/text-embed/query.ts caches the answer by text and model).
				const body = await readJson(req);
				const out = await runTextEmbedQuery({ query: body?.query });
				return send(res, out.ok ? 200 : 400, out);
			}
			if (req.method === "POST" && path === "/control/translate") {
				const out = await translate(await readJson(req));
				return send(res, out.status, out.body);
			}
		}
		return send(res, 404, { error: "not found" });
	} catch (e) {
		return send(res, 500, { error: e?.message ?? String(e) });
	}
});

server.listen(PORT, () => {
	console.log(`[vision] listening ${PORT} instance ${config.instanceId} control ${CONTROL_URL || "(unset)"}`);
});

void ensureLlm();
loop.start();
