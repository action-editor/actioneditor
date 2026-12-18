/**
 * ComfyUI subprocess. Bound to 127.0.0.1:8188 only. Locked workflows.
 * Chrome XOR Comfy: caller must have quit Chromium before start().
 */

import { spawnFfprobe } from "./ffprobe-run.mjs";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowLocalRefFile, assertAllowedLocalRef, guardedFetch, isSafeComfyInputName } from "./box-guards.mjs";
import {
	comfyProgressMessage,
	createComfyProgressTracker,
} from "./comfy-progress.mjs";
import { openComfyProgressSocket, waitForComfySocket } from "./comfy-ws.mjs";
import { onJobCancel, throwIfJobCancelled } from "./job-cancel.mjs";
import { fitStillToPixels, letterboxStill } from "./ffmpeg-media.mjs";
import {
	normalizeSceneOrientation,
	normalizeSceneRatio,
	resolveSceneSize,
} from "./scene-size.mjs";

// Bundled into the desktop app's CommonJS main process, import.meta.url is
// unset; nothing there reads the workflows folder (it passes opts.graph).
const ROOT = import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "";
const WORKFLOWS = join(ROOT, "comfy", "workflows");

/**
 * Knobs that only take effect when the Comfy process starts — nodes.py reads
 * the attention mode once, at Wan load. They arrive in the order env at rent
 * time, so tuning one used to mean re-renting the box. This file lets the
 * control plane override them on a live box; the allowlist keeps it from
 * turning into arbitrary env injection on a host we bill by the day.
 */
const COMFY_ENV_OVERRIDABLE = new Set([
	"WORKER_WAN_ATTENTION",
	"WORKER_WAN_SCHEDULER",
	"WORKER_WAN_END_LATENT_STRENGTH",
	"WORKER_WAN_QUANT",
	"WORKER_WAN_WEIGHTS",
	"WORKER_WAN_DRAFT_LORA",
]);
const COMFY_ENV_FILE =
	process.env.WORKER_COMFY_ENV_FILE || "/var/lib/openreel/comfy-env.json";

export function readComfyEnvOverrides() {
	let raw;
	try {
		raw = JSON.parse(readFileSync(COMFY_ENV_FILE, "utf8"));
	} catch {
		return {};
	}
	const out = {};
	for (const [k, v] of Object.entries(raw ?? {})) {
		if (COMFY_ENV_OVERRIDABLE.has(k) && typeof v === "string" && v) out[k] = v;
	}
	return out;
}

/** What the running Comfy was actually started with, for the job result. */
export function activeWanAttention() {
	return (
		readComfyEnvOverrides().WORKER_WAN_ATTENTION ||
		process.env.WORKER_WAN_ATTENTION ||
		"sdpa"
	);
}

export function activeWanScheduler() {
	return (
		readComfyEnvOverrides().WORKER_WAN_SCHEDULER ||
		process.env.WORKER_WAN_SCHEDULER ||
		"dpm++_sde"
	);
}

export function activeWanEndLatentStrength() {
	const raw =
		readComfyEnvOverrides().WORKER_WAN_END_LATENT_STRENGTH ||
		process.env.WORKER_WAN_END_LATENT_STRENGTH ||
		"";
	const value = Number.parseFloat(raw);
	return Number.isFinite(value) && value >= 0 && value <= 2 ? value : 1;
}

/**
 * Quantization and weight variant, recorded so a take can be attributed to the
 * arm that produced it. Empty means "derived from the filename on disk", which
 * is the shipped behaviour — not a missing value.
 */
export function activeWanQuant() {
	return (
		readComfyEnvOverrides().WORKER_WAN_QUANT ||
		process.env.WORKER_WAN_QUANT ||
		""
	);
}

export function activeWanWeights() {
	return (
		readComfyEnvOverrides().WORKER_WAN_WEIGHTS ||
		process.env.WORKER_WAN_WEIGHTS ||
		""
	);
}

/** Returns the stored set. Caller restarts Comfy for it to take effect. */
export function writeComfyEnvOverrides(patch) {
	const next = { ...readComfyEnvOverrides() };
	for (const [k, v] of Object.entries(patch ?? {})) {
		if (!COMFY_ENV_OVERRIDABLE.has(k)) {
			throw new Error(`not overridable: ${k}`);
		}
		if (v === null || v === "") delete next[k];
		else next[k] = String(v);
	}
	mkdirSync(dirname(COMFY_ENV_FILE), { recursive: true });
	writeFileSync(COMFY_ENV_FILE, JSON.stringify(next), "utf8");
	return next;
}

