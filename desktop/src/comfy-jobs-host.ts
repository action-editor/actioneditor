/**
 * The box's own job code, run by the app (the desktop ComfyUI plan,
 * stage 7). A box runs `runStillJob` (workers/ai-image-video/src/still-job.mjs)
 * with its ComfyUI, its /opt folder, its face venv and its FFmpeg; here the same
 * function gets the computer's:
 *
 * | The box uses                         | The host gives it                                     |
 * |--------------------------------------|-------------------------------------------------------|
 * | `runLockedWorkflow({ name })`        | the same call with the graph bundled into the app     |
 * | /opt (models, venvs)                 | EC_OPT_ROOT = <app data>/box-opt (opt-path.mjs)        |
 * | /app/scripts/*.py                    | EC_SCRIPTS_DIR, written from the app's bundle         |
 * | /opt/face-venv (install-face-venv.sh)| the same pins in <root>/face-venv, made with the uv    |
 * |                                      | of the app's own ComfyUI                              |
 * | ffmpeg on PATH                       | the app's FFmpeg first on PATH                        |
 * | nudity gate                          | its model is never fetched here, so the gate skips (D3)|
 *
 * The face models (YuNet, AuraFace, CLIP) and MediaPipe's segmenter download
 * on first use into the root, checked against the boxes' sizes and checksums
 * (face-models.mjs).
 *
 * The box's vision model (Qwen3-VL 8B) comes from the "Picture checks" row
 * into <root>/llm, where opt-path.mjs maps /opt/llm, and runs on the app's own
 * llama-server (native/helpers.ts), handed to llm-runtime.mjs as an outside
 * server. A box's 24 GB card holds both; a desktop card may not, so the host
 * keeps one at a time, as a box's GPU modes do: ComfyUI's models are freed
 * before the vision model loads, and the vision model stops before the next
 * graph. Without it the host takes only the variants that never read a still
 * (fleet-job.ts stillNeedsVision).
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { VISION_MODEL_FILES } from "../../lib/desktop/comfy/features";
import { imageSize } from "../../lib/desktop/comfy/job-api";
import { managedPaths } from "../../lib/desktop/comfy/managed-install";
import { planWanI2v, WAN_BUILTIN_I2V_WORKFLOW, wanBuiltinI2vGraph } from "../../lib/desktop/comfy/wan-builtin";
import { planWan5b, WAN_5B_WORKFLOW, wan5bGraph } from "../../lib/desktop/comfy/wan-5b";
import { planWanS2v, WAN_S2V_WORKFLOW, wanS2vGraph, wavSeconds } from "../../lib/desktop/comfy/wan-s2v-builtin";
import faceBoxPy from "../../workers/ai-image-video/scripts/face-box.py";
import mouthStatePy from "../../workers/ai-image-video/scripts/mouth-state.py";
import subjectMattePy from "../../workers/ai-image-video/scripts/subject-matte.py";
import ttsVisemesPy from "../../workers/ai-image-video/scripts/tts-visemes.py";
import kleinWorkflow from "../../workers/ai-image-video/comfy/workflows/flux2_klein_edit.json";
import txt2imgWorkflow from "../../workers/ai-image-video/comfy/workflows/txt2img.json";
import { runLockedWorkflow, setComfyOrigin, writeComfyInput } from "../../workers/ai-image-video/src/comfy-runtime.mjs";
import { wrapLockedWorkflow } from "../../workers/ai-image-video/src/comfy-progress.mjs";
import { interviewResult, runInterviewJob } from "../../workers/ai-image-video/src/interview-job.mjs";
import { runSceneJob } from "../../workers/ai-image-video/src/comfy-jobs.mjs";
import { sceneResult } from "../../workers/ai-image-video/src/scene-result.mjs";
import { bundleEntries } from "../../workers/ai-image-video/src/stack-plan.mjs";
import { setExternalLlm } from "../../workers/ai-image-video/src/llm-runtime.mjs";
import { runStillJob } from "../../workers/ai-image-video/src/still-job.mjs";
import { defaultManagedFolder, managedState } from "./comfy-managed";
import { uploadToComfy, wanGraphToMp4 } from "./comfy-wan-run";
import { hostSynthSpeech } from "./kokoro-host";
import { log } from "./log";
import { speechToWav } from "./native/frames-video";
import { llmKey, llmPort, llmRunningFile, programPath, startLlm, stopLlm } from "./native/helpers";
import { ffmpegProgram } from "./native/openh264";
import { detectH264Encoder } from "./native/h264";
import { h264EncodeArgs } from "../../lib/desktop/node/media-operations";

/** install-face-venv.sh's pins; test/desktop-comfy-jobs-host.test.ts keeps them equal. */
export const FACE_VENV_PINS = ["numpy==1.26.4", "onnxruntime==1.20.1", "opencv-python-headless==4.9.0.80", "ai-edge-litert==2.4.0"] as const;

