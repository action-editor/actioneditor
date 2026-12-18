/**
 * Free CPU studio worker. Polls /api/worker/pending with the instance id from the link file.
 * Qwen3-VL loads only for an inspect. The catalog cron keeps the studio awake.
 * Token and app URL come from ~/ec-link/worker.env, written at link time.
 */
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ensureWorkerPage } from "./chrome-session.mjs";
import { runQueueQc } from "./run-qc.mjs";
import { runMediaUnderstand } from "./run-vision.mjs";
import { ensureTextOcrWeights } from "../ai-image-video/src/text-ocr.mjs";
import { textEmbedFilesReady } from "../ai-image-video/src/embed-cards.mjs";

const HOME = homedir();
const MODELS = join(HOME, "ec-models");
const APP = (process.env.WORKER_APP_BASE_URL || "").replace(/\/$/, "");
const TOKEN = process.env.SALAD_CONTROL_TOKEN || "";
const INSTANCE = process.env.WORKER_INSTANCE_ID || "";
const POLL_MS = 15_000;
const VISION_MODEL = join(MODELS, "Qwen3-VL-8B-Instruct-Q4_K_M.gguf");
const VISION_MMPROJ = join(MODELS, "mmproj-Qwen3-VL-8B-Instruct-Q4_K_M.gguf");
const INDEX_FILES = [
  "/opt/vision-index/dinov2-small.onnx",
  "/opt/vision-index/yolos-tiny.onnx",
];

function visionWeightsReady() {
	return existsSync(VISION_MODEL) && existsSync(VISION_MMPROJ);
}

function indexWeightsReady() {
	return INDEX_FILES.every((path) => existsSync(path));
}

// CLIP for the sentence windows and their search. A studio made before
// 2026-11-14 has none of these: it keeps the index and is given no sentence work.
const CLIP_FILES = [
  "/opt/vision-index/clip-vit-b32-vision-q8.onnx",
  "/opt/vision-index/clip-vit-b32-text-q8.onnx",
  "/opt/vision-index/clip-vit-b32.tokenizer.json",
];

function clipWeightsReady() {
	return CLIP_FILES.every((path) => existsSync(path));
}

// bge-small-en-v1.5 for card meaning vectors (/opt/vision-index, as on a
// vision box). Not part of a studio template made before 2026-11-16: such a
// studio reports textEmbed 0 and is given no card work.

let pair = null;
let children = [];

function stopChildren() {
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {
      // already gone
    }
  }
  children = [];
}

function startVision() {
  if (pair === "vision" && children.length > 0) return;
  stopChildren();
  pair = "vision";
  const bin = join(HOME, "ec-models", "llama", "llama-server");
  if (!existsSync(bin)) {
    console.warn("[ec] llama-server missing; jobs will run without a resident model");
    return;
  }
  const args = ["-m", join(MODELS, "Qwen3-VL-8B-Instruct-Q4_K_M.gguf"), "--mmproj", join(MODELS, "mmproj-Qwen3-VL-8B-Instruct-Q4_K_M.gguf"), "-c", "4096", "-t", "4", "--host", "127.0.0.1", "--port", "8081"];
  const libDir = dirname(realpathSync(bin));
  const log = openSync(join(HOME, "ec-studio", "llama-vision.log"), "a");
  children = [
    spawn(bin, args, {
      stdio: ["ignore", log, log],
      env: { ...process.env, LD_LIBRARY_PATH: libDir },
    }),
  ];
  console.log("[ec] loaded vision");
}

let ticking = false;

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    startCatalog();
    if (!APP || !TOKEN || !INSTANCE) return;
    const q = new URLSearchParams({
      instanceId: INSTANCE,
      gpuMode: "idle",
      maxContexts: "1",
      contexts: "0",
      imageTag: "lightning-cpu",
      vision: visionWeightsReady() ? "1" : "0",
      visionIndex: indexWeightsReady() ? "1" : "0",
      segmentsClip: clipWeightsReady() ? "1" : "0",
      textEmbed: textEmbedFilesReady() ? "1" : "0",
    });
    const res = await fetch(`${APP}/api/worker/pending?${q}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    if (!res.ok) {
      console.warn("[ec] pending", res.status);
      return;
    }
    const body = await res.json();
    for (const user of body.users ?? []) {
      if (!user?.authorizeUrl) continue;
      try {
        await ensureWorkerPage(user);
      } catch (err) {
        console.warn("[ec] chrome", err?.message ?? err);
      }
    }
    const job = (body.comfyJobs ?? [])[0];
    const tool = job?.tool || "";
    if (!tool || tool === "lightning_free_restart") return;
    if (
      tool === "source_index_vision" ||
      tool === "source_index_segments" ||
      tool === "source_search_vision" ||
      tool === "source_embed_cards"
    ) {
      const weightsReady =
        tool === "source_index_vision"
          ? indexWeightsReady()
          : tool === "source_embed_cards"
            ? textEmbedFilesReady()
            : clipWeightsReady();
      if (!weightsReady) {
        console.warn("[ec] index weights missing");
        return;
      }
      // On-screen text models are not part of the studio template; pull once.
      if (tool === "source_index_vision") await ensureTextOcrWeights();
      const { runSourceVision } = await import("./run-source-vision.mjs");
      await runSourceVision({
        app: APP,
        token: TOKEN,
        instanceId: INSTANCE,
        job,
      });
      return;
    }
    if (tool === "media_understand" || tool === "queue_qc_render") {
      if (!visionWeightsReady()) {
        console.warn("[ec] vision weights missing");
        return;
      }
      startVision();
      if (tool === "queue_qc_render") {
        await runQueueQc({
          app: APP,
          token: TOKEN,
          instanceId: INSTANCE,
          job,
        });
      } else {
        await runMediaUnderstand({
          app: APP,
          token: TOKEN,
          instanceId: INSTANCE,
          job,
        });
      }
      stopChildren();
      pair = null;
      return;
    }
    console.log("[ec] claimed", tool, (body.comfyJobs ?? []).length);
  } finally {
    ticking = false;
  }
}

function startCatalog() {
  const script = join(HOME, "ec-studio", "catalog-files.mjs");
  const pidFile = join(HOME, "ec-studio", "catalog-files.pid");
  if (!existsSync(script)) return;
  try {
    const pid = Number(readFileSync(pidFile, "utf8"));
    if (pid && existsSync(`/proc/${pid}`)) return;
  } catch {
    // not running
  }
  const child = spawn(process.execPath, [script], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (child.pid) writeFileSync(pidFile, String(child.pid));
  console.log("[ec] catalog", child.pid);
}

startCatalog();
setInterval(() => {
  tick().catch((e) => console.warn("[ec]", e?.message ?? e));
}, POLL_MS);
tick().catch((e) => console.warn("[ec]", e?.message ?? e));