/** Locked-workflow arg → [nodeId, inputField]. Prompt must not overwrite negative. */
export const WORKFLOW_INPUTS = {
	txt2img: {
		prompt: ["5", "text"],
		text: ["5", "text"],
		negative: ["6", "text"],
		negativePrompt: ["6", "text"],
		width: ["7", "width"],
		height: ["7", "height"],
		seed: ["8", "seed"],
		steps: ["8", "steps"],
		cfg: ["8", "cfg"],
	},
	flux2_klein_edit: {
		prompt: ["4", "text"],
		text: ["4", "text"],
		seed: ["15", "noise_seed"],
		width: ["13", "width"],
		height: ["13", "height"],
		image1: ["7", "image"],
	},
	qwen_image_edit_2511: {
		prompt: ["8", "prompt"],
		text: ["8", "prompt"],
		seed: ["11", "seed"],
		width: ["10", "width"],
		height: ["10", "height"],
		image1: ["30", "image"],
	},
	subject_mask: {
		image1: ["1", "image"],
	},
	i2v: {
		image: ["1", "image"],
		motionPrompt: ["2", "motion_prompt"],
		prompt: ["2", "motion_prompt"],
		durationSec: ["2", "duration_sec"],
		fps: ["2", "fps"],
		backend: ["2", "backend"],
		framing: ["2", "framing"],
		width: ["2", "width"],
		height: ["2", "height"],
		orientation: ["2", "orientation"],
		ratio: ["2", "ratio"],
		quality: ["2", "quality"],
		// Safe to map now that nodes.py ships in the same runtime pack as this
		// file (lib/fleet/worker-runtime-pack.ts), so the node always declares
		// `seed` by the time a graph references it.
		seed: ["2", "seed"],
		turntable: ["2", "turntable"],
		// "wan-14b" (default) or "wan-5b" (TI2V 5B, 24 fps; applyWorkflowInputs sets the save fps).
		videoModel: ["2", "model"],
	},
	trellis_product: {
		image: ["1", "image"],
		watertight: ["2", "watertight"],
		character: ["2", "character"],
		plate: ["2", "plate"],
	},
	talking_s2v: {
		image: ["1", "image"],
		audioPath: ["2", "audio_path"],
		motionPrompt: ["2", "motion_prompt"],
		prompt: ["2", "motion_prompt"],
		durationSec: ["2", "duration_sec"],
		fps: ["2", "fps"],
		width: ["2", "width"],
		height: ["2", "height"],
		quality: ["2", "quality"],
		seed: ["2", "seed"],
	},
};

let child = null;
let busy = false;

function comfyDir() {
	return process.env.COMFY_DIR || join(ROOT, "comfy", "ComfyUI");
}

export function listenHost() {
	return process.env.COMFY_HOST || "127.0.0.1";
}

export function listenPort() {
	const n = Number(process.env.COMFY_PORT || 8188);
	return Number.isFinite(n) && n > 0 ? n : 8188;
}

/**
 * Another ComfyUI to send the locked workflows to: the desktop app points
 * this at the person's own. Its graphs,
 * uploads and results go over ComfyUI's HTTP API alone, so nothing below
 * needs this box's folders. Unset on every box.
 */
let remoteOrigin = "";

/** Use the ComfyUI at `url` (http://127.0.0.1:8188); "" goes back to this box's own. */
export function setComfyOrigin(url) {
	remoteOrigin = String(url || "").trim().replace(/\/+$/, "");
}

export function origin() {
	return remoteOrigin || `http://${listenHost()}:${listenPort()}`;
}

/** True when Comfy has registered this class_type (wrapper imported). */
export async function comfyHasNode(classType) {
	try {
		const res = await fetch(`${origin()}/object_info/${encodeURIComponent(classType)}`);
		if (!res.ok) return false;
		const body = await res.json();
		return Boolean(body?.[classType]);
	} catch {
		return false;
	}
}

export function comfyEnabled() {
	if (process.env.FLEET_ENABLE_COMFY === "0" || process.env.FLEET_ENABLE_COMFY === "false") {
		return false;
	}
	if (process.env.FLEET_ENABLE_COMFY === "1" || process.env.FLEET_ENABLE_COMFY === "true") {
		return true;
	}
	return existsSync(join(comfyDir(), "main.py"));
}

export function comfyAlive() {
	return Boolean(child && child.exitCode == null);
}

export function comfyBusy() {
	return busy;
}