/** The workflows the still job names, as the app bundles them. */
const GRAPHS: Readonly<Record<string, unknown>> = { txt2img: txt2imgWorkflow, flux2_klein_edit: kleinWorkflow };

const SCRIPTS: Readonly<Record<string, string>> = {
	"face-box.py": faceBoxPy,
	"mouth-state.py": mouthStatePy,
	"subject-matte.py": subjectMattePy,
	"tts-visemes.py": ttsVisemesPy,
};

export const hostRoot = () => path.join(app.getPath("userData"), "box-opt");
const venvPython = () => path.join(hostRoot(), "face-venv", process.platform === "win32" ? "Scripts\\python.exe" : "bin/python");

/** Whether the host can take still variants now: the face venv is made. */
export function hostReady(): boolean {
	return fs.existsSync(venvPython());
}

/** The vision model's files where the box code looks for them (/opt/llm under the root). */
function visionFiles(): { model: string; mmproj: string } {
	const at = (f: (typeof VISION_MODEL_FILES)[number]) => path.join(hostRoot(), f.folder, f.name);
	const mmproj = VISION_MODEL_FILES.find((f) => f.name.startsWith("mmproj"));
	const model = VISION_MODEL_FILES.find((f) => f !== mmproj);
	if (!model || !mmproj) throw new Error("stack-plan has no qwen3vl-8b rows");
	return { model: at(model), mmproj: at(mmproj) };
}

/** Whether "Picture checks" is installed: both files, and the app's llama-server to run them. */
export function visionInstalled(): boolean {
	const files = visionFiles();
	return Boolean(programPath("llama", "llama-server")) && fs.existsSync(files.model) && fs.existsSync(files.mmproj);
}

/** The bytes "Picture checks" still has to fetch; null when this copy of the app has no llama-server. */
export function visionDownloadBytes(): number | null {
	if (!programPath("llama", "llama-server")) return null;
	return VISION_MODEL_FILES.filter((f) => !fs.existsSync(path.join(hostRoot(), f.folder, f.name))).reduce((sum, f) => sum + f.minBytes, 0);
}

/** llama-server flags the boxes start the vision model with (llm-runtime.mjs llamaArgs). */
export const VISION_LLM_ARGS = ["--jinja", "-c", "4096", "--cache-type-k", "q4_0", "--cache-type-v", "q4_0"] as const;

/** The ComfyUI the running job uses: its models are freed before the vision model loads. */
let comfyOrigin: string | null = null;

const visionRunning = () => llmRunningFile() === visionFiles().model;

function stopVision(): void {
	if (visionRunning()) stopLlm();
}

/** llm-runtime.mjs's outside server: the vision model on the app's llama-server. */
const visionServer = {
	async start({ withMmproj }: { withMmproj: boolean }): Promise<{ origin: string; apiKey: string }> {
		if (!withMmproj) throw new Error("This computer runs only the vision model for the box's job code.");
		const files = visionFiles();
		if (!visionRunning() && comfyOrigin) {
			await fetch(`${comfyOrigin}/free`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ unload_models: true, free_memory: true }),
				signal: AbortSignal.timeout(10_000),
			}).catch(() => {});
		}
		await startLlm(files.model, { mmproj: files.mmproj, args: [...VISION_LLM_ARGS] });
		const port = llmPort();
		if (!port) throw new Error("The vision model stopped as it started.");
		return { origin: `http://127.0.0.1:${port}`, apiKey: llmKey };
	},
};

let envSet = false;

/**
 * The box asks NVENC for constant quality; the app's encoders take a bitrate.
 * High enough for the interview's 1080p finish (Wan's 832x480 upscaled twice).
 */
const HOST_H264_BITRATE = "16M";

/** Point the box code at this computer. Idempotent; read by the box modules at use time. */
function useHostEnvironment(): void {
	const root = hostRoot();
	const scripts = path.join(root, "scripts");
	fs.mkdirSync(scripts, { recursive: true });
	for (const [name, text] of Object.entries(SCRIPTS)) {
		const file = path.join(scripts, name);
		if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) fs.writeFileSync(file, text);
	}
	if (envSet) return;
	process.env.EC_OPT_ROOT = root;
	process.env.EC_SCRIPTS_DIR = scripts;
	process.env.FACE_BOX_PYTHON = venvPython();
	setExternalLlm(visionServer);
	const ffmpeg = ffmpegProgram();
	if (ffmpeg) {
		process.env.PATH = `${path.dirname(ffmpeg.file)}${path.delimiter}${process.env.PATH ?? ""}`;
		// Linux and Windows "N": FFmpeg loads Cisco's OpenH264 from the app's folder (native/openh264.ts).
		if (ffmpeg.env?.LD_LIBRARY_PATH) process.env.LD_LIBRARY_PATH = ffmpeg.env.LD_LIBRARY_PATH;
		// The box code encodes with NVENC (h264-encode.mjs); here, with the encoder this computer has.
		const encoder = detectH264Encoder(ffmpeg);
		if (encoder) process.env.EC_H264_ARGS = JSON.stringify(h264EncodeArgs(encoder, HOST_H264_BITRATE));
		// No ffprobe in the app's FFmpeg: the box code asks a stand-in (ffprobe-run.mjs).
		const probe = path.join(hostRoot(), "scripts", "ffprobe-lite.cjs");
		fs.mkdirSync(path.dirname(probe), { recursive: true });
		fs.copyFileSync(path.join(__dirname, "ffprobe-lite.cjs"), probe);
		process.env.EC_FFPROBE_SCRIPT = probe;
		process.env.EC_FFPROBE_FFMPEG = ffmpeg.file;
	}
	envSet = true;
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		let tail = "";
		const keep = (d: Buffer) => {
			tail = (tail + String(d)).slice(-2000);
		};
		child.stdout?.on("data", keep);
		child.stderr?.on("data", keep);
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(file)} ${args[0]} failed (${code}): ${tail.trim().slice(-400)}`))));
	});
}

let making: Promise<void> | null = null;

/**
 * Make the face venv with the uv the app's own ComfyUI installed: Python 3.11
 * and install-face-venv.sh's pins, apart from ComfyUI's packages.
 */
export function ensureFaceVenv(): Promise<void> {
	if (hostReady()) return Promise.resolve();
	making ??= (async () => {
		const folder = managedState()?.folder ?? defaultManagedFolder();
		const paths = managedPaths(path.resolve(folder), process.platform);
		if (!fs.existsSync(paths.uv)) throw new Error("Install the app's own ComfyUI first: its uv makes the face tools' Python.");
		const venv = path.join(hostRoot(), "face-venv");
		const env: NodeJS.ProcessEnv = { ...process.env, UV_CACHE_DIR: paths.cache, UV_PYTHON_INSTALL_DIR: paths.pythonDir, UV_NO_CONFIG: "1", UV_PYTHON_PREFERENCE: "only-managed" };
		fs.mkdirSync(hostRoot(), { recursive: true });
		log("local-ai", "making the face tools' Python (uv, 3.11)");
		await run(paths.uv, ["venv", "--python", "3.11", venv], env);
		await run(paths.uv, ["pip", "install", "--python", venvPython(), ...FACE_VENV_PINS], env);
		log("local-ai", "face tools' Python ready");
	})().finally(() => {
		making = null;
	});
	return making;
}

export interface HostedStill {
	mode: "compose" | "txt2img";
	backgroundRemoved: boolean;
	discarded: Record<string, unknown>[];
	generationRecipe: Record<string, unknown> | null;
	kept: { bytes: Uint8Array; nsfw: boolean; face: number | null; body: number | null; png: boolean }[];
}

async function fetchBytes(url: string): Promise<Uint8Array> {
	const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!res.ok) throw new Error(`A picture could not be downloaded (${res.status}).`);
	const bytes = new Uint8Array(await res.arrayBuffer());
	if (bytes.byteLength > 50 * 1024 * 1024) throw new Error("A picture is larger than 50 MB.");
	return bytes;
}

/** One account still job, the box's way, on the ComfyUI at `origin`. */
export async function runHostedStill(
	job: { jobId: string; tool: string; args: Record<string, unknown> },
	origin: string,
	onProgress: (percent: number, message: string) => void,
): Promise<HostedStill> {
	if (!hostReady()) throw new Error("The face tools' Python is not made yet.");
	useHostEnvironment();
	setComfyOrigin(origin);
	comfyOrigin = origin;
	try {
		return (await runStillJob(job, {
			runLockedWorkflow: (opts: { name: string; inputs?: Record<string, unknown>; timeoutMs?: number }) => {
				const graph = GRAPHS[opts.name];
				if (!graph) throw new Error(`The app has no workflow named ${opts.name}.`);
				// The card goes back to ComfyUI.
				stopVision();
				return runLockedWorkflow({ ...opts, graph });
			},
			fetchBytes,
			reportProgress: (p: { progress?: number; message?: string }) => onProgress(Math.max(0, Math.min(100, Number(p?.progress) || 0)), String(p?.message ?? "")),
		})) as HostedStill;
	} finally {
		stopVision();
		comfyOrigin = null;
	}
}

// ─── Street interview (stage 7, D19) ────────────────────────────────────────

/**
 * The box's `runInterviewJob` (interview-job.mjs) with this computer's parts:
 *
 * | The box uses                                  | The host gives it                                        |
 * |-----------------------------------------------|----------------------------------------------------------|
 * | locked `i2v`, `talking_s2v` (our pack's nodes) | ComfyUI's own Wan nodes (wan-builtin.ts, wan-s2v-builtin.ts), frames joined by the app |
 * | locked `txt2img`, `flux2_klein_edit`           | the same graphs, bundled                                 |
 * | tts-synth.py (kokoro_onnx, eSpeak NG)          | the app's Kokoro without eSpeak (kokoro-host.ts)         |
 * | Real-ESRGAN in /opt/realesrgan                 | Local AI's Upscale helper                                |
 * | /opt/ambient-beds                              | the same files under the host's root                     |
 * | h264_nvenc                                     | this computer's encoder (EC_H264_ARGS)                   |
 *
 * It runs on one computer: no lines across boxes (no spawnJobs) and no
 * shared still cache. No frame interpolation, as on a box: RIFE was
 * removed (D20). Off until an interview has passed on a box (D19):
 * fleet-job.ts INTERVIEW_ON_DESKTOP.
 */

export interface InterviewHostParts {
	/** Local AI's Upscale helper. */
	esrgan: { bin: string; models: string } | null;
}

const bedsDir = () => path.join(hostRoot(), "ambient-beds");

/** The boxes' ambient beds (stack-plan bundle ambient-beds): fetched ones by url, ours from the app's dist/beds. */
function bedRows(): { name: string; url?: string; local?: string; minBytes: number }[] {
	return (bundleEntries("ambient-beds") as { absPath?: string; url?: string; localFile?: string; minBytes?: number }[])
		.filter((row) => row.absPath && (row.url || row.localFile))
		.map((row) => ({
			name: path.basename(String(row.absPath)),
			url: row.url,
			local: row.localFile ? path.join(__dirname, "beds", path.basename(row.localFile)) : undefined,
			minBytes: Number(row.minBytes) || 0,
		}));
}

const bedsInstalled = () => bedRows().every((row) => fs.existsSync(path.join(bedsDir(), row.name)));

/** The ambient beds: what the Interview row downloads. */
export function interviewToolsInstalled(): boolean {
	return bedsInstalled();
}

/** What the Interview row still has to fetch. */
export function interviewDownloadBytes(): number {
	let bytes = 0;
	for (const row of bedRows()) if (row.url && !fs.existsSync(path.join(bedsDir(), row.name))) bytes += row.minBytes;
	return bytes;
}

async function fetchChecked(url: string, sha256: string | null, minBytes: number): Promise<Buffer> {
	for (let attempt = 0; ; attempt++) {
		// Wikimedia answers 429 to a quick run of requests: wait as it asks, a few times.
		const res = await fetch(url, { headers: { "user-agent": "ActionEditorDesktop/1.0" }, redirect: "follow", signal: AbortSignal.timeout(10 * 60_000) });
		if (res.status === 429 && attempt < 4) {
			const wait = Math.min(60, Number(res.headers.get("retry-after")) || 5 * (attempt + 1));
			await res.body?.cancel();
			await new Promise((r) => setTimeout(r, wait * 1000));
			continue;
		}
		if (!res.ok) throw new Error(`${path.basename(new URL(url).pathname)}: the download answered ${res.status}`);
		const bytes = Buffer.from(await res.arrayBuffer());
		if (bytes.byteLength < minBytes) throw new Error(`${path.basename(new URL(url).pathname)} is smaller than it should be`);
		if (sha256 && createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`${path.basename(new URL(url).pathname)} did not match its checksum`);
		return bytes;
	}
}

let installingInterview: Promise<void> | null = null;

/** The Interview row's download: the ambient beds the boxes use. */
export function installInterviewTools(onProgress: (done: number, total: number) => void): Promise<void> {
	installingInterview ??= (async () => {
		const total = interviewDownloadBytes();
		let done = 0;
		const step = (bytes: number) => {
			done += bytes;
			onProgress(done, total);
		};
		fs.mkdirSync(bedsDir(), { recursive: true });
		for (const row of bedRows()) {
			const dest = path.join(bedsDir(), row.name);
			if (fs.existsSync(dest)) continue;
			if (row.local) {
				fs.copyFileSync(row.local, dest);
				continue;
			}
			const bytes = await fetchChecked(String(row.url), null, row.minBytes);
			fs.writeFileSync(`${dest}.part`, bytes);
			fs.renameSync(`${dest}.part`, dest);
			step(row.minBytes);
		}
		log("local-ai", "interview tools ready (ambient beds)");
	})().finally(() => {
		installingInterview = null;
	});
	return installingInterview;
}

/** A picture the box code names: a file here, a URL, or a name in ComfyUI's input folder. */
async function pictureBytes(ref: unknown, origin: string): Promise<Uint8Array> {
	const src = String(ref ?? "").trim();
	if (!src) throw new Error("The scene has no picture to animate.");
	if (path.isAbsolute(src) && fs.existsSync(src)) return new Uint8Array(fs.readFileSync(src));
	if (/^https?:\/\//i.test(src)) return fetchBytes(src);
	const res = await fetch(`${origin}/view?${new URLSearchParams({ filename: src, type: "input" })}`);
	if (!res.ok) throw new Error(`ComfyUI has no input picture ${src} (${res.status}).`);
	return new Uint8Array(await res.arrayBuffer());
}

/**
 * The boxes' `i2v` and `talking_s2v` on ComfyUI's own Wan nodes. The plans are
 * the ones parity-tested against the boxes' nodes (wan-builtin.ts,
 * wan-s2v-builtin.ts); the answer is the box's: the MP4's bytes.
 */
/** Whether this Mac animates on the Wan 5B (wan-5b.ts, D13); comfy.ts sets it from the checklist. */
let wan5bNow: () => boolean = () => false;
export function setWan5bCheck(check: () => boolean): void {
	wan5bNow = check;
}

/** Whether Fast previews (the draft distill pair) is ready; comfy.ts sets it from the checklist. */
let draftLoraReady: () => Promise<boolean> = async () => false;
export function setDraftLoraCheck(check: () => Promise<boolean>): void {
	draftLoraReady = check;
}

async function runBuiltInWan(
	name: "i2v" | "talking_s2v",
	inputs: Record<string, unknown>,
	origin: string,
	dir: string,
	onProgress?: (snap: Record<string, unknown>) => void,
): Promise<{ bytes: Uint8Array; contentType: string }> {
	const id = randomBytes(6).toString("hex");
	const picture = await pictureBytes(inputs.image ?? inputs.initImage, origin);
	const size = imageSize(picture.subarray(0, 256 * 1024));
	if (!size) throw new Error("Could not read the scene's picture.");
	const num = (v: unknown) => (Number(v) > 0 ? Number(v) : null);
	const prompt = String(inputs.motionPrompt ?? inputs.prompt ?? "");
	const shape = { width: num(inputs.width), height: num(inputs.height), ratio: String(inputs.ratio ?? ""), orientation: String(inputs.orientation ?? "") };
	const image = await uploadToComfy(origin, picture, `ae-host-${id}.png`);
	const out = path.join(dir, `${name}-${id}.mp4`);
	if (name === "i2v" && wan5bNow()) {
		// A small Mac's 5B: no end frame (the account route sends those jobs elsewhere).
		if (inputs.endImage ?? inputs.end_image) throw new Error("An end frame needs the Wan 14B; this Mac runs the 5B.");
		const plan = planWan5b({
			prompt,
			durationSec: num(inputs.durationSec),
			quality: String(inputs.quality ?? ""),
			seed: num(inputs.seed),
			...shape,
			imageWidth: size.width,
			imageHeight: size.height,
		});
		await wanGraphToMp4({ origin, name: WAN_5B_WORKFLOW, graph: wan5bGraph(plan, image, `action_editor_host_i2v5b_${id}`), fps: plan.fps, size: plan, dir, out, timeoutMs: 60 * 60_000, onProgress });
	} else if (name === "i2v") {
		const plan = planWanI2v({
			prompt,
			durationSec: num(inputs.durationSec),
			fps: num(inputs.fps),
			quality: String(inputs.quality ?? ""),
			seed: num(inputs.seed),
			...shape,
			imageWidth: size.width,
			imageHeight: size.height,
			draftLora: await draftLoraReady().catch(() => false),
		});
		// An end frame (the caller's, or a stand-up or shot-change still the box's code drew) the clip travels to.
		const endRef = inputs.endImage ?? inputs.end_image;
		const end = endRef ? await uploadToComfy(origin, await pictureBytes(endRef, origin), `ae-host-${id}-end.png`) : null;
		await wanGraphToMp4({ origin, name: WAN_BUILTIN_I2V_WORKFLOW, graph: wanBuiltinI2vGraph(plan, image, `action_editor_host_i2v_${id}`, end), fps: plan.fps, size: plan, dir, out, timeoutMs: 60 * 60_000, onProgress });
	} else {
		const speech = String(inputs.audioPath ?? "");
		if (!speech || !fs.existsSync(speech)) throw new Error("The talking scene's speech is not on this computer.");
		const wav = path.join(dir, `s2v-${id}.wav`);
		await speechToWav(speech, wav);
		const wavBytes = fs.readFileSync(wav);
		const audioSec = wavSeconds(wavBytes);
		if (!audioSec || audioSec < 0.2) throw new Error("The speech is empty.");
		const plan = planWanS2v({
			prompt,
			audioSec,
			durationSec: num(inputs.durationSec),
			quality: String(inputs.quality ?? ""),
			seed: num(inputs.seed),
			...shape,
			imageWidth: size.width,
			imageHeight: size.height,
		});
		const audio = await uploadToComfy(origin, wavBytes, `ae-host-${id}.wav`, "audio/wav");
		// The clip carries the speech as it was spoken, not the 16 kHz copy S2V listens to.
		await wanGraphToMp4({ origin, name: WAN_S2V_WORKFLOW, graph: wanS2vGraph(plan, image, audio, `action_editor_host_s2v_${id}`), saveNode: "90", fps: plan.fps, size: plan, dir, out, audio: speech, timeoutMs: 90 * 60_000, onProgress });
	}
	return { bytes: new Uint8Array(fs.readFileSync(out)), contentType: "video/mp4" };
}

/**
 * The box's locked workflows on this computer: `i2v` and `talking_s2v` on
 * ComfyUI's own Wan nodes (an end frame included), `txt2img` and the klein
 * edit as the bundled graphs. The card goes back to ComfyUI first.
 */
function boxWorkflows(origin: string, dir: string) {
	return (opts: { name: string; inputs?: Record<string, unknown>; timeoutMs?: number; onProgress?: (snap: Record<string, unknown>) => void }) => {
		stopVision();
		if (opts.name === "i2v" || opts.name === "talking_s2v") {
			return runBuiltInWan(opts.name, opts.inputs ?? {}, origin, dir, opts.onProgress);
		}
		const graph = GRAPHS[opts.name];
		if (!graph) throw new Error(`The app has no workflow named ${opts.name}.`);
		return runLockedWorkflow({ ...opts, graph });
	};
}

/** A file the box's code wrote on this computer, else a download. */
const localOrFetch = (ref: string): Promise<Uint8Array> =>
	path.isAbsolute(ref) && fs.existsSync(ref) ? Promise.resolve(new Uint8Array(fs.readFileSync(ref))) : fetchBytes(ref);

async function freeComfyAt(origin: string): Promise<void> {
	await fetch(`${origin}/free`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ unload_models: true, free_memory: true }),
		signal: AbortSignal.timeout(10_000),
	}).catch(() => {});
}

/**
 * One account Animate image, the box's way (stage 7): the box's own
 * `runSceneJob`, so a stand-up or a shot change draws its still with klein and
 * the clip travels to it, a `continueFrom` starts from the clip's last frame,
 * and the posture is read by the face tools, as on a box. A talking scene
 * (fleet-job.ts desktopRunsTalkingScene) runs the same function: its lines are
 * spoken with the app's Kokoro, its start still's mouth closed with klein, and
 * S2V draws it on ComfyUI's own nodes, in as many chunks as the line needs. The result is the
 * box's (scene-result.mjs); its parts go under the job's upload link.
 */
export async function runHostedScene(
	job: { jobId: string; tool: string; args: Record<string, unknown> },
	origin: string,
	io: {
		onProgress: (progress: Record<string, unknown>) => void;
		uploadPart: (part: string, bytes: Uint8Array, contentType: string, ext: string) => Promise<string | null>;
		uploadMain: (bytes: Uint8Array, contentType: string) => Promise<string | null>;
	},
): Promise<Record<string, unknown>> {
	if (!hostReady()) throw new Error("The face tools' Python is not made yet.");
	useHostEnvironment();
	setComfyOrigin(origin);
	comfyOrigin = origin;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-scene-"));
	try {
		const produced = await runSceneJob(job, {
			runLockedWorkflow: wrapLockedWorkflow(boxWorkflows(origin, dir), io.onProgress),
			fetchBytes: localOrFetch,
			writeComfyInput,
			freeComfy: () => freeComfyAt(origin),
			reportProgress: (p: Record<string, unknown>) => io.onProgress(p),
			// A talking scene's lines in the app's Kokoro (no eSpeak), as the interview speaks them.
			synthSpeech: hostSynthSpeech(venvPython(), path.join(hostRoot(), "scripts")),
		});
		const result = await sceneResult(produced, { tool: job.tool, uploadMain: io.uploadMain, uploadPart: io.uploadPart });
		return { ...result, ranOn: "desktop" };
	} finally {
		stopVision();
		comfyOrigin = null;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * One account interview, the box's way. `uploadPart` puts a named part under
 * the job's upload link; `uploadMain` the video itself. Answers the row's
 * result, built by the box's own interviewResult.
 */
export async function runHostedInterview(
	job: { jobId: string; tool: string; args: Record<string, unknown> },
	origin: string,
	parts: InterviewHostParts,
	io: {
		onProgress: (progress: Record<string, unknown>) => void;
		uploadPart: (part: string, bytes: Uint8Array, contentType: string, ext: string) => Promise<string | null>;
		uploadMain: (bytes: Uint8Array, contentType: string) => Promise<string | null>;
	},
): Promise<Record<string, unknown>> {
	if (!hostReady()) throw new Error("The face tools' Python is not made yet.");
	if (!interviewToolsInstalled()) throw new Error("Interviews need the ambient beds (the Interview row).");
	useHostEnvironment();
	process.env.AMBIENT_BEDS_DIR = bedsDir();
	if (parts.esrgan) {
		process.env.REALESRGAN_BIN = parts.esrgan.bin;
		process.env.REALESRGAN_MODELS = parts.esrgan.models;
	}
	setComfyOrigin(origin);
	comfyOrigin = origin;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-interview-"));
	try {
		const interview = (await runInterviewJob(job, {
			// ComfyUI's step-by-step progress inside each line, mapped into the workflow's band as a box's controller does.
			runLockedWorkflow: wrapLockedWorkflow(boxWorkflows(origin, dir), io.onProgress),
			fetchBytes: localOrFetch,
			writeComfyInput,
			freeComfy: () => freeComfyAt(origin),
			reportProgress: (p: Record<string, unknown>) => io.onProgress(p),
			uploadPart: io.uploadPart,
			synthSpeech: hostSynthSpeech(venvPython(), path.join(hostRoot(), "scripts")),
		})) as Record<string, unknown> & { bytes?: Uint8Array };
		if (!interview?.bytes?.byteLength) throw new Error("The interview finished without a video.");
		const result = await interviewResult(interview, { tool: job.tool, uploadMain: io.uploadMain, uploadPart: io.uploadPart });
		if (!result) throw new Error("The interview was made but could not be uploaded.");
		return { ...result, ranOn: "desktop" };
	} finally {
		stopVision();
		comfyOrigin = null;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