export async function waitForComfy(timeoutMs = 60_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${origin()}/system_stats`);
			if (res.ok) return true;
		} catch {
			// not up yet
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	return false;
}

function portListening(port, timeoutMs = 400) {
	return new Promise((resolve) => {
		const sock = net.connect({ host: "127.0.0.1", port });
		const done = (ok) => {
			sock.removeAllListeners();
			sock.destroy();
			resolve(ok);
		};
		sock.setTimeout(timeoutMs);
		sock.once("connect", () => done(true));
		sock.once("timeout", () => done(true));
		sock.once("error", () => done(false));
	});
}

/**
 * Kill a ComfyUI this process did not spawn.
 *
 * A worker restart leaves `child` null while the old `main.py` still holds
 * port 8188 and the GPU. `stopComfy` used to return immediately, so the
 * next start could not bind.
 */
export async function reapForeignComfy() {
	if (comfyAlive()) return false;
	const port = listenPort();
	if (!(await portListening(port))) return false;
	console.warn(`[comfy] foreign ComfyUI holds :${port} — reaping`);
	const needle = `main.py --listen [^ ]* --port ${port}`;
	for (const signal of ["TERM", "KILL"]) {
		try {
			spawnSync("pkill", [`-${signal}`, "-f", needle]);
		} catch {
			// No pkill: the port check below reports the failure.
		}
		for (let i = 0; i < 20; i += 1) {
			if (!(await portListening(port, 500))) {
				busy = false;
				return true;
			}
			await new Promise((r) => setTimeout(r, 500));
		}
	}
	console.error("[comfy] could not free the GPU");
	return false;
}

export async function startComfy() {
	if (comfyAlive()) return waitForComfy();
	await reapForeignComfy();
	const dir = comfyDir();
	if (!existsSync(dir)) {
		console.warn("[comfy] ComfyUI not installed at", dir);
		return false;
	}
	const python = process.env.COMFY_PYTHON || "python3";
	child = spawn(
		python,
		[
			"main.py",
			"--listen",
			listenHost(),
			"--port",
			String(listenPort()),
			"--disable-auto-launch",
			// No prompt or workflow written inside the pictures and videos it saves.
			"--disable-metadata",
			// Torch 2.6 parses the CUDA allocator at load; Comfy then sets
			// PYTORCH_CUDA_ALLOC_CONF=backend:cudaMallocAsync and CUDA init
			// asserts. Native malloc is fine for image models on a 24GB card.
			"--disable-cuda-malloc",
		],
		{
			cwd: dir,
			env: {
				...process.env,
				...readComfyEnvOverrides(),
				CUDA_VISIBLE_DEVICES: process.env.CUDA_VISIBLE_DEVICES ?? "0",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	child.stdout?.on("data", (d) => process.stdout.write(`[comfy] ${d}`));
	child.stderr?.on("data", (d) => process.stderr.write(`[comfy] ${d}`));
	child.on("exit", (code) => {
		console.log(`[comfy] exited ${code}`);
		child = null;
		busy = false;
	});
	return waitForComfy();
}

export async function freeComfy() {
	if (!comfyAlive()) return;
	try {
		await fetch(`${origin()}/free`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ unload_models: true, free_memory: true }),
			signal: AbortSignal.timeout(5_000),
		});
	} catch {
		// ignore
	}
}

export async function stopComfy() {
	await freeComfy();
	const proc = child;
	child = null;
	busy = false;
	if (proc) {
		await new Promise((resolve) => {
			const t = setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {
					// gone
				}
				resolve();
			}, 8_000);
			proc.once("exit", () => {
				clearTimeout(t);
				resolve();
			});
			try {
				proc.kill("SIGTERM");
			} catch {
				clearTimeout(t);
				resolve();
			}
		});
	}
	await reapForeignComfy();
}

export function workflowPath(name) {
	return join(WORKFLOWS, `${name}.json`);
}

const workflowDigests = new Map();

/** A sha256 of the locked graph file, for the still cache key; "" when the file is missing. */
export function workflowDigest(name) {
	if (workflowDigests.has(name)) return workflowDigests.get(name);
	let digest = "";
	try {
		digest = createHash("sha256").update(readFileSync(workflowPath(name))).digest("hex");
	} catch {
		digest = "";
	}
	workflowDigests.set(name, digest);
	return digest;
}

/** Keep in lockstep with lib/image-compose.ts COMPOSE_BODY_LOCK. */
export const COMPOSE_BODY_LOCK =
	"Picture 1 is the person lock. Copy that exact silhouette, volume, and weight. Replace the setting with what the prompt describes. Do not change the body type.";

/** Keep in lockstep with lib/image-compose.ts COMPOSE_LIGHTING_LOCK. */
export const COMPOSE_LIGHTING_LOCK =
	"Match Picture 1's photoreal color exactly: true skin tones, original white balance, sharp saturated daylight, glossy highlights. No sepia, no vintage grade, no blotchy or muddy color, no haze, no film grain, no desaturation.";

/** The compose workflow. FLUX.2 klein 4B distilled, the default and what every internal pipeline uses. */
export const COMPOSE_WORKFLOW = "flux2_klein_edit";
/** Qwen Image Edit 2511 + Lightning, the caller's choice (`editModel: "qwen-edit-2511"`, 2026-12-07). */
export const QWEN_EDIT_2511_WORKFLOW = "qwen_image_edit_2511";

export function isComposeWorkflow(name) {
	return name === COMPOSE_WORKFLOW || name === QWEN_EDIT_2511_WORKFLOW;
}

/** Lightning is a 4-step LoRA; more than 8 steps on it only burns the picture. */
export const QWEN_EDIT_MAX_STEPS = 8;

function wireQwenEditRef(graph, slot, imageName) {
	const load = String(30 + (slot - 1) * 2);
	const scale = String(31 + (slot - 1) * 2);
	graph[load] = { class_type: "LoadImage", inputs: { image: imageName } };
	graph[scale] = {
		class_type: "ImageScaleToTotalPixels",
		inputs: { image: [load, 0], upscale_method: "lanczos", megapixels: 1.0, resolution_steps: 16 },
	};
	for (const node of ["8", "9"]) {
		if (graph[node]?.inputs) graph[node].inputs[`image${slot}`] = [scale, 0];
	}
}

/** Qwen reads "Picture N" itself (TextEncodeQwenImageEditPlus labels each picture so), so the locks go in as written. */
function applyQwenEdit2511Inputs(graph, inputs) {
	if (!graph["8"]?.inputs || !graph["11"]?.inputs) return;
	let text = String(graph["8"].inputs.prompt ?? "");
	if (!inputs.skipComposeBodyLock) text = withLock(text, COMPOSE_BODY_LOCK);
	if (!inputs.skipLightingLock) text = withLock(text, COMPOSE_LIGHTING_LOCK);
	graph["8"].inputs.prompt = text.replace(/<image([1-3])>/gi, "Picture $1");
	if (inputs.image2) wireQwenEditRef(graph, 2, inputs.image2);
	if (inputs.image3) wireQwenEditRef(graph, 3, inputs.image3);
	const size = inputs.kleinSize ?? null;
	if (graph["10"]?.inputs) {
		const w = inputs.width ?? size?.width;
		const h = inputs.height ?? size?.height;
		if (w > 0 && h > 0) {
			graph["10"].inputs.width = snap16(w);
			graph["10"].inputs.height = snap16(h);
		}
	}
	const steps = Number(inputs.steps);
	if (Number.isFinite(steps) && steps > 0) {
		graph["11"].inputs.steps = Math.min(QWEN_EDIT_MAX_STEPS, Math.round(steps));
	}
}

/**
 * klein is guidance-distilled: CFG stays 1 and four steps is its native
 * schedule. A caller's CFG 4 / 20+ steps was written for Qwen Edit Lightning
 * and burns a distilled model, so CFG is never read and steps cap at 8.
 */
export const KLEIN_MAX_STEPS = 8;

/** Wan 2.2 TI2V 5B (`videoModel: "wan-5b"`): 24 fps, 5 s at most, no end frame, no speech. */
export const WAN_5B_FPS = 24;
export const WAN_5B_MAX_SEC = 5;

export function isWan5b(model) {
	return String(model ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b";
}

/** Each side a multiple of 16, near one megapixel, at Picture 1's aspect. */
export function kleinSizeFor(width, height, megapixels = 1) {
	const w = Number(width);
	const h = Number(height);
	if (!(w > 0) || !(h > 0)) return null;
	const scale = Math.sqrt((megapixels * 1024 * 1024) / (w * h));
	const snap = (v) => Math.max(256, Math.round((v * scale) / 16) * 16);
	return { width: snap(w), height: snap(h) };
}

function snap16(v) {
	return Math.max(64, Math.round(Number(v) / 16) * 16);
}

/** "Picture N" / "<imageN>" are the Qwen names; klein reads "image N". */
export function withKleinRefTags(prompt) {
	return String(prompt ?? "")
		.replace(/\b(P|p)icture ([1-3])\b/g, (_, p, n) => `${p === "P" ? "Image" : "image"} ${n}`)
		.replace(/<image([1-3])>/gi, "image $1");
}

function withLock(prompt, lock) {
	const text = String(prompt ?? "").trim();
	if (!text) return text;
	if (text.includes(lock)) return text;
	return `${text} ${lock}`;
}

function wireKleinRef(graph, slot, imageName) {
	const base = 20 + (slot - 2) * 5;
	const [load, scale, enc, pos, neg] = [0, 1, 2, 3, 4].map((i) => String(base + i));
	graph[load] = { class_type: "LoadImage", inputs: { image: imageName } };
	graph[scale] = {
		class_type: "ImageScaleToTotalPixels",
		inputs: { image: [load, 0], upscale_method: "lanczos", megapixels: 1.0, resolution_steps: 16 },
	};
	graph[enc] = { class_type: "VAEEncode", inputs: { pixels: [scale, 0], vae: ["3", 0] } };
	graph[pos] = {
		class_type: "ReferenceLatent",
		inputs: { conditioning: graph["12"].inputs.positive, latent: [enc, 0] },
	};
	graph[neg] = {
		class_type: "ReferenceLatent",
		inputs: { conditioning: graph["12"].inputs.negative, latent: [enc, 0] },
	};
	graph["12"].inputs.positive = [pos, 0];
	graph["12"].inputs.negative = [neg, 0];
}

function applyKleinInputs(graph, inputs) {
	if (!graph["4"]?.inputs || !graph["12"]?.inputs) return;
	let text = String(graph["4"].inputs.text ?? "");
	if (!inputs.skipComposeBodyLock) text = withLock(text, COMPOSE_BODY_LOCK);
	if (!inputs.skipLightingLock) text = withLock(text, COMPOSE_LIGHTING_LOCK);
	graph["4"].inputs.text = withKleinRefTags(text);
	if (inputs.image2) wireKleinRef(graph, 2, inputs.image2);
	if (inputs.image3) wireKleinRef(graph, 3, inputs.image3);
	const size = inputs.kleinSize ?? null;
	if (graph["13"]?.inputs) {
		const w = inputs.width ?? size?.width;
		const h = inputs.height ?? size?.height;
		if (w > 0 && h > 0) {
			graph["13"].inputs.width = snap16(w);
			graph["13"].inputs.height = snap16(h);
		}
	}
	if (graph["14"]?.inputs) {
		graph["14"].inputs.width = graph["13"]?.inputs?.width ?? graph["14"].inputs.width;
		graph["14"].inputs.height = graph["13"]?.inputs?.height ?? graph["14"].inputs.height;
		const steps = Number(inputs.steps);
		if (Number.isFinite(steps) && steps > 0) {
			graph["14"].inputs.steps = Math.min(KLEIN_MAX_STEPS, Math.round(steps));
		}
	}
	// Frame extend: keep the plate's pixels and draw only the new margin.
	if (inputs.outpaintMask && graph["17"]?.inputs) {
		graph["30"] = { class_type: "LoadImage", inputs: { image: inputs.outpaintMask } };
		graph["31"] = { class_type: "ImageToMask", inputs: { image: ["30", 0], channel: "red" } };
		graph["32"] = {
			class_type: "VAEEncodeForInpaint",
			inputs: { pixels: ["7", 0], vae: ["3", 0], mask: ["31", 0], grow_mask_by: 8 },
		};
		graph["17"].inputs.latent_image = ["32", 0];
	}
}


const STILL_RECIPE_FIELDS = {
	txt2img: {
		kind: "txt2img",
		seed: ["8", "seed"],
		width: ["7", "width"],
		height: ["7", "height"],
		steps: ["8", "steps"],
		cfg: ["8", "cfg"],
		prompt: ["5", "text"],
	},
	flux2_klein_edit: {
		kind: "compose",
		seed: ["15", "noise_seed"],
		width: ["13", "width"],
		height: ["13", "height"],
		steps: ["14", "steps"],
		prompt: ["4", "text"],
	},
	qwen_image_edit_2511: {
		kind: "compose",
		seed: ["11", "seed"],
		width: ["10", "width"],
		height: ["10", "height"],
		steps: ["11", "steps"],
		prompt: ["8", "prompt"],
	},
};

function graphNumber(graph, spec) {
	if (!spec) return undefined;
	const value = Number(graph?.[spec[0]]?.inputs?.[spec[1]]);
	return Number.isFinite(value) ? value : undefined;
}

/**
 * Read the sampler inputs already written into a still graph.
 * Does not mutate the graph.
 */
export function readStillRecipe(name, graph) {
	const fields = STILL_RECIPE_FIELDS[name];
	if (!fields || !graph) return null;
	const seed = graphNumber(graph, fields.seed);
	const width = graphNumber(graph, fields.width);
	const height = graphNumber(graph, fields.height);
	const steps = graphNumber(graph, fields.steps);
	const cfg = graphNumber(graph, fields.cfg);
	const denoise = graphNumber(graph, fields.denoise);
	const resolution = graphNumber(graph, fields.resolution);
	const promptSpec = fields.prompt;
	const prompt = promptSpec
		? graph?.[promptSpec[0]]?.inputs?.[promptSpec[1]]
		: undefined;
	const recipe = { kind: fields.kind, workflow: name };
	if (seed > 0) recipe.seed = Math.floor(seed);
	if (width > 0) recipe.width = width;
	if (height > 0) recipe.height = height;
	if (steps > 0) recipe.steps = steps;
	if (cfg != null) recipe.cfg = cfg;
	if (denoise != null) recipe.denoise = denoise;
	if (resolution > 0) recipe.resolution = resolution;
	if (typeof prompt === "string" && prompt.trim()) recipe.prompt = prompt;
	if (width > 0 && height > 0) {
		recipe.shape = width === height ? "square" : height > width ? "portrait" : "landscape";
		recipe.ratio = width === height ? "1:1" : width > height ? "16:9" : "9:16";
	}
	return recipe;
}

const RECIPE_POINTER = "/tmp/openreel-recipe-path";

/** Point the in-flight Comfy job at a sidecar file. The sampler never reads it. */
export function armRecipeSidecar(jobId) {
	const id = String(jobId || "job").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80) || "job";
	const path = `/tmp/openreel-recipe-${id}.json`;
	try {
		unlinkSync(path);
	} catch {
		// no previous file
	}
	try {
		writeFileSync(RECIPE_POINTER, path);
	} catch {
		// a failed note must not fail the render
	}
	return path;
}

/**
 * Read the sidecar and leave it armed, for a job that draws twice and may
 * keep the first take: the second draw overwrites the note.
 */
export function peekRecipeSidecar() {
	try {
		const path = readFileSync(RECIPE_POINTER, "utf8").trim();
		if (!path.startsWith("/tmp/openreel-recipe-")) return null;
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

/** Read and delete the sidecar. Missing or unreadable files return null. */
export function takeRecipeSidecar() {
	let path = "";
	try {
		path = readFileSync(RECIPE_POINTER, "utf8").trim();
	} catch {
		path = "";
	}
	try {
		unlinkSync(RECIPE_POINTER);
	} catch {
		// pointer already gone
	}
	if (!path.startsWith("/tmp/openreel-recipe-")) return null;
	let raw = "";
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return null;
	}
	try {
		unlinkSync(path);
	} catch {
		// leftover file is not an input
	}
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

export function applyWorkflowInputs(name, graph, inputs) {
	const map = WORKFLOW_INPUTS[name];
	if (!map || !inputs) return graph;
	for (const [arg, spec] of Object.entries(map)) {
		const value = inputs[arg];
		// A blank field means "leave the graph alone." Writing "" wipes a prompt
		// that another key, such as prompt vs text, already set.
		if (value == null) continue;
		if (typeof value === "string" && !value.trim()) continue;
		const [nodeId, field] = spec;
		if (graph[nodeId]?.inputs) graph[nodeId].inputs[field] = value;
	}
	if (name === "i2v" && inputs.fps != null && graph["3"]?.inputs) {
		graph["3"].inputs.fps = inputs.fps;
	}
	// The 5B draws 24 frames a second whatever fps was asked; saving at 16 would slow it down.
	if (name === "i2v" && isWan5b(inputs.videoModel)) {
		if (graph["2"]?.inputs) graph["2"].inputs.fps = WAN_5B_FPS;
		if (graph["3"]?.inputs) graph["3"].inputs.fps = WAN_5B_FPS;
	}
	if (name === "i2v" && (inputs.endImage || inputs.end_image) && graph["2"]?.inputs) {
		const endName = inputs.endImage || inputs.end_image;
		graph["4"] = { class_type: "LoadImage", inputs: { image: endName } };
		graph["2"].inputs.end_image = ["4", 0];
	}
	if (name === COMPOSE_WORKFLOW) applyKleinInputs(graph, inputs);
	if (name === QWEN_EDIT_2511_WORKFLOW) applyQwenEdit2511Inputs(graph, inputs);
	if (name === "talking_s2v" && inputs.fps != null && graph["3"]?.inputs) {
		graph["3"].inputs.fps = inputs.fps;
	}
	if (name === "txt2img") applyTxt2imgShape(graph, inputs);
	if (name === "i2v") detachT2vLoadImage(graph, inputs);
	return graph;
}

/** Qwen-Image native sizes, capped near 1MP so FP8 + VL-7B fits 24GB. */
function qwenSizeForShape(shape) {
	const s = String(shape ?? "").trim().toLowerCase();
	if (s === "portrait") return { width: 768, height: 1344 };
	if (s === "landscape") return { width: 1344, height: 768 };
	return { width: 1024, height: 1024 };
}

function applyTxt2imgShape(graph, inputs) {
	if (!graph["7"]?.inputs) return;
	if (inputs?.width != null || inputs?.height != null) return;
	const size = qwenSizeForShape(inputs?.shape);
	graph["7"].inputs.width = size.width;
	graph["7"].inputs.height = size.height;
}

/** Wan T2V is text-only. The locked i2v.json still has LoadImage → input.png;
 * leaving that node in when there is no still makes Comfy /prompt 400. */
function wantT2v(backend) {
	const b = String(backend ?? "")
		.trim()
		.toLowerCase()
		.replace(/[-_]/g, "");
	return b === "t2v" || b === "want2v" || b === "want2v14" || b === "text";
}

function detachT2vLoadImage(graph, inputs) {
	const backend = inputs?.backend ?? graph["2"]?.inputs?.backend;
	if (!wantT2v(backend)) return;
	delete graph["1"];
	if (graph["2"]?.inputs) delete graph["2"].inputs.image;
}

function applyFpsToSaveVideo(name, graph, inputs) {
	if (inputs?.fps == null) return;
	if (name === "i2v" && graph["3"]?.inputs) graph["3"].inputs.fps = inputs.fps;
}

function firstSavedFile(historyEntry) {
	const outputs = historyEntry?.outputs ?? {};
	for (const node of Object.values(outputs)) {
		if (!node || typeof node !== "object") continue;
		for (const key of ["images", "gifs", "videos", "files", "mesh", "glb"]) {
			const arr = node[key];
			if (Array.isArray(arr) && arr[0]?.filename) return arr[0];
		}
	}
	return null;
}

function contentTypeFor(filename) {
	const name = String(filename ?? "").toLowerCase();
	if (name.endsWith(".glb") || name.endsWith(".gltf")) return "model/gltf-binary";
	if (name.endsWith(".mp4") || name.endsWith(".webm")) return "video/mp4";
	if (name.endsWith(".webp")) return "image/webp";
	return "image/png";
}

/** Comfy history status.messages is [["execution_error", { exception_message }]]. */
export function formatComfyStatus(messages) {
	if (!Array.isArray(messages) || messages.length === 0) {
		return "comfy prompt error";
	}
	const parts = messages
		.map((m) => {
			const payload = Array.isArray(m) ? (m[1] ?? m[0]) : m;
			if (typeof payload === "string") return payload;
			if (payload && typeof payload === "object") {
				const ex =
					payload.exception_message ||
					payload.message ||
					payload.error ||
					payload.details;
				if (typeof ex === "string" && ex.trim()) return ex.trim();
				try {
					return JSON.stringify(payload);
				} catch {
					return "";
				}
			}
			return payload == null ? "" : String(payload);
		})
		.map((s) => String(s).trim())
		.filter(Boolean);
	return (parts.join("; ") || "comfy prompt error").slice(0, 500);
}

export function comfyInputDir() {
	return join(comfyDir(), "input");
}

export async function writeComfyInput(filename, bytes) {
	const { mkdir, writeFile } = await import("node:fs/promises");
	const dir = comfyInputDir();
	await mkdir(dir, { recursive: true });
	const path = join(dir, filename);
	await writeFile(path, bytes);
	// A later step may pass this path back as a picture (box-guards.mjs).
	allowLocalRefFile(path);
	return path;
}

/**
 * Legacy fallback. Upstream ComfyUI has no `/progress` route, so this 404s on a
 * real box; it stays for forks (and the test double) that do expose one, and as
 * a safety net when the websocket cannot be opened.
 */
export async function readComfySamplerProgress(promptId) {
	try {
		const res = await fetch(`${origin()}/progress`);
		if (!res.ok) return null;
		const body = await res.json();
		const value = Number(body?.value);
		const max = Number(body?.max);
		if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return null;
		const pid = body?.prompt_id ?? body?.promptId ?? null;
		if (promptId && pid && String(pid) !== String(promptId)) return null;
		return { value, max, promptId: pid ?? promptId ?? null };
	} catch {
		return null;
	}
}

export async function fetchComfyView(file) {
	const q = new URLSearchParams({
		filename: file.filename,
		subfolder: file.subfolder ?? "",
		type: file.type ?? "output",
	});
	const res = await fetch(`${origin()}/view?${q}`);
	if (!res.ok) throw new Error(`comfy /view ${res.status}`);
	const bytes = new Uint8Array(await res.arrayBuffer());
	return { bytes, contentType: contentTypeFor(file.filename), filename: file.filename };
}

/**
 * A source the runtime has to copy into Comfy's input folder: an http(s)
 * URL, or a file on this box's disk. Anything else is taken as a name that
 * already sits in that folder. Local paths matter for the interview job,
 * which composes its plate itself and handed LoadImage
 * a plate under /tmp/openreel-interview-…; Comfy only reads its own input
 * directory and answered "Invalid image file" on every interview ever run.
 */
export function isComfyUploadRef(src) {
	if (typeof src !== "string") return false;
	const s = src.trim();
	if (!s) return false;
	if (/^https?:\/\//i.test(s)) return true;
	return (s.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(s)) && existsSync(s);
}

async function readUploadSource(src) {
	// The reference comes from a job's arguments: a URL may not reach this
	// machine or its network, and a file must be one the worker wrote for a job
	// (src/box-guards.mjs), never a profile, a secret or another user's output.
	if (/^https?:\/\//i.test(src)) {
		const res = await guardedFetch(src);
		if (!res.ok) throw new Error(`fetch input image ${res.status}`);
		return Buffer.from(await res.arrayBuffer());
	}
	assertAllowedLocalRef(src);
	const { readFile } = await import("node:fs/promises");
	return Buffer.from(await readFile(src));
}

async function uploadComfyImage(src, filename, canvas = null) {
	let buf = await readUploadSource(src);
	if (canvas?.width > 0 && canvas?.height > 0) {
		buf = Buffer.from(await letterboxStill(buf, canvas.width, canvas.height));
	} else {
		buf = Buffer.from(await fitStillToPixels(buf).catch(() => buf));
	}
	const form = new FormData();
	form.append("image", new Blob([buf]), filename);
	const up = await fetch(`${origin()}/upload/image`, { method: "POST", body: form });
	if (!up.ok) throw new Error(`comfy upload ${up.status}`);
	const body = await up.json().catch(() => ({}));
	return body.name ?? body.filename ?? filename;
}

export async function resolveImageInput(inputs, name) {
	if (!inputs) return inputs;
	let next = { ...inputs };
	const hasPixels =
		Number.isFinite(Number(next.width)) &&
		Number(next.width) > 0 &&
		Number.isFinite(Number(next.height)) &&
		Number(next.height) > 0;
	const hasRatioOrOri = Boolean(
		normalizeSceneRatio(next.ratio) || normalizeSceneOrientation(next.orientation),
	);
	const sized = resolveSceneSize(next);
	// The scene canvas is Wan's frame (832x480 and friends). A compose edit
	// draws at the pixel count of Picture 1, so letterboxing it to that frame
	// threw away the detail a caller composed larger on purpose: the interview
	// plate asked for 1248x720 and came back at 832x480.
	const sceneSized = !isComposeWorkflow(name);
	const canvas =
		sceneSized && (hasPixels || hasRatioOrOri)
			? { width: sized.width, height: sized.height }
			: null;
	const stamp = `${Date.now()}`;
	const src = next.image ?? next.initImage;
	if (isComfyUploadRef(src)) {
		next = { ...next, image: await uploadComfyImage(src, `input-${stamp}.png`, canvas) };
	}
	const endSrc = next.endImage ?? next.end_image;
	if (isComfyUploadRef(endSrc)) {
		next = { ...next, endImage: await uploadComfyImage(endSrc, `end-${stamp}.png`, canvas) };
	}
	const list = Array.isArray(next.images) ? next.images : [];
	for (let i = 0; i < Math.min(3, list.length); i++) {
		const item = list[i];
		if (typeof item !== "string" || !item.trim()) continue;
		const key = `image${i + 1}`;
		next[key] = isComfyUploadRef(item)
			? await uploadComfyImage(item, `ref${i + 1}-${stamp}.png`, i === 0 ? canvas : null)
			: item;
	}
	for (const key of ["image1", "image2", "image3"]) {
		const item = next[key];
		if (isComfyUploadRef(item)) {
			const n = key === "image1" ? 1 : key === "image2" ? 2 : 3;
			next[key] = await uploadComfyImage(
				item,
				`ref${n}-${stamp}.png`,
				key === "image1" ? canvas : null,
			);
		}
	}
	if (isComposeWorkflow(name) && !hasPixels && typeof next.image1 === "string" && !next.image1.startsWith("http")) {
		// No size asked: draw at Picture 1's aspect near one megapixel. The
		// workflow's 768x1024 default would crop a landscape photo.
		const size = await probeComfyInputSize(next.image1);
		const fit = kleinSizeFor(size?.width, size?.height);
		if (fit) next.kleinSize = fit;
	}
	return next;
}

async function probeComfyInputSize(filename) {
	if (!isSafeComfyInputName(filename)) return null;
	return probeImageSize(join(comfyInputDir(), filename));
}

/** Klein draw size for a photo on disk: its aspect, near one megapixel. */
export async function composeSizeForImage(file) {
	const size = await probeImageSize(file);
	return kleinSizeFor(size?.width, size?.height);
}

async function probeImageSize(file) {
	const text = await new Promise((resolve) => {
		const child = spawnFfprobe(
			["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", file],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		child.stdout?.on("data", (d) => {
			out += String(d);
		});
		child.on("exit", () => resolve(out.trim()));
		child.on("error", () => resolve(""));
	});
	const [w, h] = String(text).split("x").map((n) => Number(n));
	if (!w || !h) return null;
	return { width: w, height: h };
}

/**
 * Run one locked workflow and collect its first saved file. `opts.graph` is
 * the locked graph when the caller holds it already (the desktop app bundles
 * them and has no workflows folder); otherwise it is read from this box's.
 */
/**
 * A last change to every graph before /prompt. Only the desktop app sets one
 * (lib/desktop/comfy/variants.ts: the GGUF/bf16 loaders on an Apple chip or
 * an AMD card); a box never does, so its graphs go as built.
 */
let promptTransform = null;
export function setPromptTransform(fn) {
	promptTransform = typeof fn === "function" ? fn : null;
}

export async function runLockedWorkflow(opts) {
	const name = opts.name;
	const path = workflowPath(name);
	if (!opts.graph && !existsSync(path)) throw new Error(`locked workflow missing: ${name}`);
	busy = true;
	try {
		const inputs = await resolveImageInput(opts.inputs ?? {}, name);
		const graph = applyWorkflowInputs(
			name,
			opts.graph ? structuredClone(opts.graph) : JSON.parse(readFileSync(path, "utf8")),
			inputs,
		);
		const stillRecipe = readStillRecipe(name, graph);
		const onProgress =
			typeof opts.onProgress === "function" ? opts.onProgress : null;
		const clientId = randomUUID();
		const tracker = createComfyProgressTracker({ graph, workflow: name });
		let lastProgressKey = "";
		let lastNodeId = null;
		let lastEmitAt = 0;
		let promptId = null;

		const emit = (snap, minGapMs = 0) => {
			if (!onProgress || !snap) return;
			const key = `${snap.label}|${snap.value ?? ""}/${snap.max ?? ""}|${Math.round(
				snap.fraction * 1000,
			)}`;
			if (key === lastProgressKey) return;
			// A node change or a filled bar is the shape of the run; intermediate
			// steps are only detail, so they are the ones worth dropping.
			const structural =
				snap.nodeId !== lastNodeId ||
				(snap.value != null && snap.max != null && snap.value >= snap.max);
			const at = Date.now();
			if (!structural && minGapMs > 0 && at - lastEmitAt < minGapMs) return;
			lastProgressKey = key;
			lastNodeId = snap.nodeId;
			lastEmitAt = at;
			try {
				onProgress(snap);
			} catch {
				// progress is best-effort
			}
		};

		// Open before /prompt: Comfy addresses progress frames to a client_id
		// that must already own a socket, or they are dropped.
		const ws = openComfyProgressSocket({
			origin: origin(),
			clientId,
			log: (m) => console.warn(m),
			onEvent: (event) => {
				if (event.promptId && promptId && event.promptId !== promptId) return;
				// Throttle: a 20-step sampler is cheap, a 1000-tile decode is not.
				emit(tracker.onEvent(event), 250);
			},
		});

		// A cancel from the job's row stops the sampler now: Comfy's /interrupt
		// ends the running prompt, and the poll below ends this call.
		const offCancel = onJobCancel(() => {
			void interruptComfy();
		});
		try {
			throwIfJobCancelled();
			await waitForComfySocket(ws);
			const res = await fetch(`${origin()}/prompt`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ prompt: promptTransform ? promptTransform(graph) : graph, client_id: clientId }),
			});
			if (!res.ok) {
				const body = await res.text().catch(() => "");
				throw new Error(
					`comfy /prompt ${res.status}${body ? `: ${body.slice(0, 400)}` : ""}`,
				);
			}
			({ prompt_id: promptId } = await res.json());
			if (!promptId) throw new Error("comfy /prompt missing prompt_id");
			const deadline = Date.now() + (opts.timeoutMs ?? 20 * 60_000);
			let entry = null;
			while (Date.now() < deadline) {
				throwIfJobCancelled();
				if (onProgress) {
					if (ws.frames > 0) {
						// Republish on the poll tick so the warm-up crawl keeps
						// moving while a node loads weights in silence.
						emit(tracker.snapshot());
					} else {
						const sampler = await readComfySamplerProgress(promptId);
						if (sampler) {
							emit({
								fraction: sampler.value / sampler.max,
								value: sampler.value,
								max: sampler.max,
								label: comfyProgressMessage(name, sampler.value, sampler.max),
								nodeId: null,
								nodeClass: null,
							});
						}
					}
				}
				const hist = await fetch(`${origin()}/history/${promptId}`);
				if (hist.ok) {
					const body = await hist.json();
					const cur = body?.[promptId];
					if (cur) {
						const st = cur.status;
						const done =
							st?.completed === true ||
							st?.status_str === "success" ||
							st?.status_str === "error" ||
							(!st && firstSavedFile(cur));
						if (done) {
							entry = cur;
							break;
						}
					}
				}
				await new Promise((r) => setTimeout(r, 1000));
			}
			if (!entry) throw new Error("comfy prompt timed out");
			const collected = await collectWorkflowResult(entry);
			if (stillRecipe) collected.generationRecipe = stillRecipe;
			return collected;
		} finally {
			offCancel();
			ws.close();
		}
	} finally {
		busy = false;
	}
}

/** Stop the prompt Comfy is running; the queue of waiting prompts stays. */
export async function interruptComfy() {
	try {
		await fetch(`${origin()}/interrupt`, { method: "POST" });
	} catch {
		// Comfy down: nothing to interrupt.
	}
}

async function collectWorkflowResult(entry) {
	if (entry.status?.status_str === "error") {
		throw new Error(formatComfyStatus(entry.status?.messages));
	}
	const file = firstSavedFile(entry);
	if (!file) {
		return { history: entry, bytes: null, contentType: null, filename: null };
	}
	const artifact = await fetchComfyView(file);
	return { history: entry, ...artifact };
}
