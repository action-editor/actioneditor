/**
 * Control panel for a user's own Lightning GPU studio.
 *
 * Jobs run on this machine. ChatGPT and Zapier call /mcp or /api/v1/jobs
 * with a key created here. The key can sit in the URL (/mcp?key=lg_… or
 * /mcp/lg_…) because ChatGPT often has no header field. Action Editor
 * is optional.
 *
 * Workflows are read from workers/ai-image-video/comfy/workflows (git is the source
 * of truth). Update copies that directory onto the studio.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allowLocalRefRoots, assertAllowedLocalRef, guardedFetch } from "../ai-image-video/src/box-guards.mjs";
import { composeWorkflowName } from "../ai-image-video/src/comfy-bundle-status.mjs";
import { uploadJobArtifact } from "../ai-image-video/src/artifact-upload.mjs";
import { applyWorkflowInputs, composeSizeForImage, isComposeWorkflow, readComfyEnvOverrides } from "../ai-image-video/src/comfy-runtime.mjs";
import { extendEditedStill, removeStillBackground, splitReferenceRoles } from "../ai-image-video/src/frame-extend.mjs";
import { runMeshJob, runProductMeshJob, runSceneJob } from "../ai-image-video/src/comfy-jobs.mjs";
import { runStillJob, uploadStillKeepers } from "../ai-image-video/src/still-job.mjs";
import { runInterviewJob } from "../ai-image-video/src/interview-job.mjs";
import { chooseReferenceUrls } from "../ai-image-video/src/reference-choose.mjs";
import { pickBackgroundIndex, splitGeneratePrompt } from "../ai-image-video/src/reference-pick.mjs";
import { backgroundMode, chooseFramePlan, frameFit, resolveStillSize, resolveVideoSize } from "./frame-size.mjs";
import { appInterviewArgs, localFilePath, localFileUrl, partFileName } from "./app-jobs.mjs";
import { createConnections } from "./connections.mjs";
import { downloadStatus, groupsForJob, holdDownload, waitForModels } from "./model-download.mjs";
import { certDaysLeft, issueIpCertificate, LETSENCRYPT, LETSENCRYPT_STAGING, LETSENCRYPT_TERMS, needsRenewal, newAccountKeyPem } from "./acme-ip.mjs";
import { ec2InstanceId, ec2PublicIp, editorCatalog, editorCors, pageAssets, pageForHost, instanceIdSignIn, panelHost, VENDOR_FILES, pageLangFor, withPageText } from "./panel-host.mjs";
import { runBlenderPython } from "../ai-image-video/src/blender-spawn.mjs";
import { h264Args } from "../ai-image-video/src/h264-encode.mjs";
import { answerWithinMs, createQuiet, createQuietLoop, isLastWrite, patchUntilAnswered } from "../ai-image-video/src/wake-cadence.mjs";
import {
	fleetJobResult,
	fleetKindForAccountJob,
	mcpInputSchema,
	mcpScalarInputs,
	mediaExtension,
	prepareSceneInputs,
	roomPhotosFromList,
	sceneAccountSummary,
	sceneStillUrls,
	translationSlots,
	upscalePlan,
	upscaleSummary,
	wantsReferenceClip,
} from "./mcp-jobs.mjs";
import { detectScriptLang, voiceIdLang } from "./script-lang.mjs";
import { translateText } from "../ai-image-video/src/translate-local.mjs";
import { parseScriptSegments, segmentSeconds } from "./script-segments.mjs";
import {
	interviewLastFrameArgs,
	validateInterview,
	interviewOptions,
} from "./interview.mjs";
import { muxSpeech, probeImageSize, scaleExact, videoHasAudio } from "./reframe-still.mjs";
import { MAX_FRAMES, MAX_SOURCE_SEC, parseProbeInfo } from "../ai-image-video/src/upscale-job.mjs";
import {
	upscaleBinariesPresent,
	upscaleBinPath,
	upscaleModelFiles,
	upscaleModelsDir,
} from "../ai-image-video/src/upscale-binaries.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOST = panelHost();
/** Copies of outside libraries the page loads on a host without CDN assets (workers/aws/ai-image-video/panel.Dockerfile fills it). */
const VENDOR_DIR = process.env.EC_PANEL_VENDOR || join(dirname(fileURLToPath(import.meta.url)), "vendor");
// tts-synth.py translates a script for the voice through Node (workers/ai-image-video/src/translate-cli.mjs);
// a studio's Python does not always have node on its PATH.
if (!process.env.EC_NODE_BIN) process.env.EC_NODE_BIN = process.execPath;
const HOME = process.env.HOME || homedir();
const DATA = process.env.EC_PANEL_DIR || join(HOME, "ec-gpu-panel");
const APP_ROOT = process.env.EC_APP_ROOT || "/app";
/** The model store (workers/aws/ai-image-video/ec-panel.service mounts the host's /var/lib/ec-models here). */
const MODELS_DIR = process.env.EC_MODELS_DIR || "/mnt/ec-models";
const WORKFLOW_DIR = process.env.EC_WORKFLOW_DIR || join(APP_ROOT, "comfy", "workflows");
const COMFY_DIR = process.env.COMFY_DIR || join(APP_ROOT, "comfy", "ComfyUI");
// The shared still composer writes Comfy inputs through this env, not the panel constant.
if (!process.env.COMFY_DIR) process.env.COMFY_DIR = COMFY_DIR;
const COMFY_URL = "http://127.0.0.1:8188";
const PORT = Number(process.env.EC_PANEL_PORT || 8787);
let cachedPublicBase = process.env.EC_PUBLIC_BASE?.replace(/\/$/, "") || "";
const PYTHON =
	process.env.EC_PYTHON ||
	(existsSync(join(HOME, "ec-gpu/venv/bin/python"))
		? join(HOME, "ec-gpu/venv/bin/python")
		: "/usr/bin/python3");
const TTS = join(APP_ROOT, "scripts", "tts-synth.py");


// The Action Editor site an API key links this machine to. The image sets it when it is built
// (panel.Dockerfile, EC_APP_ORIGIN); no built-in default, so a machine built from this repo by
// someone else never sends a key to another operator's site.
const APP_ORIGIN = (process.env.EC_APP_ORIGIN || "").trim().replace(/\/+$/, "");
// Where a person upgrades: the linked site's own upgrade page.
const UPGRADE_URL = APP_ORIGIN ? `${APP_ORIGIN}/upgrade` : "";
const PANEL_HOST = /^[0-9]+-[a-z0-9]+\.cloudspaces\.litng\.ai$/;

const VOICES = [
	["af_heart", "Heart", "American English"],
	["af_alloy", "Alloy", "American English"],
	["af_aoede", "Aoede", "American English"],
	["af_bella", "Bella", "American English"],
	["af_jessica", "Jessica", "American English"],
	["af_kore", "Kore", "American English"],
	["af_nicole", "Nicole", "American English"],
	["af_nova", "Nova", "American English"],
	["af_river", "River", "American English"],
	["af_sarah", "Sarah", "American English"],
	["af_sky", "Sky", "American English"],
	["am_adam", "Adam", "American English"],
	["am_echo", "Echo", "American English"],
	["am_eric", "Eric", "American English"],
	["am_fenrir", "Fenrir", "American English"],
	["am_liam", "Liam", "American English"],
	["am_michael", "Michael", "American English"],
	["am_onyx", "Onyx", "American English"],
	["am_puck", "Puck", "American English"],
	["am_santa", "Santa", "American English"],
	["bf_alice", "Alice", "British English"],
	["bf_emma", "Emma", "British English"],
	["bf_isabella", "Isabella", "British English"],
	["bf_lily", "Lily", "British English"],
	["bm_daniel", "Daniel", "British English"],
	["bm_fable", "Fable", "British English"],
	["bm_george", "George", "British English"],
	["bm_lewis", "Lewis", "British English"],
	["jf_alpha", "Alpha", "Japanese"],
	["jf_gongitsune", "Gongitsune", "Japanese"],
	["jf_nezumi", "Nezumi", "Japanese"],
	["jf_tebukuro", "Tebukuro", "Japanese"],
	["jm_kumo", "Kumo", "Japanese"],
	["zf_xiaobei", "Xiaobei", "Chinese"],
	["zf_xiaoni", "Xiaoni", "Chinese"],
	["zf_xiaoxiao", "Xiaoxiao", "Chinese"],
	["zf_xiaoyi", "Xiaoyi", "Chinese"],
	["zm_yunjian", "Yunjian", "Chinese"],
	["zm_yunxi", "Yunxi", "Chinese"],
	["zm_yunxia", "Yunxia", "Chinese"],
	["zm_yunyang", "Yunyang", "Chinese"],
	["ef_dora", "Dora", "Spanish"],
	["em_alex", "Alex", "Spanish"],
	["em_santa", "Santa", "Spanish"],
	["ff_siwis", "Siwis", "French"],
	["hf_alpha", "Alpha", "Hindi"],
	["hf_beta", "Beta", "Hindi"],
	["hm_omega", "Omega", "Hindi"],
	["hm_psi", "Psi", "Hindi"],
	["if_sara", "Sara", "Italian"],
	["im_nicola", "Nicola", "Italian"],
	["pf_dora", "Dora", "Portuguese"],
	["pm_alex", "Alex", "Portuguese"],
	["pm_santa", "Santa", "Portuguese"],
];

/** Locked workflow arg → [nodeId, field]. Matches salad-worker comfy-runtime. */
const WORKFLOW_INPUTS = {
	txt2img: {
		prompt: ["5", "text"],
		negative: ["6", "text"],
		width: ["7", "width"],
		height: ["7", "height"],
		seed: ["8", "seed"],
	},
	flux2_klein_edit: {
		prompt: ["4", "text"],
		seed: ["15", "noise_seed"],
		width: ["13", "width"],
		height: ["13", "height"],
		image1: ["7", "image"],
	},
	qwen_image_edit_2511: {
		prompt: ["8", "prompt"],
		seed: ["11", "seed"],
		width: ["10", "width"],
		height: ["10", "height"],
		image1: ["30", "image"],
	},
	subject_mask: { image1: ["1", "image"] },
	i2v: {
		image: ["1", "image"],
		motionPrompt: ["2", "motion_prompt"],
		durationSec: ["2", "duration_sec"],
		width: ["2", "width"],
		height: ["2", "height"],
		seed: ["2", "seed"],
	},
	talking_s2v: {
		image: ["1", "image"],
		audioPath: ["2", "audio_path"],
		motionPrompt: ["2", "motion_prompt"],
		durationSec: ["2", "duration_sec"],
		width: ["2", "width"],
		height: ["2", "height"],
		seed: ["2", "seed"],
	},
	trellis_product: {
		image: ["1", "image"],
		watertight: ["2", "watertight"],
		character: ["2", "character"],
	},
};

const JOBS = {
	narrate: {
		label: "Narration",
		blurb: "",
		workflow: null,
		fields: ["text", "voice", "refAudio"],
	},
	lip_sync: {
		label: "Lip sync",
		blurb: "Start from an image, a prompt, and a script or audio. Wan 2.2 S2V draws the clip and the speaking mouth from the image in one pass. A reference clip uses Chatterbox.",
		workflow: "talking_s2v",
		fields: ["source"],
	},
	talk: {
		label: "Talking still",
		blurb: "A still speaks the script: the app's scene job narrates it, walks the still and puts the voice on the mouth. Set an aspect ratio to extend or rebuild the background first.",
		workflow: "talking_s2v",
		fields: ["text", "voice", "image", "motionPrompt", "aspectRatio", "width", "height", "backgroundMode"],
	},
	txt2img: {
		label: "Text to Image",
		blurb: "A reference face keeps matches, required words are burned in, and Clear background saves a transparent PNG.",
		workflow: null,
		fields: ["prompt", "aspectRatio", "width", "height", "count", "removeBackground", "reference"],
	},
	image_edit: {
		label: "Edit Image",
		blurb: "",
		workflow: null,
		fields: ["prompt", "image", "images", "background", "aspectRatio", "width", "height", "backgroundMode", "removeBackground", "reference", "editModel"],
	},
	i2v: {
		label: "Image to Video",
		blurb: "Add a voice to have someone speak: Wan 2.2 S2V draws the speaking clip. An end image moves from the first picture to the last (silent clips only).",
		workflow: "i2v",
		fields: ["image", "endImage", "images", "motionPrompt", "durationSec", "aspectRatio", "width", "height", "backgroundMode", "videoModel"],
	},
	scene: {
		label: "Scene from stills",
		blurb: "The same scene as a 3090. One still walks. Two stills move from the opening frame to the closing frame. A script is spoken and Wan 2.2 S2V draws the still speaking (one still, no end frame).",
		workflow: null,
		fields: ["image", "endImage", "text", "voice", "refAudio", "motionPrompt", "durationSec", "aspectRatio", "width", "height"],
	},
	fleet_scene: {
		label: "Scene",
		blurb: "An Action Editor scene or walked still. Text-to-video, talking video (Wan 2.2 S2V), or a 4-step draft.",
		workflow: null,
		fields: [],
	},
	fleet_still: {
		label: "Stills",
		blurb: "An Action Editor image or compose. Up to 16 stills, the nudity check, face match, required text, a transparent cutout, and a body-hold edit of each person.",
		workflow: null,
		fields: [],
	},
	compare: {
		label: "Compare",
		blurb: "AuraFace scores each photo against a reference and keeps or drops it.",
		workflow: null,
		fields: [],
	},
	upscale: {
		label: "Upscale",
		blurb: "Real-ESRGAN on a finished photo or video. Use 2× or 4×, any multiplier such as 1.5, or a width. Height keeps the same aspect. The result is a new job in this list.",
		workflow: null,
		fields: [],
	},
	cutout: {
		label: "Transparent Background",
		blurb: "Turn an image into a transparent PNG.",
		workflow: null,
		fields: ["image"],
	},
	interview: {
		label: "Street Interview",
		blurb: "Two characters on a background. Each line is its own clip: AI Voice or Voice Clone speaks, then the scene runner walks that still and lip-syncs the voice. A later line can continue from the previous clip or start on a new background.",
		workflow: null,
		fields: ["interview"],
	},
};

// The TRELLIS packshot (MIT, run without nvdiffrast) where the machine keeps its weights.
if (HOST.mesh) {
	JOBS.product_mesh = {
		label: "Product mesh",
		blurb: "A product photo becomes a textured 3D model (GLB): the same packshot runner the app uses.",
		workflow: null,
		fields: ["image"],
	};
}

mkdirSync(join(DATA, "jobs"), { recursive: true });
// The folders a job may name a file in (box-guards.mjs); anything else on this machine is refused.
allowLocalRefRoots([join(DATA, "jobs"), join(DATA, "outputs"), join(DATA, "incoming"), join(DATA, "still-cache"), join(COMFY_DIR, "input"), join(COMFY_DIR, "output")]);

// HighLevel, S3 and an Action Editor account, connected by the owner on the
// panel (AWS): finished results can be saved there, by hand or automatically.
const connections = createConnections(DATA, { log: (line) => console.log(`[connections] ${line}`) });

/** Every output file of a finished job, with the name and type a service is given. */
function jobOutputFiles(job) {
	const names = Array.isArray(job.outputNames) && job.outputNames.length ? job.outputNames : job.outputName ? [job.outputName] : [];
	return names
		.map((name) => join(DATA, "outputs", name))
		.filter((file) => existsSync(file))
		.map((file) => ({ filePath: file, name: basename(file), type: outputType(file) }));
}

/** Save a finished job's files to one connected service; the outcome stays on the job. */
async function saveJobTo(job, provider) {
	const files = jobOutputFiles(job);
	if (!files.length) throw new Error("That job has no file to save.");
	const urls = [];
	for (const file of files) urls.push((await connections.saveFile(provider, file)).url);
	job.saved = { ...(job.saved || {}), [provider]: { at: Date.now(), urls } };
	saveJobs();
	return urls;
}

/** "Save every result": finished jobs not saved yet go to the chosen service, one at a time. */
let autoSaving = false;
async function autoSaveSweep() {
	const provider = connections.autoSave();
	if (!provider || autoSaving) return;
	autoSaving = true;
	try {
		for (const job of jobs) {
			if (job.status !== "done" || job.saved?.[provider] || job.autoSaveError === provider) continue;
			try {
				await saveJobTo(job, provider);
			} catch (err) {
				job.autoSaveError = provider;
				job.saved = { ...(job.saved || {}), [provider]: { at: Date.now(), error: err instanceof Error ? err.message : String(err) } };
				saveJobs();
			}
		}
	} finally {
		autoSaving = false;
	}
}
mkdirSync(join(DATA, "outputs"), { recursive: true });

function readJson(name, fallback) {
	const path = join(DATA, name);
	if (!existsSync(path)) return fallback;
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return fallback;
	}
}

function writeJson(name, value) {
	writeFileSync(join(DATA, name), JSON.stringify(value, null, 2));
}

function sha256(text) {
	return createHash("sha256").update(text).digest("hex");
}

function token(bytes = 24) {
	return randomBytes(bytes).toString("hex");
}

function readPanelPassword() {
	const path = join(DATA, "panel-password.txt");
	try {
		if (existsSync(path)) {
			const password = readFileSync(path, "utf8").trim();
			if (password) return password;
		}
	} catch {
		// A publish left a link whose target is not on this machine.
	}
	try {
		rmSync(path, { force: true });
	} catch {
		// absent
	}
	const password = token(12);
	writeFileSync(path, `${password}\n`, { mode: 0o600 });
	chmodSync(path, 0o600);
	return password;
}

// On AWS the first password is made at random on the buyer's instance: they
// read it in the EC2 system log (ec-panel-first-password.service prints it on
// the serial console) or in the file. AWS Marketplace allows a password only
// when it is random per instance, used once and changed at first sign-in, so
// until it is changed the panel does nothing else.
const MUST_CHANGE_FILE = join(DATA, "password-must-change");
if (HOST.id === "aws" && !existsSync(join(DATA, "panel-password.txt"))) {
	mkdirSync(DATA, { recursive: true });
	writeFileSync(join(DATA, "panel-password.txt"), `${randomBytes(15).toString("base64url")}\n`, { mode: 0o600 });
	writeFileSync(MUST_CHANGE_FILE, "The first password (made at random on this instance) must be changed.\n", { mode: 0o600 });
}

/** True until the first password (random, from the system log) has been replaced. */
function mustChangePassword() {
	return existsSync(MUST_CHANGE_FILE);
}
let panelPasswordValue = readPanelPassword();

function savePanelPassword(next) {
	const path = join(DATA, "panel-password.txt");
	writeFileSync(path, `${next}\n`, { mode: 0o600 });
	chmodSync(path, 0o600);
	panelPasswordValue = next;
	rmSync(MUST_CHANGE_FILE, { force: true });
}

function passwordMatches(value) {
	return safeEqual(sha256(String(value || "")), sha256(panelPasswordValue));
}

/** The studio's public address. The port is part of the hostname. */
function panelPublicOrigin(req) {
	const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim().replace(/:\d+$/, "").toLowerCase();
	const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
	if (forwardedProto === "https" && PANEL_HOST.test(forwardedHost)) return `https://${forwardedHost}`;
	const cloud = String(process.env.LIGHTNING_CLOUDSPACE_HOST || "").trim().toLowerCase().replace(/:\d+$/, "");
	if (/^[a-z0-9]+\.cloudspaces\.litng\.ai$/.test(cloud) && !PANEL_HOST.test(cloud)) {
		return `https://${PORT}-${cloud}`;
	}
	if (PANEL_HOST.test(cloud)) return `https://${cloud}`;
	return "";
}

function studioPanelOrigin() {
	if (cachedPublicBase) return cachedPublicBase;
	return panelPublicOrigin({ headers: {} });
}

function openSession() {
	const sid = token(18);
	sessions.add(sid);
	saveSessions();
	return sid;
}

function sessionCookie(sid) {
	return `ec_panel=${encodeURIComponent(sid)}; HttpOnly; Path=/; SameSite=Lax; Secure; Max-Age=2592000`;
}

let sessions = new Set(readJson("sessions.json", []));
let keys = readJson("keys.json", []);
let jobs = readJson("jobs.json", []);
let panelSettings = readJson("settings.json", {});
let running = false;
/** Whether the site left this machine alone. */
const accountQuiet = createQuiet();
let comfyChild = null;
let blenderChild = null;
let blenderResetState = { status: "idle", error: null, finishedAt: null };

const BLENDER_BIN = "/opt/blender/blender";
const BLENDER_TARBALL = "blender-4.2.9-linux-x64.tar.xz";
const BLENDER_URL = "https://download.blender.org/release/Blender4.2/blender-4.2.9-linux-x64.tar.xz";

function saveSessions() {
	writeJson("sessions.json", [...sessions]);
}

/** Missing setting stays public, so a job link opens in a browser until this is turned off. */
function publicFilesEnabled() {
	return panelSettings.publicFiles !== false;
}

function savePanelSettings() {
	writeJson("settings.json", panelSettings);
}

function jobFilePath(path) {
	return /^\/api\/(?:v1\/)?jobs\/[a-f0-9]+\/file$/.test(path)
		|| /^\/api\/(?:v1\/)?jobs\/[a-f0-9]+\/source\/[a-z0-9-]+$/.test(path);
}
function saveKeys() {
	writeJson("keys.json", keys);
}
function saveJobs() {
	writeJson("jobs.json", jobs);
}

function removeJobFiles(job) {
	rmSync(join(DATA, "jobs", job.id), { recursive: true, force: true });
	const outputs = join(DATA, "outputs");
	if (!existsSync(outputs)) return;
	for (const name of readdirSync(outputs)) {
		if (name === job.outputName || name.startsWith(`${job.id}.`) || name.startsWith(`${job.id}-`)) {
			rmSync(join(outputs, name), { force: true });
		}
	}
}

function deleteJob(id) {
	const job = jobs.find((row) => row.id === id);
	if (!job) {
		const err = new Error("That generation is not on this machine.");
		err.status = 404;
		throw err;
	}
	if (job.status === "running") {
		const err = new Error("That generation is still running.");
		err.status = 409;
		throw err;
	}
	removeJobFiles(job);
	jobs = jobs.filter((row) => row.id !== id);
	saveJobs();
	return { id };
}

function clearJobHistory() {
	const keep = jobs.filter((job) => job.status === "running");
	const drop = jobs.filter((job) => job.status !== "running");
	for (const job of drop) removeJobFiles(job);
	const keepIds = new Set(keep.map((job) => job.id));
	const dir = join(DATA, "jobs");
	if (existsSync(dir)) {
		for (const name of readdirSync(dir)) {
			if (keepIds.has(name) || !/^[a-f0-9]{8,}$/.test(name)) continue;
			rmSync(join(dir, name), { recursive: true, force: true });
		}
	}
	jobs = keep;
	saveJobs();
	if (keep.length === 0) {
		const incoming = join(DATA, "incoming");
		if (existsSync(incoming)) {
			for (const name of readdirSync(incoming)) rmSync(join(incoming, name), { recursive: true, force: true });
		}
	}
	return { cleared: drop.length, kept: keep.length };
}

const TEMPLATE_PRIVATE = [
	"ec-gpu-panel/panel-password.txt",
	"ec-gpu-panel/keys.json",
	"ec-gpu-panel/sessions.json",
	// Old studios may still have this file from the retired account sign-in; never copy it into a template.
	"ec-gpu-panel/whop-users.json",
	"ec-gpu-panel/mcp-test-key.txt",
	"ec-gpu-panel/settings.json",
	"ec-gpu-panel/jobs.json",
	"ec-gpu-panel/jobs",
	"ec-gpu-panel/outputs",
	"ec-gpu-panel/incoming",
	"ec-gpu-panel/blender-runs",
	"ec-gpu-panel/comfy.log",
	"ec-gpu-panel/panel.log",
	"ec-gpu-panel/omnisvg.log",
	"ec-gpu-panel.log",
	"ec-link/worker.env",
];

function templatePrivateEntries() {
	const path = join(HERE, "template-private.txt");
	if (!existsSync(path)) return TEMPLATE_PRIVATE;
	const lines = readFileSync(path, "utf8").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
	return lines.length ? lines : TEMPLATE_PRIVATE;
}

/** Lightning copies the studio disk. These paths stay behind, so the next studio makes a new password. */
function ensureTemplateIgnore() {
	const path = join(HOME, ".lightningignore");
	const current = existsSync(path) ? readFileSync(path, "utf8") : "";
	const have = new Set(current.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")));
	const missing = templatePrivateEntries().filter((entry) => !have.has(entry));
	if (!missing.length) return;
	const pad = current.length === 0 || current.endsWith("\n") ? "" : "\n";
	writeFileSync(path, `${current}${pad}${missing.join("\n")}\n`);
}

function resetPrivateData() {
	if (running || jobs.some((job) => job.status === "running")) {
		const err = new Error("A job is still running. Wait until it finishes, then reset.");
		err.status = 409;
		throw err;
	}
	clearJobHistory();
	keys = [];
	// whop-users.json: old studios may still have it from the retired account sign-in.
	for (const name of ["whop-users.json", "keys.json", "sessions.json", "mcp-test-key.txt", "jobs.json"]) {
		rmSync(join(DATA, name), { force: true });
	}
	// The account link is private too: a reset unlinks this machine.
	if (HOST.id === "aws") rmSync(join(linkDir(), "worker.env"), { force: true });
	const password = token(12);
	savePanelPassword(password);
	sessions = new Set();
	return { password, sid: openSession() };
}

function forgetPlaintextKey(row) {
	const path = join(DATA, "mcp-test-key.txt");
	if (!row || !existsSync(path)) return;
	const secret = readFileSync(path, "utf8").trim();
	if (secret && safeEqual(sha256(secret), row.hash)) rmSync(path, { force: true });
}

function recoverStuckJobs() {
	let changed = false;
	for (const job of jobs) {
		if (job.status !== "running" || job.kind !== "narrate") continue;
		const wav = join(DATA, "jobs", job.id, "speech.wav");
		if (!existsSync(wav) || statSync(wav).size < 1000) continue;
		const destName = `${job.id}.wav`;
		writeFileSync(join(DATA, "outputs", destName), readFileSync(wav));
		job.outputName = destName;
		job.status = "done";
		job.finishedAt = new Date().toISOString();
		changed = true;
	}
	if (changed) saveJobs();
}

function outputType(file) {
	const ext = extname(file).toLowerCase();
	if (ext === ".svg") return "image/svg+xml";
	if (ext === ".wav") return "audio/wav";
	if (ext === ".mp3") return "audio/mpeg";
	if (ext === ".mp4") return "video/mp4";
	if (ext === ".webm") return "video/webm";
	if (ext === ".mov") return "video/quicktime";
	if (ext === ".png") return "image/png";
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	if (ext === ".glb") return "model/gltf-binary";
	if (ext === ".srt") return "application/x-subrip";
	if (ext === ".gltf") return "model/gltf+json";
	return "application/octet-stream";
}

function formatJobError(err) {
	const msg = String(err?.message || err || "error");
	const details = [...msg.matchAll(/"details":\s*"([^"]+)"/g)].map((hit) => hit[1]).filter((line) => line);
	if (details.length) return [...new Set(details)].join("; ").slice(0, 500);
	const exception = msg.match(/"exception_message":\s*"((?:\\.|[^"\\])*)"/);
	if (exception) {
		try {
			return JSON.parse(`"${exception[1]}"`).trim().slice(0, 500);
		} catch {
			return exception[1].slice(0, 500);
		}
	}
	return msg.slice(0, 500);
}

function rasterKind(name) {
	const lower = String(name || "").toLowerCase();
	if (/\.(mp4|webm|mov)$/.test(lower)) return "video";
	if (/\.(png|jpe?g|webp)$/.test(lower)) return "still";
	return "";
}

function jobResultPrompt(inputs) {
	const src = inputs && typeof inputs === "object" ? inputs : {};
	const lines = [];
	const push = (text) => {
		const value = String(text || "").replace(/\s+/g, " ").trim();
		if (value && !lines.includes(value)) lines.push(value);
	};
	const interview = src.left || src.right || src.background || (Array.isArray(src.beats) && src.beats.length);
	if (interview) {
		const left = String(src.left?.prompt || "").trim();
		const right = String(src.right?.prompt || "").trim();
		const place = String(src.background?.prompt || "").trim();
		if (left) lines.push(`Left: ${left}`);
		if (right) lines.push(`Right: ${right}`);
		if (place) lines.push(`Place: ${place}`);
		if (Array.isArray(src.beats)) {
			for (const beat of src.beats) {
				const line = String(beat?.text || "").trim();
				if (!line) continue;
				lines.push(`${beat?.who === "right" ? "Right" : "Left"}: ${line}`);
			}
		}
		return lines.join("\n").slice(0, 2000);
	}
	push(src.prompt);
	push(src.motionPrompt);
	push(src.text);
	return lines.join("\n").slice(0, 2000);
}

const SOURCE_SLOTS = {
	left: { label: "Left", stem: "left" },
	right: { label: "Right", stem: "right" },
	background: { label: "Place", stem: "background" },
	image: { label: "Image", stem: "image" },
	image2: { label: "Image 2", stem: "image2" },
	image3: { label: "Image 3", stem: "image3" },
	end: { label: "End frame", stem: "end" },
	reference: { label: "Reference", stem: "reference" },
	video: { label: "Video", stem: "video" },
	audio: { label: "Audio", stem: "audio" },
	ref: { label: "Voice recording", stem: "ref" },
	"left-ref": { label: "Left voice recording", stem: "left-ref" },
	"right-ref": { label: "Right voice recording", stem: "right-ref" },
};

function sourceSlot(key) {
	if (SOURCE_SLOTS[key]) return SOURCE_SLOTS[key];
	const beat = /^beat-(\d+)$/.exec(key);
	const segment = /^seg-(\d+)$/.exec(key);
	if (segment) {
		const index = Number(segment[1]);
		if (index < 1 || index > 11) return null;
		return { label: `Segment ${index + 1}`, stem: `seg-${index}` };
	}
	if (!beat) return null;
	const index = Number(beat[1]);
	if (index < 1 || index > 12) return null;
	return { label: `Line ${index + 1} background`, stem: `beat-bg-${index}` };
}

function sourceKind(file) {
	const ext = extname(file).toLowerCase();
	if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) return "image";
	if ([".mp4", ".webm", ".mov"].includes(ext)) return "video";
	if ([".wav", ".mp3", ".m4a", ".ogg"].includes(ext)) return "audio";
	return "";
}

/** A picture, video, or clip saved with this job. The name has to match a known slot. */
function sourceFile(job, key) {
	const slot = sourceSlot(key);
	if (!slot || !/^[a-z0-9-]+$/.test(key)) return null;
	const dir = join(DATA, "jobs", job.id);
	if (!existsSync(dir)) return null;
	for (const name of readdirSync(dir)) {
		const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
		if (stem !== slot.stem) continue;
		const file = join(dir, name);
		const kind = sourceKind(file);
		if (!kind) continue;
		return { key, label: slot.label, stem: slot.stem, file, kind };
	}
	return null;
}

function jobSourceKeys(job) {
	if (job.kind === "interview") {
		const keys = ["left", "right", "background", "left-ref", "right-ref"];
		const beats = Array.isArray(job.inputs?.beats) ? job.inputs.beats : [];
		beats.forEach((beat, index) => {
			if (index > 0 && beat?.start === "background") keys.push(`beat-${index}`);
		});
		return keys;
	}
	const keys = ["image", "image2", "image3", "end", "background", "reference", "video", "audio", "ref"];
	const segments = Array.isArray(job.inputs?.segments) ? job.inputs.segments : [];
	segments.forEach((segment, index) => {
		if (index > 0 && segment?.start === "image") keys.push(`seg-${index}`);
	});
	return keys;
}

function jobSources(job) {
	return jobSourceKeys(job).map((key) => sourceFile(job, key)).filter(Boolean);
}

/** Fields the Start a job form can fill again. File paths stay on the machine. */
function jobForm(job) {
	const src = job.inputs && typeof job.inputs === "object" ? job.inputs : {};
	const form = {
		seed: Number(src.seed) > 0 ? Math.floor(Number(src.seed)) : null,
		prompt: src.prompt || "",
		text: src.text || "",
		motionPrompt: src.motionPrompt || "",
		voice: src.voice || "",
		source: src.source || "",
		width: src.width || "",
		height: src.height || "",
		aspectRatio: src.aspectRatio || "",
		backgroundMode: src.backgroundMode || "",
		durationSec: src.durationSec || "",
		count: src.count || "",
		removeBackground: Boolean(src.removeBackground),
		clearGlass: Boolean(src.clearGlass),
		segments: Array.isArray(src.segments)
				? src.segments.map((segment, index) => ({
					text: segment?.text || "",
					motion: segment?.motion || "",
					durationSec: segmentSeconds(segment?.text, segment?.durationSec),
					start: index > 0 && segment?.start === "image" ? "image" : "previous",
					endOnNext: segment?.endOnNext === true,
				}))
			: [],
	};
	if (job.kind === "interview") {
		form.leftPrompt = src.left?.prompt || "";
		form.rightPrompt = src.right?.prompt || "";
		form.leftEngine = src.left?.engine === "chatterbox" ? "chatterbox" : "kokoro";
		form.rightEngine = src.right?.engine === "chatterbox" ? "chatterbox" : "kokoro";
		form.leftVoice = src.left?.voice || "af_heart";
		form.rightVoice = src.right?.voice || "am_adam";
		form.backgroundPrompt = src.background?.prompt || "";
		form.beats = (Array.isArray(src.beats) ? src.beats : []).map((beat) => ({
			who: beat?.who === "right" ? "right" : "left",
			text: beat?.text || "",
			motion: beat?.motion || "",
			start: beat?.start === "background" ? "background" : beat?.start === "previous" ? "previous" : "plate",
			shot: beat?.shot === "close" || beat?.shot === "two" ? beat.shot : "",
			backgroundPrompt: beat?.backgroundPrompt || "",
		}));
	}
	return form;
}

function reuseSlotFilled(job, key) {
	const src = job.inputs || {};
	if (key === "left") return Boolean(src.left?.imagePath);
	if (key === "right") return Boolean(src.right?.imagePath);
	if (key === "background") return Boolean(src.background?.imagePath || src.backgroundPath);
	if (key === "image") return Boolean(src.imagePath);
	if (key === "image2" || key === "image3") {
		const index = key === "image2" ? 1 : 2;
		return Boolean(src.imagePaths?.[index]);
	}
	if (key === "end") return Boolean(src.endImagePath);
	if (key === "reference") return Boolean(src.referencePath);
	if (key === "video") return Boolean(src.videoPath);
	if (key === "audio") return Boolean(src.audioPath);
	if (key === "ref") return Boolean(src.refAudio);
	if (key === "left-ref") return Boolean(src.left?.refAudio);
	if (key === "right-ref") return Boolean(src.right?.refAudio);
	if (key.startsWith("beat-")) {
		const index = Number(key.slice(5));
		return Boolean(src.beats?.[index]?.backgroundPath);
	}
	if (key.startsWith("seg-")) {
		const index = Number(key.slice(4));
		return Boolean(src.segments?.[index]?.imagePath);
	}
	return true;
}

function assignReuse(job, key, dest) {
	const src = job.inputs;
	if (key === "left" && src.left) src.left.imagePath = dest;
	else if (key === "right" && src.right) src.right.imagePath = dest;
	else if (key === "background") {
		if (src.background) src.background.imagePath = dest;
		src.backgroundPath = dest;
	} else if (key === "image") {
		src.imagePath = dest;
		src.image1Path = dest;
		const rest = Array.isArray(src.imagePaths) ? src.imagePaths.slice(1) : [];
		src.imagePaths = [dest, ...rest];
	} else if (key === "image2" || key === "image3") {
		const index = key === "image2" ? 1 : 2;
		const paths = Array.isArray(src.imagePaths) ? src.imagePaths.slice() : [src.imagePath || ""];
		while (paths.length <= index) paths.push("");
		paths[index] = dest;
		src.imagePaths = paths.filter((path, i) => path || i === 0);
	} else if (key === "end") src.endImagePath = dest;
	else if (key === "reference") src.referencePath = dest;
	else if (key === "video") src.videoPath = dest;
	else if (key === "audio") src.audioPath = dest;
	else if (key === "ref") src.refAudio = dest;
	else if (key === "left-ref" && src.left) src.left.refAudio = dest;
	else if (key === "right-ref" && src.right) src.right.refAudio = dest;
	else if (key.startsWith("beat-") && src.beats?.[Number(key.slice(5))]) {
		src.beats[Number(key.slice(5))].backgroundPath = dest;
	} else if (key.startsWith("seg-") && src.segments?.[Number(key.slice(4))]) {
		src.segments[Number(key.slice(4))].imagePath = dest;
	}
}

/** Copy pictures from an earlier job when Start a job did not upload replacements. */
function applyReuse(job, fields) {
	const id = String(fields.reuseJobId || "").trim();
	const keys = String(fields.reuse || "")
		.split(",")
		.map((key) => key.trim())
		.filter((key) => sourceSlot(key));
	if (!id || !keys.length) return;
	const prior = jobs.find((row) => row.id === id);
	if (!prior) return;
	for (const key of keys) {
		if (reuseSlotFilled(job, key)) continue;
		const found = sourceFile(prior, key);
		if (!found) continue;
		const dest = join(DATA, "jobs", job.id, `${found.stem}${extname(found.file)}`);
		mkdirSync(join(DATA, "jobs", job.id), { recursive: true });
		copyFileSync(found.file, dest);
		assignReuse(job, key, dest);
	}
}

function publicJob(job) {
	const raster = job.status === "done" && rasterKind(job.outputName);
	return {
		id: job.id,
		kind: job.kind,
		label: JOBS[job.kind]?.label || job.kind,
		status: job.status,
		createdAt: job.createdAt,
		startedAt: job.startedAt,
		finishedAt: job.finishedAt,
		error: job.error ? formatJobError(job.error) : null,
		summary: job.summary || "",
		prompt: jobResultPrompt(job.inputs),
		seed: Number(job.inputs?.seed) > 0 ? Number(job.inputs.seed) : null,
		sources: jobSources(job).map((source) => ({
			key: source.key,
			label: source.label,
			kind: source.kind,
			url: `/api/jobs/${job.id}/source/${source.key}`,
		})),
		form: jobForm(job),
		file: job.outputName ? `/api/jobs/${job.id}/file` : null,
		files: Array.isArray(job.outputNames)
			? job.outputNames.map((_, index) => `/api/jobs/${job.id}/file?part=${index + 1}`)
			: [],
		outputName: job.outputName || null,
		captions: job.captionsName ? `/api/jobs/${job.id}/file?part=captions` : null,
		// A finished interview's lines, for the Redo buttons.
		redoLines: job.kind === "interview" && job.status === "done" && Array.isArray(job.lineClips) && job.lineClips.length
			? job.lineClips.map((row) => row.index + 1).sort((a, b) => a - b)
			: null,
		width: Number(job.width) > 0 ? Number(job.width) : null,
		height: Number(job.height) > 0 ? Number(job.height) : null,
		upscalable: Boolean(raster),
		progress: job.status === "running" && job.progress?.max ? job.progress : null,
		segments: publicSegments(job),
		translations: Array.isArray(job.inputs?.translations) && job.inputs.translations.length ? job.inputs.translations : null,
		saved: job.saved || null,
	};
}

function publicSegments(job) {
	const clips = Array.isArray(job.segmentClips) ? job.segmentClips : [];
	const names = Array.isArray(job.outputNames) ? job.outputNames : [];
	return clips
		.map((clip) => {
			const index = names.indexOf(clip.name);
			if (index < 0) return null;
			return { label: clip.label, url: `/api/jobs/${job.id}/file?part=${index + 1}` };
		})
		.filter(Boolean);
}

async function rememberMediaSize(job) {
	if (!job?.outputName || job.width || !rasterKind(job.outputName)) return;
	const file = join(DATA, "outputs", job.outputName);
	if (!existsSync(file)) return;
	try {
		const size = await probeImageSize(file);
		job.width = size.width;
		job.height = size.height;
	} catch {
		// The row still lists the file. Upscale reads the size when it runs.
	}
}

function cookieSession(req) {
	return Boolean(sessionId(req));
}

function sessionId(req) {
	const raw = req.headers.cookie || "";
	const hit = raw.split(";").map((p) => p.trim()).find((p) => p.startsWith("ec_panel="));
	if (!hit) return "";
	const sid = decodeURIComponent(hit.slice("ec_panel=".length));
	return sessions.has(sid) ? sid : "";
}

function keyFromSecret(secret) {
	const value = String(secret || "").trim();
	if (!value.startsWith("lg_")) return null;
	const hash = sha256(value);
	return keys.find((k) => safeEqual(k.hash, hash)) || null;
}

function headerSecret(req) {
	const header = String(req.headers.authorization || "");
	const match = header.match(/^Bearer\s+(\S+)/i);
	if (match) return match[1];
	const raw = req.headers["x-api-key"];
	if (!raw) return "";
	return String(Array.isArray(raw) ? raw[0] : raw);
}

/** Header, ?key=, or /mcp/lg_… . Query and path exist for ChatGPT, which often cannot set a header. */
function presentedSecret(req, url) {
	const header = headerSecret(req);
	if (header) return header;
	if (!url) return "";
	const fromQuery = url.searchParams.get("key") || url.searchParams.get("api_key") || url.searchParams.get("apiKey");
	if (fromQuery) return fromQuery;
	return url.pathname.match(/^\/mcp\/(lg_[a-f0-9]+)$/)?.[1] || "";
}

function bearer(req) {
	return keyFromSecret(headerSecret(req));
}

function workerControlAuthed(req) {
	const token = readWorkerEnv()?.token || "";
	if (!token) return false;
	return safeEqual(headerSecret(req), token);
}

function mcpKey(req, url) {
	return keyFromSecret(presentedSecret(req, url));
}

/** Constant-time over SHA-256 digests, so neither the content nor the length of the secret shows in the timing. */
function safeEqual(a, b) {
	const left = createHash("sha256").update(String(a)).digest();
	const right = createHash("sha256").update(String(b)).digest();
	return timingSafeEqual(left, right);
}

function authed(req) {
	return cookieSession(req) || Boolean(bearer(req));
}

function send(res, code, body, headers = {}) {
	const json = typeof body === "string" ? body : JSON.stringify(body);
	res.writeHead(code, {
		"Content-Type": typeof body === "string" && body.startsWith("<") ? "text/html; charset=utf-8" : "application/json",
		"Cache-Control": "no-store",
		...headers,
	});
	res.end(json);
}

function readBody(req, limit = 80_000_000) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error("upload is too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function parseMultipart(buf, contentType) {
	const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "")?.[1] ||
		/boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "")?.[2];
	if (!boundary) return { fields: {}, files: {} };
	const text = buf;
	const sep = Buffer.from(`--${boundary}`);
	const fields = {};
	const files = {};
	let start = text.indexOf(sep);
	while (start !== -1) {
		start += sep.length;
		if (text.slice(start, start + 2).toString() === "--") break;
		if (text.slice(start, start + 2).toString() === "\r\n") start += 2;
		const headerEnd = text.indexOf("\r\n\r\n", start);
		if (headerEnd < 0) break;
		const header = text.slice(start, headerEnd).toString("utf8");
		const name = /name="([^"]+)"/.exec(header)?.[1];
		const filename = /filename="([^"]*)"/.exec(header)?.[1];
		const next = text.indexOf(sep, headerEnd + 4);
		if (!name || next < 0) break;
		let data = text.subarray(headerEnd + 4, next);
		if (data.slice(-2).toString() === "\r\n") data = data.subarray(0, -2);
		if (filename) files[name] = { filename, data };
		else fields[name] = data.toString("utf8");
		start = next;
	}
	return { fields, files };
}

function chatterboxInstalled() {
	// The Lightning venv uses site-packages; the app's image installs into the
	// system Python, which Debian and Ubuntu put in /usr/local/lib/pythonX/dist-packages.
	const libs = [join(dirname(dirname(PYTHON)), "lib"), "/usr/local/lib", "/usr/lib"];
	for (const lib of libs) {
		let names = [];
		try {
			names = readdirSync(lib).filter((name) => name.startsWith("python3"));
		} catch {
			continue;
		}
		for (const name of names) {
			for (const dir of ["site-packages", "dist-packages"]) {
				if (existsSync(join(lib, name, dir, "chatterbox", "__init__.py"))) return true;
			}
		}
	}
	return false;
}

function fileSize(path) {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

let readinessCache = { at: 0, body: null };

function readiness() {
	const now = Date.now();
	if (readinessCache.body && now - readinessCache.at < 30_000) return readinessCache.body;
	const kokoro = fileSize("/opt/models/kokoro-onnx/kokoro-v1.0.onnx");
	const voices = fileSize("/opt/models/kokoro-onnx/voices-v1.0.bin");
	const workflows = {};
	for (const name of Object.keys(WORKFLOW_INPUTS)) {
		const path = join(WORKFLOW_DIR, `${name}.json`);
		workflows[name] = existsSync(path);
	}
	const body = {
		narration: kokoro > 200_000_000 && voices > 1_000_000 && existsSync(TTS),
		kokoroBytes: kokoro,
		voicesBytes: voices,
		talkingStill: workflows.talking_s2v && existsSync(join(COMFY_DIR, "models", "diffusion_models", "wan2.2_s2v_14B_fp8_scaled.safetensors")),
		workflows,
		comfyInstalled: existsSync(join(COMFY_DIR, "main.py")),
		blender: existsSync(BLENDER_BIN),
		chatterbox: chatterboxInstalled(),
		comfyRunning: Boolean(comfyChild && !comfyChild.killed),
	};
	readinessCache = { at: now, body };
	return body;
}

function applyInputs(graph, workflow, inputs) {
	// Same locks, sampler, and reference wiring as the 3090 boxes.
	applyWorkflowInputs(workflow, graph, inputs);
	if (workflow === "talking_s2v" && inputs.audioPath && graph["3"]?.inputs) graph["3"].inputs.audio_path = inputs.audioPath;
	return graph;
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function spawnLogged(command, args, options, logPath) {
	const fd = openSync(logPath, "a", 0o644);
	let child;
	try {
		child = spawn(command, args, { ...options, stdio: ["ignore", fd, fd] });
	} finally {
		closeSync(fd);
	}
	child.on("error", (err) => {
		child.spawnError = err;
	});
	return child;
}

function processRss(pid) {
	try {
		const match = readFileSync(`/proc/${pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/);
		return match ? Number(match[1]) * 1024 : 0;
	} catch {
		return 0;
	}
}

function memAvailableBytes() {
	try {
		const match = readFileSync("/proc/meminfo", "utf8").match(/MemAvailable:\s+(\d+)/);
		return match ? Number(match[1]) * 1024 : 0;
	} catch {
		return 0;
	}
}

function requireFreeRam(label, minimumBytes) {
	const free = memAvailableBytes();
	if (!free || free >= minimumBytes) return;
	const gb = Math.round(free / 1024 ** 3);
	throw new Error(`Not enough free memory to load ${label}. ${gb} GB is free, and loading it would stop the panel. Wait until the machine is idle and run it again.`);
}

async function comfyUpReal() {
	if (comfyChild && processRss(comfyChild.pid) > 16 * 1024 ** 3) {
		stopComfy();
		await sleep(1500);
	}
	try {
		const res = await fetch(`${COMFY_URL}/system_stats`, { signal: AbortSignal.timeout(2000) });
		if (res.ok) return;
	} catch {
		// start
	}
	if (!comfyChild) {
		requireFreeRam("this model", 20 * 1024 ** 3);
		await ensureComfyWritable();
		const wan = readComfyEnvOverrides();
		const child = spawnLogged(
			PYTHON,
			["main.py", "--listen", "127.0.0.1", "--port", "8188", "--disable-auto-launch", "--disable-cuda-malloc", "--disable-metadata"],
			{
				cwd: COMFY_DIR,
				env: {
					...process.env,
					...wan,
					WORKER_WAN_ATTENTION: wan.WORKER_WAN_ATTENTION || process.env.WORKER_WAN_ATTENTION || "sdpa",
					WORKER_WAN_SCHEDULER: wan.WORKER_WAN_SCHEDULER || process.env.WORKER_WAN_SCHEDULER || "dpm++_sde",
					WORKER_WAN_END_LATENT_STRENGTH: wan.WORKER_WAN_END_LATENT_STRENGTH || process.env.WORKER_WAN_END_LATENT_STRENGTH || "1",
					PATH: `/usr/bin:/bin:/opt/cuda-12.4/bin:/usr/local/bin:${process.env.PATH || ""}`,
					CUDA_HOME: "/opt/cuda-12.4",
					PYTHONUNBUFFERED: "1",
				},
			},
			join(DATA, "comfy.log"),
		);
		comfyChild = child;
		child.on("exit", () => {
			if (comfyChild !== child) return;
			comfyChild = null;
			loadedWorkflow = "";
		});
	}
	const deadline = Date.now() + (HOST.comfyStartMinutes || 8) * 60_000;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${COMFY_URL}/system_stats`, { signal: AbortSignal.timeout(2000) });
			if (res.ok) return;
		} catch {
			// boot
		}
		if (comfyChild?.spawnError) throw comfyChild.spawnError;
		if (!comfyChild) throw new Error("ComfyUI exited while starting. See ec-gpu-panel/comfy.log");
		await sleep(2000);
	}
	throw new Error("ComfyUI did not become ready");
}

function stopComfy() {
	loadedWorkflow = "";
	if (!comfyChild) return;
	try {
		comfyChild.kill("SIGTERM");
	} catch {
		// gone
	}
	comfyChild = null;
}

async function pidsMatching(fragment) {
	try {
		const text = await runCmd("ps", ["-eo", "pid,args"]);
		const pids = [];
		for (const line of String(text).split("\n")) {
			if (!line.includes(fragment)) continue;
			const pid = Number(line.trim().split(/\s+/)[0]);
			if (pid > 1 && pid !== process.pid) pids.push(pid);
		}
		return pids;
	} catch {
		return [];
	}
}

async function releaseComfy() {
	await killComfyProcess();
}

async function releaseAfterJob(job) {
	if (!job) return;
	if (JOBS[job.kind]?.workflow || job.kind === "lip_sync") await releaseComfy();
}

function runPy(args, cwd) {
	return runPyCapture(args, cwd).then(() => undefined);
}

function runPyCapture(args, cwd, input) {
	return new Promise((resolve, reject) => {
		const child = spawn(PYTHON, args, {
			cwd,
			env: {
				...process.env,
				PATH: `/usr/bin:/bin:/opt/cuda-12.4/bin:${process.env.PATH || ""}`,
			},
		});
		let out = "";
		let err = "";
		if (input != null) {
			child.stdin?.end(input);
		}
		child.stdout?.on("data", (d) => {
			out += String(d);
		});
		child.stderr?.on("data", (d) => {
			err += String(d);
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(out);
			else reject(new Error(err.trim().slice(-800) || out.trim().slice(-800) || `exit ${code}`));
		});
	});
}

function saveUpload(job, field, file) {
	const dir = join(DATA, "jobs", job.id);
	mkdirSync(dir, { recursive: true });
	const ext = extname(file.filename || "") || ".bin";
	const path = join(dir, `${field}${ext}`);
	writeFileSync(path, file.data);
	return path;
}

async function ensureComfyWritable() {
	const names = ["input", "output", "temp", "user"];
	const dirs = names.map((name) => join(COMFY_DIR, name));
	const probe = join(COMFY_DIR, "input", ".panel-write");
	const writable = () => {
		try {
			mkdirSync(join(COMFY_DIR, "input"), { recursive: true });
			writeFileSync(probe, "");
			rmSync(probe, { force: true });
			return true;
		} catch {
			return false;
		}
	};
	if (writable()) {
		await ensureCustomNodesWritable();
		await ensureModelsWritable();
		return;
	}
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (uid == null || gid == null) throw new Error("Comfy input directory is not writable");
	await privileged("mkdir", ["-p", ...dirs]);
	await privileged("chown", ["-R", `${uid}:${gid}`, ...dirs, join(COMFY_DIR, "custom_nodes"), join(COMFY_DIR, "models")]);
	if (!writable()) throw new Error("Comfy input directory is not writable");
	await ensureModelsWritable();
}

async function ensureModelsWritable() {
	const dir = join(COMFY_DIR, "models", "trellis");
	const probe = join(dir, ".panel-write");
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(probe, "");
		rmSync(probe, { force: true });
		return;
	} catch {
		// weight caches are created beside the models
	}
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (uid == null || gid == null) return;
	await privileged("chown", ["-R", `${uid}:${gid}`, join(COMFY_DIR, "models")]);
}

async function ensureCustomNodesWritable() {
	const probe = join(COMFY_DIR, "custom_nodes", ".panel-write");
	try {
		writeFileSync(probe, "");
		rmSync(probe, { force: true });
		return;
	} catch {
		// custom node caches are created next to the nodes
	}
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (uid == null || gid == null) return;
	await privileged("chown", ["-R", `${uid}:${gid}`, join(COMFY_DIR, "custom_nodes")]);
}

async function placeComfyInput(src) {
	await ensureComfyWritable();
	const name = `${Date.now()}-${basename(src)}`;
	writeFileSync(join(COMFY_DIR, "input", name), readFileSync(src));
	return name;
}

async function writeComfyBytes(name, bytes) {
	await ensureComfyWritable();
	const safe = basename(String(name || "input.bin")).replace(/[^A-Za-z0-9._-]/g, "") || "input.bin";
	writeFileSync(join(COMFY_DIR, "input", safe), Buffer.from(bytes));
	return safe;
}

let loadedWorkflow = "";
let comfyLogMark = 0;

function markComfyLog() {
	try {
		const size = statSync(join(DATA, "comfy.log")).size;
		comfyLogMark = size;
	} catch {
		comfyLogMark = 0;
	}
}

async function comfyIsUp() {
	try {
		const res = await fetch(`${COMFY_URL}/system_stats`, { signal: AbortSignal.timeout(1500) });
		return res.ok;
	} catch {
		return false;
	}
}

/** Stop Comfy without asking it to free memory. That request blocks its server, and the next prompt never starts. */
async function killComfyProcess() {
	loadedWorkflow = "";
	stopComfy();
	await runCmd("pkill", ["-f", "[m]ain.py --listen"]).catch(() => {});
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const pids = await pidsMatching("main.py --listen");
		if (pids.length === 0 && !(await comfyIsUp())) return;
		for (const pid of pids) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already exited
			}
		}
		await sleep(400);
	}
}

async function restartComfyForNextModel(job) {
	if (job) {
		job.summary = "Loading the next model";
		job.progress = { phase: "Loading the next model", value: 0, max: 1 };
		saveJobs();
	}
	await killComfyProcess();
	if (await comfyIsUp()) throw new Error("Comfy did not release the GPU for the next model");
	markComfyLog();
	await comfyUpReal();
}

function latestLogProgress(sinceMs) {
	const path = join(DATA, "comfy.log");
	let info;
	try {
		info = statSync(path);
	} catch {
		return null;
	}
	if (sinceMs && info.mtimeMs < sinceMs) return null;
	if (comfyLogMark > info.size) comfyLogMark = 0;
	const start = Math.max(comfyLogMark, info.size - 16_000);
	if (start >= info.size) return null;
	const fd = openSync(path, "r");
	const buf = Buffer.alloc(info.size - start);
	try {
		readSync(fd, buf, 0, buf.length, start);
	} finally {
		closeSync(fd);
	}
	const lines = buf.toString("utf8").replace(/\r/g, "\n").split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"), "");
		const frac = line.match(/(\d+)\s*\/\s*(\d+)/);
		if (!frac) continue;
		const value = Number(frac[1]);
		const max = Number(frac[2]);
		if (!max || value > max) continue;
		const phase = line
			.slice(0, frac.index)
			.replace(/\d+%/g, "")
			.replace(/[|▏▎▍▌▋▊▉█]+/g, " ")
			.replace(/\s+/g, " ")
			.replace(/:\s*$/, "")
			.trim() || "Sampling";
		return { value, max, phase };
	}
	return null;
}

let progressSavedAt = 0;
let progressTimer = null;
function noteProgress(job, progress) {
	if (!progress?.max) return;
	const prev = job.progress;
	if (prev && prev.value === progress.value && prev.max === progress.max && prev.phase === progress.phase) return;
	job.progress = { value: progress.value, max: progress.max, phase: progress.phase || "Working" };
	const now = Date.now();
	if (now - progressSavedAt >= 800) {
		progressSavedAt = now;
		saveJobs();
		return;
	}
	if (progressTimer) return;
	progressTimer = setTimeout(() => {
		progressTimer = null;
		progressSavedAt = Date.now();
		saveJobs();
	}, 800);
}

function followRunningProgress() {
	const job = jobs.find((item) => item.status === "running");
	if (!job) return;
	const bar = latestLogProgress(Date.parse(job.startedAt || 0));
	if (bar) noteProgress(job, bar);
}

function watchComfyProgress(clientId, promptId, job, graph) {
	const titles = {};
	for (const [id, node] of Object.entries(graph || {})) {
		if (node && typeof node === "object") titles[id] = node.class_type || id;
	}
	let ws;
	try {
		ws = new WebSocket(`ws://127.0.0.1:8188/ws?clientId=${encodeURIComponent(clientId)}`);
	} catch {
		return null;
	}
	ws.addEventListener("message", (event) => {
		let msg;
		try {
			msg = JSON.parse(event.data);
		} catch {
			return;
		}
		const data = msg?.data || {};
		if (data.prompt_id && data.prompt_id !== promptId) return;
		if (msg.type === "progress") {
			noteProgress(job, {
				value: Number(data.value) || 0,
				max: Number(data.max) || 0,
				phase: titles[String(data.node)] || job.progress?.phase || "Working",
			});
		} else if (msg.type === "executing" && data.node) {
			noteProgress(job, {
				value: job.progress?.value || 0,
				max: job.progress?.max || 0,
				phase: titles[String(data.node)] || "Working",
			});
		}
	});
	ws.addEventListener("error", () => {});
	return ws;
}

function ensureSeed(inputs) {
	const n = Number(inputs?.seed);
	if (Number.isFinite(n) && n > 0) {
		inputs.seed = Math.floor(n);
		return inputs.seed;
	}
	inputs.seed = (randomBytes(4).readUInt32BE(0) % 2147483646) + 1;
	return inputs.seed;
}

async function runComfy(workflow, inputs, job) {
	// A still batch draws a fresh seed per image. One panel seed would repeat the same picture.
	if (inputs && !(Number(inputs.seed) > 0)) {
		if (job?.kind === "fleet_still" || job?.kind === "txt2img" || job?.kind === "image_edit" || job?.kind === "interview") {
			inputs.seed = (randomBytes(4).readUInt32BE(0) % 2147483646) + 1;
		} else if (job?.inputs?.seed) inputs.seed = job.inputs.seed;
	}
	const path = join(WORKFLOW_DIR, `${workflow}.json`);
	if (!existsSync(path)) throw new Error(`workflow ${workflow}.json is not on this studio`);
	await comfyUpReal();
	if (loadedWorkflow && loadedWorkflow !== workflow) {
		if (job) {
			job.summary = "Loading the next model";
			job.progress = { phase: "Loading the next model", value: 0, max: 1 };
			saveJobs();
		}
		await restartComfyForNextModel(job);
	}
	loadedWorkflow = workflow;
	if (
		isComposeWorkflow(workflow) &&
		inputs &&
		typeof inputs.image1 === "string" &&
		!inputs.kleinSize &&
		!(Number(inputs.width) > 0 && Number(inputs.height) > 0)
	) {
		// No size asked: draw at Picture 1's aspect, as the 3090 boxes do.
		const fit = await composeSizeForImage(join(COMFY_DIR, "input", basename(inputs.image1))).catch(() => null);
		if (fit) inputs.kleinSize = fit;
	}
	const graph = applyInputs(JSON.parse(readFileSync(path, "utf8")), workflow, inputs);
	const clientId = token(8);
	let res;
	try {
		res = await fetch(`${COMFY_URL}/prompt`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ prompt: graph, client_id: clientId }),
			signal: AbortSignal.timeout(120_000),
		});
	} catch (err) {
		throw new Error(err?.name === "TimeoutError" ? "Comfy did not accept the next model" : err?.message || String(err));
	}
	const text = await res.text();
	if (!res.ok) throw new Error(`Comfy ${res.status}: ${text.slice(0, 400)}`);
	const promptId = JSON.parse(text).prompt_id;
	if (!promptId) throw new Error("Comfy did not return a prompt id");
	if (job) {
		job.comfyPromptId = promptId;
		saveJobs();
	}
	const ws = job ? watchComfyProgress(clientId, promptId, job, graph) : null;
	try {
		return await waitForComfy(promptId, job);
	} finally {
		try {
			ws?.close();
		} catch {
			/* the socket may already be closed */
		}
	}
}

async function waitForComfy(promptId, job) {
	const deadline = Date.now() + 3 * 60 * 60_000;
	while (Date.now() < deadline) {
		await sleep(2000);
		if (job) followRunningProgress();
		let hist;
		try {
			hist = await fetch(`${COMFY_URL}/history/${promptId}`);
		} catch {
			if (comfyChild) continue;
			throw new Error("Comfy stopped while loading this model. It will start fresh on the next run.");
		}
		if (!hist.ok) continue;
		const body = await hist.json();
		const row = body[promptId];
		if (!row) continue;
		const status = row.status?.status_str;
		if (status === "error") {
			const msg = JSON.stringify(row.status?.messages || row).slice(0, 600);
			throw new Error(msg);
		}
		if (row.status?.completed || status === "success") return row;
	}
	throw new Error("Comfy job timed out");
}

function newestComfyOutput(sinceMs) {
	const dir = join(COMFY_DIR, "output");
	if (!existsSync(dir)) return null;
	let best = null;
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		let info;
		try {
			info = statSync(full);
		} catch {
			continue;
		}
		if (!info.isFile() || info.mtimeMs < sinceMs || info.size < 1000) continue;
		if (!best || info.mtimeMs > best.mtime) best = { name, mtime: info.mtimeMs };
	}
	return best;
}

function resumeRunningComfy() {
	const job = jobs.find((item) => item.status === "running" && (JOBS[item.kind]?.workflow || item.kind === "lip_sync"));
	if (!job) return;
	if (job.kind === "lip_sync") {
		job.status = "queued";
		job.error = null;
		job.progress = null;
		job.comfyPromptId = null;
		saveJobs();
		return;
	}
	running = true;
	accountQuiet.see(true);
	(async () => {
		try {
			let promptId = job.comfyPromptId || null;
			if (!promptId) {
				for (let attempt = 0; attempt < 15 && !promptId; attempt++) {
					try {
						const res = await fetch(`${COMFY_URL}/queue`);
						if (res.ok) {
							const queue = await res.json();
							const row = queue?.queue_running?.[0];
							promptId = Array.isArray(row) ? row[1] : null;
							if (!promptId && Array.isArray(queue?.queue_running) && queue.queue_running.length === 0) break;
						}
					} catch {
						/* Comfy is still the process we left running */
					}
					if (!promptId) await sleep(2000);
				}
			}
			if (!promptId) {
				const since = Date.parse(job.startedAt || 0);
				let copied = null;
				for (let attempt = 0; attempt < 20 && !copied; attempt++) {
					const file = newestComfyOutput(since);
					if (file) copied = copyComfyOutput({ filename: file.name }, job);
					else await sleep(2000);
				}
				if (!copied) throw new Error("Comfy stopped before this job finished");
				job.outputName = copied;
				job.progress = null;
				job.status = "done";
				return;
			}
			job.comfyPromptId = promptId;
			saveJobs();
			const history = await waitForComfy(promptId, job);
			const file = firstOutputFile(history);
			if (!file) throw new Error("Comfy finished without an output file");
			const destName = copyComfyOutput(file, job);
			if (!destName) throw new Error("Comfy output file was not on disk");
			job.outputName = destName;
			job.progress = null;
			job.status = "done";
		} catch (err) {
			job.status = "error";
			job.error = formatJobError(err);
		} finally {
			job.finishedAt = new Date().toISOString();
			saveJobs();
			await reportFleetJob(job);
			await releaseAfterJob(job);
			running = false;
			setTimeout(pump, 50);
			wakeAccountJobs();
		}
	})();
}

function firstOutputFile(history) {
	const outputs = history?.outputs || {};
	for (const node of Object.values(outputs)) {
		for (const key of ["images", "gifs", "videos", "files", "glb", "mesh", "audio"]) {
			const list = node?.[key];
			if (!Array.isArray(list) || list.length === 0) continue;
			const file = list[0];
			if (file?.filename) return file;
		}
	}
	return null;
}

function copyComfyOutput(file, job) {
	const sub = file.subfolder ? `${file.subfolder}/` : "";
	const src = join(COMFY_DIR, "output", sub, file.filename);
	if (!existsSync(src)) return null;
	const destName = `${job.id}${extname(file.filename) || ""}`;
	const dest = join(DATA, "outputs", destName);
	writeFileSync(dest, readFileSync(src));
	return destName;
}

async function speak(job, inputs) {
	const text = String(inputs.text || inputs.prompt || "").trim();
	if (!text) throw new Error("Write the script.");
	await releaseComfy();
	if (inputs.refAudio) requireFreeRam("Chatterbox", 8 * 1024 ** 3);
	const leaf = basename(String(inputs.speechName || "speech.wav")).replace(/[^A-Za-z0-9._-]/g, "") || "speech.wav";
	const wav = join(DATA, "jobs", job.id, leaf);
	const args = [TTS, "--text", text, "--out", wav];
	if (inputs.refAudio) args.push("--ref-audio", inputs.refAudio);
	else args.push("--voice", inputs.voice || "af_heart");
	job.summary = inputs.refAudio ? "Cloning the voice" : "Narrating";
	saveJobs();
	await runPy(args);
	inputs.audioPath = wav;
	return wav;
}

async function runLipSync(job, inputs) {
	const source = inputs.source || "image_voice";
	if (source === "image_voice" || source === "image_audio") {
		// From a still: the app's scene job walks it, speaks the script (or takes the
		// uploaded voice) and puts it on the mouth, as editor_animate_image does.
		if (!inputs.imagePath) throw new Error("Upload an image.");
		const motion = String(inputs.motionPrompt || inputs.prompt || "").trim();
		if (!motion) throw new Error("Write a prompt for the video.");
		inputs.motionPrompt = motion;
		if (source === "image_audio" && !inputs.audioPath) throw new Error("Upload the audio or write a script.");
		if (source === "image_voice" && !String(inputs.text || "").trim()) throw new Error("Write the script.");
		await runDropdownScene(job, inputs);
		job.summary = job.summary ? `Lip sync · ${job.summary}` : "Lip sync";
		return;
	}
	// A voice on an existing video was MuseTalk's, removed 2026-12-03 (D14).
	throw new Error("Putting a voice on an existing video is no longer offered. Start from an image: Wan S2V draws the clip and the speaking mouth together.");
}

function sourcePaths(inputs) {
	const paths = [];
	if (inputs.imagePath) paths.push(inputs.imagePath);
	for (const extra of inputs.imagePaths || []) {
		if (extra && !paths.includes(extra)) paths.push(extra);
	}
	return paths;
}

function wantsFrame(inputs) {
	if (inputs.backgroundPath) return true;
	if ((inputs.imagePaths || []).length > 1) return true;
	if (inputs.backgroundMode === "inpaint" || inputs.backgroundMode === "redraw") return true;
	return Boolean(String(inputs.aspectRatio || "").trim() || inputs.width || inputs.height);
}

function stampOutputSize(kind, inputs) {
	const fromImage = kind === "i2v" || kind === "scene" || kind === "talk" || kind === "interview" || (kind === "lip_sync" && (inputs.source === "image_voice" || inputs.source === "image_audio"));
	const size = fromImage ? resolveVideoSize(inputs) : kind === "txt2img" || kind === "image_edit" ? resolveStillSize(inputs) : null;
	if (!size) return null;
	inputs.width = size.width;
	inputs.height = size.height;
	return size;
}


async function comfyToJobFile(job, workflow, inputs, leaf) {
	const history = await runComfy(workflow, inputs, job);
	const file = firstOutputFile(history);
	if (!file) throw new Error("Comfy finished without an output file");
	const sub = file.subfolder ? `${file.subfolder}/` : "";
	const src = join(COMFY_DIR, "output", sub, file.filename);
	if (!existsSync(src)) throw new Error("Comfy output file was not on disk");
	const dest = join(DATA, "jobs", job.id, leaf);
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, readFileSync(src));
	return dest;
}

function publishJobFile(job, src, suffix = "") {
	const destName = `${job.id}${suffix}${extname(src) || ".png"}`;
	const dest = join(DATA, "outputs", destName);
	writeFileSync(dest, readFileSync(src));
	return destName;
}

async function reframeStill(job, inputs, budget) {
	const sources = sourcePaths(inputs);
	if (!sources.length || !wantsFrame(inputs)) return null;
	const sourceSize = await probeImageSize(sources[0]);
	let target = budget === "video" ? resolveVideoSize(inputs) : resolveStillSize(inputs);
	if (!target && inputs.backgroundPath) {
		const plate = await probeImageSize(inputs.backgroundPath);
		target = budget === "video" ? resolveVideoSize(plate) : resolveStillSize(plate);
	}
	if (!target) target = { width: sourceSize.width, height: sourceSize.height };
	inputs.width = target.width;
	inputs.height = target.height;
	const fit = frameFit(sourceSize.width, sourceSize.height, target.width, target.height);
	const plan = chooseFramePlan(fit, inputs.backgroundMode || "auto", {
		background: Boolean(inputs.backgroundPath),
		extraSubjects: sources.length > 1,
	});
	const dir = join(DATA, "jobs", job.id);
	mkdirSync(dir, { recursive: true });
	const prompt = String(inputs.prompt || inputs.motionPrompt || "").trim();
	if (plan === "same" && sources.length === 1 && !inputs.backgroundPath) {
		if (prompt && budget === "still" && job.kind === "image_edit") return null;
		if (sourceSize.width === target.width && sourceSize.height === target.height) {
			return { path: sources[0], plan, width: target.width, height: target.height, usedComfy: false };
		}
		const dest = join(dir, "scaled.png");
		await scaleExact(sources[0], dest, target.width, target.height);
		return { path: dest, plan, width: target.width, height: target.height, usedComfy: false };
	}
	// Same share as extendEditedStill: past 8% of the frame, redraw and place the subjects.
	const added = 1 - (sourceSize.width * sourceSize.height) / (target.width * target.height);
	const ranPlan = plan === "ends" && added > 0.08 ? "sides" : plan;
	job.summary = ranPlan === "ends" ? "Extending the background" : "Building the background";
	saveJobs();
	const cast = await referenceCast(sources, prompt, inputs.backgroundPath);
	const bytes = await extendEditedStill({
		editedBytes: cast.subjects[0],
		subjects: cast.subjects,
		frame: { plan: ranPlan, width: target.width, height: target.height },
		jobId: job.id,
		scenePrompt: prompt,
		backgroundPrompt: prompt,
		plateBytes: cast.plateBytes,
		runStill: (stillInputs) => runSharedStill(job, stillInputs),
	});
	const dest = join(dir, "reframed.png");
	writeFileSync(dest, bytes);
	return { path: dest, plan: ranPlan, width: target.width, height: target.height, usedComfy: true };
}


/**
 * A picture a job names. A file must be in this panel's job, output, upload or
 * cache folders (or Comfy's), and a URL must be public: an account job's
 * arguments come from the app, and must not read this machine's secrets or
 * reach its metadata service (../ai-image-video/src/box-guards.mjs).
 */
async function readPicture(url) {
	const local = localFilePath(url);
	if (local) return readFileSync(assertAllowedLocalRef(local));
	if (existsSync(url)) return readFileSync(assertAllowedLocalRef(url));
	const res = await guardedFetch(url);
	if (!res.ok) throw new Error(`Could not read a reference photo (${res.status})`);
	return Buffer.from(await res.arrayBuffer());
}

/** Same photo roles as the 3090: one picture can be the room, the others the people. */
async function referenceCast(sources, prompt, backgroundPath) {
	const subjects = sources.map((path) => readFileSync(path));
	let plateBytes = backgroundPath && existsSync(backgroundPath) ? readFileSync(backgroundPath) : undefined;
	if (plateBytes || sources.length < 2) return { subjects, plateBytes };
	try {
		let chosen = sources;
		try {
			const picked = await chooseReferenceUrls(prompt, sources, readPicture);
			if (Array.isArray(picked) && picked.length) chosen = picked;
		} catch (err) {
			console.warn("[panel] reference choose skipped", err?.message ?? err);
		}
		const roles = await splitReferenceRoles(chosen, readPicture);
		const plateAt = pickBackgroundIndex(
			roles.map((item) => item?.role ?? null),
			prompt,
		);
		const people = roles.filter((item, index) => item && index !== plateAt && item.role !== "plate");
		if (plateAt != null && roles[plateAt]?.bytes && people.length) {
			return {
				plateBytes: Buffer.from(roles[plateAt].bytes),
				subjects: people.map((item) => Buffer.from(item.bytes)),
			};
		}
	} catch (err) {
		console.warn("[panel] reference roles skipped", err?.message ?? err);
	}
	return { subjects, plateBytes };
}

async function runSharedStill(job, inputs) {
	const workflow = inputs.workflow || composeWorkflowName();
	const history = await runComfy(workflow, inputs, job);
	const file = firstOutputFile(history);
	if (!file) return null;
	const sub = file.subfolder ? `${file.subfolder}/` : "";
	const src = join(COMFY_DIR, "output", sub, file.filename);
	if (!existsSync(src)) return null;
	return { bytes: readFileSync(src) };
}

async function useReframedStill(job, inputs, budget) {
	const framed = await reframeStill(job, inputs, budget);
	if (!framed) return null;
	inputs.imagePath = framed.path;
	inputs.image1Path = framed.path;
	inputs.width = framed.width;
	inputs.height = framed.height;
	if (framed.usedComfy && budget === "video") await releaseComfy();
	return framed;
}

function blenderScript(name) {
	const candidates = [
		join(HERE, "..", "ai-image-video", "scripts", name),
		join(APP_ROOT, "scripts", name),
		`/app/scripts/${name}`,
	];
	return candidates.find((path) => existsSync(path)) || null;
}

async function runRoom(job, inputs) {
	const script = blenderScript("set-cuboid.py");
	if (!script) throw new Error("set-cuboid.py is not on this studio");
	const dir = join(DATA, "jobs", job.id);
	mkdirSync(dir, { recursive: true });
	const listed =
		Array.isArray(inputs.photos) && inputs.photos.length
			? inputs.photos
			: (inputs.imagePaths || []).filter(Boolean);
	const tagged = roomPhotosFromList(listed);
	const photos = [];
	for (const photo of tagged) {
		let url = photo.url;
		if (!existsSync(url)) {
			const leaf = String(url).split("?")[0];
			const dest = join(dir, `${photo.face}${extname(leaf) || ".jpg"}`);
			writeFileSync(dest, await readPicture(url));
			url = dest;
		}
		photos.push({ ...photo, url });
	}
	if (!photos.length) throw new Error("Upload at least one wall photo.");
	const specPath = join(dir, "room.json");
	const outPath = join(dir, "room.glb");
	writeFileSync(
		specPath,
		JSON.stringify({
			name: inputs.name || "room",
			kind: inputs.roomKind || "room",
			storey: inputs.storey ?? 3,
			sizeMeters: inputs.sizeMeters || { x: 4, y: 3, z: 2.5 },
			photos,
		}),
	);
	job.summary = "Baking the room in Blender";
	saveJobs();
	await releaseComfy();
	await runBlenderPython({
		scriptPath: script,
		scriptArgs: ["--spec", specPath, "--out", outPath],
		timeoutMs: 5 * 60_000,
		workDir: dir,
	});
	if (!existsSync(outPath)) throw new Error("Blender produced no GLB");
	job.outputName = publishJobFile(job, outPath);
	job.summary = "Blender room";
}

async function runBlenderObject(job, inputs) {
	const script = blenderScript("object-bake.py");
	if (!script) throw new Error("object-bake.py is not on this studio");
	const source = inputs.sourcePath || inputs.sourceUrl;
	if (!source) throw new Error("Send a GLB.");
	const dir = join(DATA, "jobs", job.id);
	mkdirSync(dir, { recursive: true });
	let sourcePath = source;
	if (!existsSync(sourcePath)) {
		sourcePath = join(dir, "source.glb");
		writeFileSync(sourcePath, await readPicture(source));
	}
	const specPath = join(dir, "object.json");
	const outPath = join(dir, "object.glb");
	writeFileSync(
		specPath,
		JSON.stringify({ source: sourcePath, ops: inputs.ops || ["recenter", "unitScale"] }),
	);
	job.summary = "Baking the object in Blender";
	saveJobs();
	await releaseComfy();
	await runBlenderPython({
		scriptPath: script,
		scriptArgs: ["--spec", specPath, "--out", outPath],
		timeoutMs: 3 * 60_000,
		workDir: dir,
	});
	if (!existsSync(outPath)) throw new Error("Blender produced no GLB");
	job.outputName = publishJobFile(job, outPath);
	job.summary = "Blender object";
}

function runTimed(cmd, args, timeoutMs) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args);
		let text = "";
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
			reject(new Error(`${cmd} timed out`));
		}, timeoutMs);
		child.stdout?.on("data", (d) => {
			text += String(d);
		});
		child.stderr?.on("data", (d) => {
			text += String(d);
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(text);
			else reject(new Error((text || `${cmd} exited ${code}`).trim().slice(-800)));
		});
	});
}

function chooseUpscaleModel(video, nativeScale) {
	const anime = (scale) => upscaleModelFiles("realesr-animevideov3", scale).every((p) => existsSync(p));
	const plus = upscaleModelFiles("realesrgan-x4plus", 4).every((p) => existsSync(p));
	if (!video && nativeScale === 4 && plus) return { model: "realesrgan-x4plus", scale: 4 };
	for (const scale of [nativeScale, 4, 3, 2]) {
		if (anime(scale)) return { model: "realesr-animevideov3", scale };
	}
	if (plus) return { model: "realesrgan-x4plus", scale: 4 };
	throw new Error("Real-ESRGAN is not on this machine yet.");
}

async function probePlayback(file) {
	const raw = await runCmd("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file]);
	const start = String(raw).indexOf("{");
	if (start < 0) throw new Error("Could not read the video.");
	return parseProbeInfo(JSON.parse(String(raw).slice(start)));
}

async function runRealEsrgan(input, output, model, scale) {
	await runTimed(
		upscaleBinPath(),
		["-i", input, "-o", output, "-n", model, "-s", String(scale), "-m", upscaleModelsDir(), "-f", "png"],
		600_000,
	);
}

async function runUpscale(job, inputs) {
	const src = inputs.sourcePath;
	if (!src || !existsSync(src)) throw new Error("The source file is missing.");
	if (!upscaleBinariesPresent()) throw new Error("Real-ESRGAN is not on this machine yet.");
	const video = rasterKind(src) === "video";
	const size = await probeImageSize(src);
	const plan = upscalePlan({
		sourceWidth: size.width,
		sourceHeight: size.height,
		width: inputs.width,
		scale: inputs.width ? undefined : inputs.scale,
		video,
	});
	let playback = null;
	if (video) {
		playback = await probePlayback(src);
		if (playback.duration > MAX_SOURCE_SEC) {
			throw new Error(`Clip is ${playback.duration.toFixed(1)}s. Upscale stops at ${MAX_SOURCE_SEC}s.`);
		}
		const frames = Math.ceil(playback.duration * playback.fps);
		if (frames > MAX_FRAMES) {
			throw new Error(`Clip is about ${frames} frames. Upscale stops at ${MAX_FRAMES} frames.`);
		}
	}
	job.summary = upscaleSummary(plan, { byWidth: Boolean(inputs.width) });
	job.progress = { phase: "Upscaling", value: 1, max: 2 };
	job.inputs.scale = plan.scale;
	saveJobs();
	await releaseComfy();
	const work = join(DATA, "jobs", job.id);
	mkdirSync(work, { recursive: true });
	const picked = chooseUpscaleModel(video, plan.nativeScale);
	let produced;
	if (!video) {
		const nativeOut = join(work, "native.png");
		await runRealEsrgan(src, nativeOut, picked.model, picked.scale);
		produced = nativeOut;
		const nativeSize = await probeImageSize(nativeOut);
		if (nativeSize.width !== plan.width || nativeSize.height !== plan.height) {
			produced = join(work, "exact.png");
			await scaleExact(nativeOut, produced, plan.width, plan.height);
		}
	} else {
		const framesIn = join(work, "frames");
		const framesOut = join(work, "frames-out");
		mkdirSync(framesIn, { recursive: true });
		mkdirSync(framesOut, { recursive: true });
		await runTimed("ffmpeg", ["-y", "-i", src, "-vsync", "0", join(framesIn, "%08d.png")], 180_000);
		await runRealEsrgan(framesIn, framesOut, picked.model, picked.scale);
		produced = join(work, "out.mp4");
		const args = [
			"-y",
			"-framerate",
			String(playback.fps),
			"-i",
			join(framesOut, "%08d.png"),
			"-i",
			src,
			"-map",
			"0:v:0",
			"-vf",
			`scale=${plan.width}:${plan.height}`,
			...h264Args({ crf: 16 }),
			"-pix_fmt",
			"yuv420p",
		];
		if (playback.hasAudio) args.push("-map", "1:a:0?", "-c:a", "aac", "-b:a", "192k", "-shortest");
		else args.push("-an");
		args.push(produced);
		await runTimed("ffmpeg", args, 180_000);
	}
	job.outputName = publishJobFile(job, produced);
	job.width = plan.width;
	job.height = plan.height;
	job.summary = upscaleSummary(plan, { byWidth: Boolean(inputs.width) });
}

/** Download https stills into Comfy's input folder. Shared runners pass URLs. */
async function stageWorkflowInputs(name, inputs) {
	if (!inputs || typeof inputs !== "object") return inputs;
	const next = { ...inputs };
	const stamp = Date.now();
	const stage = async (value, leaf) => {
		if (typeof value !== "string" || !value) return value;
		const local = localFilePath(value);
		if (local) value = local;
		if (/^https?:\/\//i.test(value)) return writeComfyBytes(`${leaf}-${stamp}.png`, await readPicture(value));
		if ((value.startsWith("/") || value.includes("\\")) && existsSync(value)) {
			const ext = extname(value).toLowerCase() || ".png";
			return writeComfyBytes(`${leaf}-${stamp}${ext}`, readFileSync(assertAllowedLocalRef(value)));
		}
		return value;
	};
	if (next.image) next.image = await stage(next.image, "input");
	if (next.initImage) next.initImage = await stage(next.initImage, "init");
	if (next.endImage) next.endImage = await stage(next.endImage, "end");
	if (next.end_image) next.end_image = await stage(next.end_image, "end2");
	for (const key of ["image1", "image2", "image3"]) {
		if (next[key]) next[key] = await stage(next[key], key);
	}
	if (Array.isArray(next.images)) {
		const staged = [];
		for (let i = 0; i < next.images.length; i++) staged.push(await stage(next.images[i], `ref${i + 1}`));
		next.images = staged;
		for (let i = 0; i < Math.min(3, staged.length); i++) {
			const key = `image${i + 1}`;
			if (typeof next[key] !== "string" || /^https?:\/\//i.test(next[key]) || next[key].startsWith("/") || next[key].includes("\\")) {
				next[key] = staged[i];
			}
		}
	}
	return next;
}

/** Comfy history → the bytes a 3090 locked workflow returns. */
async function lockedWorkflowBytes(job, opts) {
	const inputs = await stageWorkflowInputs(opts.name, opts.inputs || {});
	const history = await runComfy(opts.name, inputs, job);
	const file = firstOutputFile(history);
	if (!file?.filename) return { bytes: null };
	const sub = file.subfolder ? `${file.subfolder}/` : "";
	const src = join(COMFY_DIR, "output", sub, file.filename);
	if (!existsSync(src)) return { bytes: null };
	const ext = extname(file.filename).toLowerCase();
	const contentType =
		ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "application/octet-stream";
	const generationRecipe = {};
	if (inputs?.seed) generationRecipe.seed = inputs.seed;
	if (inputs?.width) generationRecipe.width = inputs.width;
	if (inputs?.height) generationRecipe.height = inputs.height;
	return {
		bytes: readFileSync(src),
		filename: file.filename,
		contentType,
		...(Object.keys(generationRecipe).length ? { generationRecipe } : {}),
	};
}

/**
 * Same character bake as a 3090: TRELLIS (watertight, character) then
 * the biped rig. A product mesh uses the packshot runner.
 */
async function runCharacterMesh(job, inputs) {
	const photo = inputs.imagePath || sourcePaths(inputs)[0];
	if (!photo || !existsSync(photo)) throw new Error("Upload a photo of the character.");
	const image = await placeComfyInput(photo);
	job.summary = "Building the character";
	saveJobs();
	const produced = await runMeshJob(
		{ jobId: job.id, tool: "editor_generate_mesh", args: { image } },
		{
			runLockedWorkflow: (opts) => lockedWorkflowBytes(job, opts),
			freeComfy: releaseComfy,
			reportProgress: (snap) => {
				const value = Number(snap?.progress);
				job.summary = snap?.message || job.summary;
				if (Number.isFinite(value)) {
					job.progress = { phase: snap?.phase || "Working", value, max: 100 };
				}
				saveJobs();
			},
		},
	);
	if (!produced?.bytes?.length) throw new Error("Character mesh finished without a file.");
	const staged = join(DATA, "jobs", job.id, "character.glb");
	writeFileSync(staged, Buffer.from(produced.bytes));
	job.outputName = publishJobFile(job, staged);
	job.rigged = produced.rigged === true;
	job.visemeMorphs = produced.visemeMorphs ?? [];
	job.faceMorphs = produced.faceMorphs ?? [];
	job.animations = produced.animations ?? [];
	job.summary = produced.rigged ? "Character mesh · rigged" : "Character mesh";
}

/** Account scene: the same runner a 3090 uses, including T2V, S2V, and draft. */
async function runFleetScene(job, inputs) {
	const args = inputs.sceneArgs && typeof inputs.sceneArgs === "object" ? inputs.sceneArgs : {};
	job.summary = sceneAccountSummary(args);
	saveJobs();
	const produced = await runSceneJob(
		{ jobId: job.id, tool: job.fleet?.tool || "editor_animate_scene", args },
		{
			runLockedWorkflow: (opts) => lockedWorkflowBytes(job, opts),
			fetchBytes: async (url) => new Uint8Array(await readPicture(url)),
			writeComfyInput: (name, bytes) => writeComfyBytes(name, bytes),
			freeComfy: releaseComfy,
			reportProgress: (snap) => {
				const value = Number(snap?.progress);
				job.summary = snap?.message || job.summary;
				if (Number.isFinite(value)) {
					job.progress = { phase: snap?.phase || "Working", value, max: 100 };
				}
				saveJobs();
			},
		},
	);
	if (!produced?.bytes?.length) throw new Error("Scene finished without a video.");
	const staged = join(DATA, "jobs", job.id, "scene.mp4");
	writeFileSync(staged, Buffer.from(produced.bytes));
	job.outputName = publishJobFile(job, staged);
	job.summary = sceneAccountSummary(args);
	if (produced.seed) job.inputs.seed = produced.seed;
}

/** Account stills: the same batch, gate, cutout, text, and body-hold compose a 3090 runs. */
async function runFleetStill(job, inputs) {
	const args = inputs.stillArgs && typeof inputs.stillArgs === "object" ? inputs.stillArgs : {};
	const tool = job.fleet?.tool || inputs.stillTool || "editor_generate_image";
	job.summary = tool === "editor_compose_image" ? "Composing the still" : "Drawing stills";
	job.mode = tool === "editor_compose_image" ? "compose" : "txt2img";
	saveJobs();
	const still = await runStillJob(
		{ jobId: job.id, tool, args },
		{
			runLockedWorkflow: (opts) => lockedWorkflowBytes(job, opts),
			fetchBytes: async (url) => new Uint8Array(await readPicture(url)),
			reportProgress: (snap) => {
				const value = Number(snap?.progress);
				job.summary = snap?.message || job.summary;
				if (Number.isFinite(value)) job.progress = { phase: snap?.phase || "Working", value, max: 100 };
				saveJobs();
			},
		},
	);
	const dir = join(DATA, "jobs", job.id);
	mkdirSync(dir, { recursive: true });
	job.stillParts = [];
	for (const [i, img] of still.kept.entries()) {
		const ext = img.png ? "png" : "jpg";
		const file = join(dir, `still-${i + 1}.${ext}`);
		writeFileSync(file, Buffer.from(img.bytes));
		job.stillParts.push({ file, png: img.png === true, nsfw: img.nsfw, face: img.face, body: img.body });
	}
	job.discarded = still.discarded;
	job.backgroundRemoved = still.backgroundRemoved === true;
	job.generationRecipe = still.generationRecipe;
	job.contentType = still.contentType;
	job.outputNames = [];
	for (let i = 0; i < job.stillParts.length; i++) {
		job.outputNames.push(publishJobFile(job, job.stillParts[i].file, i === 0 ? "" : `-${i + 1}`));
	}
	job.outputName = job.outputNames[0] || "";
	const kept = job.stillParts.length;
	const dropped = Array.isArray(still.discarded) ? still.discarded.length : 0;
	if (!kept) {
		const why = (still.discarded || [])
			.map((row) => row?.reason)
			.filter(Boolean)
			.slice(0, 3)
			.join(", ");
		throw new Error(why ? `Nothing passed the check (${why}).` : "Nothing passed the check.");
	}
	job.summary = `Drew ${kept + dropped} · kept ${kept}`;
}

function flagOn(value) {
	const text = String(value ?? "").trim().toLowerCase();
	return text === "1" || text === "true" || text === "on" || text === "yes";
}

/** Dropdown stills use the same batch, gate, cutout, text, and body-hold compose as a 3090. */
async function runDropdownStill(job, inputs) {
	const compose = job.kind === "image_edit";
	const prompt = String(inputs.prompt || "").trim();
	if (!prompt) throw new Error("Write a prompt.");
	if (compose && !sourcePaths(inputs).length) throw new Error("Upload a photo.");
	const split = splitGeneratePrompt(prompt);
	const size = resolveStillSize(inputs);
	const args = {
		prompt: compose ? split.edit || prompt : prompt,
		scenePrompt: prompt,
		...(Number(inputs.seed) > 0 ? { seed: Number(inputs.seed) } : {}),
		...(compose
			? {
					editPrompt: split.edit || prompt,
					backgroundPrompt: split.background,
					images: sourcePaths(inputs),
					keepScene: true,
					holdPhysique: true,
					skipComposeBodyLock: true,
					requireFace: false,
				}
			: {
					count: Math.min(16, Math.max(1, Math.round(Number(inputs.count) || 1))),
					requireFace: false,
				}),
		...(size ? { width: size.width, height: size.height } : {}),
		...(inputs.removeBackground ? { removeBackground: true } : {}),
		...(inputs.referencePath ? { referenceImage: inputs.referencePath } : {}),
		...(inputs.backgroundPath ? { backgroundImage: inputs.backgroundPath, reframePlate: true } : {}),
		...(compose && /2511/.test(String(inputs.model ?? "")) ? { editModel: "qwen-edit-2511" } : {}),
	};
	if (compose) {
		const frame = await dropdownComposeFrame(inputs, split);
		if (frame) args.extendFrame = frame;
	}
	inputs.stillArgs = args;
	inputs.stillTool = compose ? "editor_compose_image" : "editor_generate_image";
	await runFleetStill(job, inputs);
}

async function dropdownComposeFrame(inputs, split) {
	const sources = sourcePaths(inputs);
	const size = resolveStillSize(inputs);
	let sourceSize = null;
	if (sources[0] && existsSync(sources[0])) {
		try {
			sourceSize = await probeImageSize(sources[0]);
		} catch {
			sourceSize = null;
		}
	}
	const width = size?.width || sourceSize?.width;
	const height = size?.height || sourceSize?.height;
	if (!(width > 0) || !(height > 0)) return null;
	const fit = sourceSize ? frameFit(sourceSize.width, sourceSize.height, width, height) : { plan: "same" };
	let plan = chooseFramePlan(fit, inputs.backgroundMode || "auto", {
		background: Boolean(inputs.backgroundPath),
		extraSubjects: sources.length > 1,
	});
	const newPlace = typeof split?.background === "string" && split.background && !/this place/.test(split.background);
	if (newPlace && plan !== "sides") plan = "sides";
	if (plan === "same" && !inputs.backgroundPath) return null;
	return { plan: plan === "same" ? "sides" : plan, width, height };
}

/** Dropdown packshot: sharpen, clear-glass stand-in, and a retry when the mesh is flat. */
async function runDropdownProduct(job, inputs) {
	if (!inputs.imagePath || !existsSync(inputs.imagePath)) throw new Error("Upload a product photo.");
	inputs.productArgs = {
		image: await placeComfyInput(inputs.imagePath),
		clearGlass: inputs.clearGlass === true,
	};
	await runFleetProduct(job, inputs);
}

/** Dropdown scene: the same walk, end frame, and S2V speech path as a 3090. */
async function runDropdownScene(job, inputs) {
	const prepared = prepareSceneInputs(inputs, inputs.imagePaths);
	Object.assign(job.inputs, prepared);
	Object.assign(inputs, prepared);
	if (!inputs.imagePath || !existsSync(inputs.imagePath)) throw new Error("Upload a start still.");
	const frame = resolveVideoSize(inputs);
	const script = String(inputs.text || "").trim();
	const args = {
		image: inputs.imagePath,
		motionPrompt: inputs.motionPrompt,
		durationSec: inputs.durationSec,
		...(inputs.endImagePath ? { endImage: inputs.endImagePath } : {}),
		...(frame ? { width: frame.width, height: frame.height } : {}),
		...(inputs.aspectRatio ? { ratio: inputs.aspectRatio, aspectRatio: inputs.aspectRatio } : {}),
		...(String(inputs.model ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase() === "wan5b" ? { videoModel: "wan-5b" } : {}),
	};
	if (script) {
		const wav = await speak(job, { ...inputs, text: script, speechName: "scene-speech.wav" });
		args.script = script;
		args.voiceId = inputs.voice || "af_heart";
		args.speechUrl = wav;
		if (inputs.refAudio) args.referenceAudioUrl = inputs.refAudio;
	} else if (inputs.audioPath && existsSync(inputs.audioPath)) {
		args.script = "Speech";
		args.speechUrl = inputs.audioPath;
	}
	inputs.sceneArgs = args;
	await runFleetScene(job, inputs);
}

/** Account packshot: sharpen, clear-glass stand-in, and a retry when the mesh is flat. */
async function runFleetProduct(job, inputs) {
	const args = inputs.productArgs && typeof inputs.productArgs === "object" ? inputs.productArgs : {};
	job.summary = "Preparing the packshot";
	saveJobs();
	const produced = await runProductMeshJob(
		{ jobId: job.id, tool: "editor_generate_product_mesh", args },
		{
			runLockedWorkflow: (opts) => lockedWorkflowBytes(job, opts),
			fetchBytes: async (url) => new Uint8Array(await readPicture(url)),
			freeComfy: releaseComfy,
			reportProgress: (snap) => {
				const value = Number(snap?.progress);
				job.summary = snap?.message || job.summary;
				if (Number.isFinite(value)) job.progress = { phase: snap?.phase || "Working", value, max: 100 };
				saveJobs();
			},
		},
	);
	if (!produced?.bytes?.length) throw new Error("Product mesh finished without a file.");
	const staged = join(DATA, "jobs", job.id, "packshot.glb");
	writeFileSync(staged, Buffer.from(produced.bytes));
	job.outputName = publishJobFile(job, staged);
	job.glassStandIn = produced.glassStandIn === true;
	job.summary = job.glassStandIn ? "Product mesh · glass stand-in" : "Product mesh";
}

async function runCompare(job, inputs) {
	const urls = Array.isArray(inputs.compareUrls) ? inputs.compareUrls : [];
	if (!urls.length) throw new Error("Add at least one photo to compare.");
	const { gateGeneratedBatch } = await import("../ai-image-video/src/gate-still.mjs");
	let referenceBytes = null;
	if (typeof inputs.referenceUrl === "string" && inputs.referenceUrl) {
		referenceBytes = Buffer.from(await readPicture(inputs.referenceUrl));
	}
	const loaded = [];
	for (const url of urls) {
		loaded.push({ url, bytes: Buffer.from(await readPicture(url)) });
	}
	job.summary = "Comparing faces";
	saveJobs();
	const gated = await gateGeneratedBatch(loaded, {
		referenceBytes,
		minFace: inputs.minFace,
		minBody: inputs.minBody,
		requireFace: inputs.requireFace,
	});
	job.kept = gated.kept.map((row) => ({
		url: row.url,
		face: row.face,
		body: row.body,
		nsfw: row.nsfw,
	}));
	job.discarded = gated.discarded;
	const kept = job.kept.length;
	const dropped = job.discarded.length;
	job.summary = `Compared ${kept + dropped} · kept ${kept}`;
}

const INTERVIEW_PLATE = { width: 832, height: 480 };


const STILL_CACHE_DIR = join(DATA, "still-cache");








async function lastFrameStill(videoPath, dest) {
	await runTimed("ffmpeg", interviewLastFrameArgs(videoPath, dest), 60_000);
	if (!existsSync(dest) || statSync(dest).size < 32) {
		// Nothing decoded in the tail: read the clip through from its start.
		await runTimed("ffmpeg", interviewLastFrameArgs(videoPath, dest, 0), 120_000);
	}
	if (!existsSync(dest) || statSync(dest).size < 32) throw new Error("Could not read the last frame.");
	return dest;
}

async function concatClips(paths, dest) {
	if (paths.length === 1) {
		writeFileSync(dest, readFileSync(paths[0]));
		return dest;
	}
	const list = join(dirname(dest), "concat.txt");
	writeFileSync(
		list,
		paths.map((path) => `file '${path.replace(/'/g, `'\\''`)}'`).join("\n"),
	);
	await runTimed(
		"ffmpeg",
		[
			"-y",
			"-f",
			"concat",
			"-safe",
			"0",
			"-i",
			list,
			...h264Args({ crf: 18 }),
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-movflags",
			"+faststart",
			dest,
		],
		180_000,
	);
	return dest;
}

/** Account-style cutout through the same matte a 3090 still uses (subject-matte.mjs: MediaPipe's segmenter, or a backdrop key). */
async function runCutout(job, inputs) {
	if (!inputs.imagePath || !existsSync(inputs.imagePath)) throw new Error("Upload a photo.");
	job.summary = "Cutting out the background";
	saveJobs();
	const matted = await removeStillBackground(
		readFileSync(inputs.imagePath),
		(stillInputs) => runSharedStill(job, stillInputs),
		job.id,
	);
	if (!matted.removed) throw new Error("Could not cut the background out.");
	const dest = join(DATA, "jobs", job.id, "cutout.png");
	writeFileSync(dest, Buffer.from(matted.bytes));
	try {
		const size = await probeImageSize(dest);
		job.width = size.width;
		job.height = size.height;
	} catch {
		// The PNG is still saved.
	}
	job.outputName = publishJobFile(job, dest);
	job.summary = "Transparent background";
}


















/** Move the account job's clock so a long line is not marked stalled. */
async function touchInterviewFleet(job, phase, value, max, force) {
	if (!job.fleet) return;
	const now = Date.now();
	if (!force && job.fleetTouchedAt && now - job.fleetTouchedAt < 120_000) return;
	job.fleetTouchedAt = now;
	const progress = max ? Math.max(1, Math.min(99, Math.round((Number(value) / Number(max)) * 100))) : 1;
	try {
		await patchFleet(job.fleet, {
			jobId: job.fleet.jobId,
			progress,
			progressMessage: phase,
			progressPhase: phase,
		});
	} catch (err) {
		console.warn("[panel] interview progress", err?.message ?? err);
	}
}

function scriptSegmentsFor(job) {
	const segments = Array.isArray(job.inputs?.segments) ? job.inputs.segments : [];
	if (segments.length < 2) return [];
	if (String(job.inputs?.source || "").startsWith("video") || job.inputs?.videoPath) return [];
	if (!["i2v", "talk", "lip_sync", "scene"].includes(job.kind)) return [];
	return segments;
}

async function segmentPlate(job, inputs, imagePath, keepExtras) {
	const local = {
		...inputs,
		imagePath,
		image1Path: imagePath,
		imagePaths: keepExtras && Array.isArray(inputs.imagePaths) && inputs.imagePaths.length ? inputs.imagePaths : [imagePath],
		endImagePath: "",
	};
	const framed = await useReframedStill(job, local, "video");
	return framed?.path || imagePath;
}

function rememberSegment(job, srcPath, index, total) {
	const name = `${job.id}-seg-${index + 1}.mp4`;
	const dest = join(DATA, "outputs", name);
	mkdirSync(dirname(dest), { recursive: true });
	copyFileSync(srcPath, dest);
	if (!Array.isArray(job.segmentClips)) job.segmentClips = [];
	job.segmentClips.push({ label: `Segment ${index + 1} of ${total}`, name });
	job.outputNames = job.segmentClips.map((clip) => clip.name);
	job.outputName = name;
	job.summary = `Segment ${index + 1} of ${total}`;
	job.progress = { phase: `Segment ${index + 1} of ${total} ready`, value: index + 1, max: total };
	saveJobs();
}




async function runSceneClip(job, inputs, index, total) {
	const text = String(inputs.text || "").trim();
	const wav = text ? await speak(job, { ...inputs, text, speechName: `segment-${index}.wav` }) : "";
	const frame = resolveVideoSize(inputs);
	const args = {
		image: inputs.imagePath,
		motionPrompt: inputs.motionPrompt,
		durationSec: inputs.durationSec,
		seed: inputs.seed,
		...(text ? { script: text, voiceId: inputs.voice || "af_heart", speechUrl: wav } : {}),
		...(inputs.endImagePath ? { endImage: inputs.endImagePath } : {}),
		...(frame ? { width: frame.width, height: frame.height } : {}),
		...(inputs.aspectRatio ? { ratio: inputs.aspectRatio, aspectRatio: inputs.aspectRatio } : {}),
	};
	if (text && inputs.refAudio) args.referenceAudioUrl = inputs.refAudio;
	const produced = await runSceneJob(
		{ jobId: `${job.id}-seg-${index}`, tool: "editor_animate_scene", args },
		{
			runLockedWorkflow: (opts) => lockedWorkflowBytes(job, opts),
			fetchBytes: async (url) => new Uint8Array(await readPicture(url)),
			writeComfyInput: (name, bytes) => writeComfyBytes(name, bytes),
			freeComfy: releaseComfy,
			reportProgress: (snap) => {
				job.summary = snap?.message ? `Segment ${index + 1} of ${total} · ${snap.message}` : job.summary;
				const value = Number(snap?.progress);
				if (Number.isFinite(value)) {
					job.progress = { phase: `Segment ${index + 1} of ${total}`, value, max: 100 };
				}
				saveJobs();
			},
		},
	);
	if (!produced?.bytes?.length) throw new Error(`Segment ${index + 1} finished without a video.`);
	const dest = join(DATA, "jobs", job.id, `segment-${index}.mp4`);
	writeFileSync(dest, Buffer.from(produced.bytes));
	job.comfyPromptId = null;
	return dest;
}

/** A long script is one hop per ~5 seconds, then one joined video. */
async function runScriptSegments(job, inputs) {
	const segments = scriptSegmentsFor(job);
	const total = segments.length;
	const dir = join(DATA, "jobs", job.id);
	mkdirSync(dir, { recursive: true });
	const clips = [];
	for (let i = 0; i < total; i++) {
		const segment = segments[i];
		job.summary = `Segment ${i + 1} of ${total}`;
		job.progress = { phase: `Segment ${i + 1} of ${total}`, value: i, max: total };
		saveJobs();
		let imagePath = inputs.imagePath;
		if (i === 0) imagePath = await segmentPlate(job, inputs, inputs.imagePath, true);
		else if (segment.start === "image" && segment.imagePath) imagePath = await segmentPlate(job, inputs, segment.imagePath, false);
		else imagePath = await lastFrameStill(clips[i - 1], join(dir, `continue-${i}.png`));
		const last = i === total - 1;
		const next = segments[i + 1];
		const towardNext = segment.endOnNext && next?.start === "image" && next.imagePath ? next.imagePath : "";
		const text = String(segment.text || "").trim();
		const motion = String(segment.motion || "").trim() || String(inputs.motionPrompt || "").trim();
		const segInputs = {
			...inputs,
			text,
			motionPrompt: motion,
			imagePath,
			image1Path: imagePath,
			imagePaths: [imagePath],
			endImagePath: towardNext || (last ? inputs.endImagePath || "" : ""),
			durationSec: segmentSeconds(text, segment.durationSec ?? inputs.durationSec),
			seed: (Number(inputs.seed) || 1) + i,
			audioPath: "",
		};
		// Every segment is the app's scene job: walked, spoken, lip-synced or silent.
		const clip = await runSceneClip(job, segInputs, i, total);
		clips.push(clip);
		rememberSegment(job, clip, i, total);
	}
	const joined = join(dir, "segments.mp4");
	await concatClips(clips, joined);
	const fullName = `${job.id}.mp4`;
	writeFileSync(join(DATA, "outputs", fullName), readFileSync(joined));
	job.outputName = fullName;
	job.outputNames = [fullName, ...(job.segmentClips || []).map((clip) => clip.name)];
	job.progress = null;
	job.summary = `Image to Video · ${total} segments`;
}

async function execute(job) {
	job.status = "running";
	job.startedAt = new Date().toISOString();
	job.progress = null;
	saveJobs();
	const dir = join(DATA, "jobs", job.id);
	mkdirSync(dir, { recursive: true });
	const inputs = { ...job.inputs };
	inputs.backgroundMode = backgroundMode(inputs.backgroundMode);
	job.inputs.seed = ensureSeed(inputs);
	saveJobs();
	stampOutputSize(job.kind, inputs);
	// The "Fast Start" AWS image downloads its weights on the first boot: wait for this job's.
	await waitForModels(MODELS_DIR, groupsForJob(job.kind, inputs), {
		onProgress: (phase) => {
			job.progress = { phase, value: 0, max: 1 };
			saveJobs();
		},
	});
	job.progress = null;
	// Its models are in: the rest of the download waits until this job ends (pump releases it).
	releaseDownloadHold = holdDownload(MODELS_DIR, job.id);
	if (["i2v", "talk", "lip_sync", "scene"].includes(job.kind) && !String(inputs.source || "").startsWith("video") && scriptSegmentsFor(job).length < 2) {
		inputs.durationSec = segmentSeconds(inputs.text, inputs.durationSec);
		job.inputs.durationSec = inputs.durationSec;
		saveJobs();
	}

	if (scriptSegmentsFor(job).length > 1) {
		await runScriptSegments(job, inputs);
		return;
	}

	if (job.kind === "upscale") {
		await runUpscale(job, inputs);
		return;
	}

	if (job.kind === "cutout") {
		await runCutout(job, inputs);
		return;
	}

	if (job.kind === "interview") {
		await runInterview(job, inputs);
		return;
	}

	if (job.kind === "lip_sync") {
		await runLipSync(job, inputs);
		return;
	}

	if (job.kind === "narrate") {
		const wav = await speak(job, inputs);
		const destName = `${job.id}.wav`;
		writeFileSync(join(DATA, "outputs", destName), readFileSync(wav));
		job.outputName = destName;
		job.summary = `Narration · ${inputs.refAudio ? "Chatterbox" : inputs.voice || "af_heart"}`;
		return;
	}

	// The app runs a walked still, an image-to-video and a talking still as one
	// scene job (editor_animate_image): the same walk, end frame, voice and lip sync.
	if (job.kind === "scene" || job.kind === "i2v" || job.kind === "talk") {
		await runDropdownScene(job, inputs);
		return;
	}
	if (job.kind === "txt2img" || job.kind === "image_edit") {
		await runDropdownStill(job, inputs);
		return;
	}
	if (job.kind === "product_mesh" && HOST.mesh) {
		await runDropdownProduct(job, inputs);
		return;
	}
	if (
		job.kind === "trellis" ||
		job.kind === "fleet_product" ||
		job.kind === "product_mesh" ||
		job.kind === "character" ||
		job.kind === "room" ||
		job.kind === "blender_object"
	) {
		throw new Error(HOST.mesh ? "Rigging and Blender rooms are not on this machine." : "Mesh, rigging, and Blender rooms run on a Clore GPU.");
	}
	if (job.kind === "fleet_scene") {
		await runFleetScene(job, inputs);
		return;
	}

	if (job.kind === "fleet_still") {
		await runFleetStill(job, inputs);
		return;
	}

	if (job.kind === "compare") {
		await runCompare(job, inputs);
		return;
	}

	throw new Error(`unknown job ${job.kind}`);
}


function reorderQueued(ids) {
	const wanted = Array.isArray(ids) ? ids.map((id) => String(id)) : [];
	const queued = jobs.filter((job) => job.status === "queued");
	const queuedIds = new Set(queued.map((job) => job.id));
	if (wanted.length !== queued.length || new Set(wanted).size !== wanted.length || wanted.some((id) => !queuedIds.has(id))) {
		const error = new Error("Queue changed. Refresh and try again.");
		error.status = 409;
		throw error;
	}
	const byId = new Map(queued.map((job) => [job.id, job]));
	const ordered = wanted.map((id) => byId.get(id));
	let next = 0;
	jobs = jobs.map((job) => (job.status === "queued" ? ordered[next++] : job));
	saveJobs();
}

/** Set by execute once the job's models are in; pump calls it when the job ends. */
let releaseDownloadHold = null;

async function pump() {
	if (running) return;
	const next = jobs.find((j) => j.status === "queued");
	if (!next) return;
	running = true;
	accountQuiet.see(true);
	try {
		await execute(next);
		next.status = "done";
	} catch (err) {
		next.status = "error";
		next.error = formatJobError(err);
	} finally {
		releaseDownloadHold?.();
		releaseDownloadHold = null;
		next.finishedAt = new Date().toISOString();
		saveJobs();
		await reportFleetJob(next);
		await releaseAfterJob(next);
		running = false;
		setTimeout(pump, 50);
		wakeAccountJobs();
	}
}

/**
 * The interview's still cache on this machine: the store interview-job.mjs
 * looks a drawn still up in by its key (the app keeps the same cache in its
 * storage, controller.mjs stillCacheClient).
 */
const localStillCache = {
	async lookup(key, ext) {
		if (!/^[a-f0-9]{64}$/.test(String(key)) || !/^[a-z0-9]+$/.test(String(ext))) return null;
		const file = join(STILL_CACHE_DIR, `${key}.${ext}`);
		return existsSync(file) ? { url: localFileUrl(file) } : { putUrl: file };
	},
	async put(file, bytes) {
		mkdirSync(STILL_CACHE_DIR, { recursive: true });
		writeFileSync(file, Buffer.from(bytes));
	},
};

/** Where each still the interview hands back is kept, so a one-line redo finds it (redoInterviewLine). */
const INTERVIEW_STILL_FILES = { left: "left.png", right: "right.png", background: "background.png", plate: "plate-0.png" };

/**
 * A Street Interview through the app's own runner (salad-worker
 * interview-job.mjs, the job an ai-image-video box runs for
 * editor_interview). Every part it hands back is a file beside the job.
 */
async function runInterview(job, inputs) {
	const work = join(DATA, "jobs", job.id);
	mkdirSync(work, { recursive: true });
	const args = appInterviewArgs(inputs);
	if (!args.beats.length) throw new Error("Add at least one line of dialog.");
	await touchInterviewFleet(job, "Drawing the interview", 0, args.beats.length, true);
	const keep = (part, bytes, ext) => {
		const file = join(work, partFileName(part, ext));
		writeFileSync(file, Buffer.from(bytes));
		return file;
	};
	const result = await runInterviewJob(
		{ jobId: job.id, tool: "editor_interview", args },
		{
			runLockedWorkflow: (opts) => lockedWorkflowBytes(job, opts),
			fetchBytes: async (url) => new Uint8Array(await readPicture(url)),
			writeComfyInput: (name, bytes) => writeComfyBytes(name, bytes),
			freeComfy: releaseComfy,
			reportProgress: (snap) => {
				job.summary = snap?.message || job.summary;
				const value = Number(snap?.progress);
				if (Number.isFinite(value)) {
					job.progress = { phase: snap?.phase || "Interview", value, max: 100 };
					void touchInterviewFleet(job, job.summary, value, 100, false);
				}
				saveJobs();
			},
			uploadPart: async (part, bytes, _type, ext) => localFileUrl(keep(part, bytes, ext)),
			// Stills drawn before for the same words and size come back from disk (args.stillCache false skips it).
			stillCache: localStillCache,
		},
	);
	if (!result?.bytes?.byteLength) throw new Error("The interview finished without a video.");
	for (const still of Array.isArray(result.stills) ? result.stills : []) {
		const leaf = INTERVIEW_STILL_FILES[still.part];
		if (leaf && still.bytes?.byteLength) writeFileSync(join(work, leaf), Buffer.from(still.bytes));
	}
	const final = join(work, "interview.mp4");
	writeFileSync(final, Buffer.from(result.bytes));
	if (typeof result.captions === "string" && result.captions.trim()) {
		const srt = join(work, "interview.srt");
		writeFileSync(srt, result.captions, "utf8");
		job.captionsName = publishJobFile(job, srt, "-captions");
	}
	// Each line's clips as files here: a redo passes them back, an account job uploads them.
	const asPath = (url) => localFilePath(url) || url;
	job.lineClips = (Array.isArray(result.lines) ? result.lines : []).map((row) => ({
		index: row.index,
		clips: (row.clips || []).map(({ url, ...rest }) => {
			const path = asPath(url);
			return path && path.startsWith("/") ? { ...rest, path } : { ...rest, ...(url ? { url } : {}) };
		}),
	}));
	job.openingPath = result.openingUrl ? asPath(result.openingUrl) : "";
	job.cuts = Array.isArray(result.cuts) ? result.cuts : null;
	job.redoneLines = Array.isArray(result.redoneLines) ? result.redoneLines : null;
	job.fps = result.fps;
	job.durationSec = result.durationSec;
	job.width = result.width;
	job.height = result.height;
	job.outputName = publishJobFile(job, final);
	job.progress = null;
	const lines = args.beats.length;
	job.summary = `Street Interview · ${lines} line${lines === 1 ? "" : "s"} · ${result.width}×${result.height}`;
}

/**
 * One line of a finished Street Interview again, from this machine's own
 * files: the plate, the opening clip and the drawn stills are kept, and
 * every other line's clips come back from the earlier job (the same
 * priorLines the MCP tool sends, with local paths for urls).
 */
function redoInterviewLine(id, lineNo) {
	const fail = (message, status = 400) => Object.assign(new Error(message), { status });
	const prior = jobs.find((row) => row.id === id);
	if (!prior || prior.kind !== "interview") throw fail("That is not a Street Interview.", 404);
	if (prior.status !== "done") throw fail("The interview has not finished yet.", 409);
	const beats = Array.isArray(prior.inputs?.beats) ? prior.inputs.beats : [];
	const n = Math.floor(Number(lineNo));
	if (!(n >= 1 && n <= beats.length)) throw fail(`Line ${lineNo} is not in this interview.`);
	const rows = Array.isArray(prior.lineClips) ? prior.lineClips : [];
	if (!rows.length) throw fail("That interview was made before lines could be kept; render it again in full.");
	const work = join(DATA, "jobs", prior.id);
	const inputs = {
		...prior.inputs,
		lines: [n],
		priorLines: rows.map((row) => ({
			index: row.index,
			clips: (row.clips || []).map((clip) => ({ ...clip, url: clip.url || clip.path })),
		})),
		summary: `Street Interview · line ${n} again`,
	};
	const plate = join(work, "plate-0.png");
	if (existsSync(plate)) inputs.plateUrl = plate;
	if (prior.openingPath && existsSync(prior.openingPath)) inputs.openingUrl = prior.openingPath;
	for (const [key, leaf] of [["left", "left.png"], ["right", "right.png"]]) {
		const still = join(work, leaf);
		if (existsSync(still) && inputs[key] && !inputs[key].imagePath) inputs[key] = { ...inputs[key], imagePath: still };
	}
	const background = join(work, "background.png");
	if (existsSync(background) && inputs.background && !inputs.background.imagePath) {
		inputs.background = { ...inputs.background, imagePath: background };
	}
	return enqueue("interview", inputs);
}

function enqueue(kind, inputs) {
	if (!JOBS[kind]) throw new Error(`unknown job kind ${kind}`);
	const job = {
		id: token(8),
		kind,
		status: "queued",
		createdAt: new Date().toISOString(),
		inputs,
		summary: String(inputs.summary || inputs.prompt || inputs.text || inputs.motionPrompt || JOBS[kind].label).slice(0, 120),
	};
	jobs.unshift(job);
	if (jobs.length > 200) jobs.length = 200;
	saveJobs();
	setTimeout(pump, 20);
	return job;
}

const HIDDEN_WORKFLOWS = new Set(["trellis_product"]);

function workflowFiles() {
	const names = new Set(Object.keys(WORKFLOW_INPUTS));
	if (existsSync(WORKFLOW_DIR)) {
		for (const name of readdirSync(WORKFLOW_DIR)) {
			if (name.endsWith(".json")) names.add(name.replace(/\.json$/, ""));
		}
	}
	for (const name of HIDDEN_WORKFLOWS) names.delete(name);
	return [...names].sort().map((name) => {
		const path = join(WORKFLOW_DIR, `${name}.json`);
		return {
			name: `${name}.json`,
			present: existsSync(path),
			updatedAt: existsSync(path) ? statSync(path).mtime.toISOString() : null,
		};
	});
}

const WORKFLOW_REPO = "https://github.com/contentrewardsai/extensiblecontent.git";
const WORKFLOW_SPARSE = [
	"workers/ai-image-video/comfy/workflows",
	"workers/ai-image-video/src",
	"workers/ai-image-video/scripts",
	"workers/ai-image-video/comfy/custom_nodes/openreel_locked",
];

async function updateWorkflows() {
	const repo = process.env.EC_WORKFLOW_REPO || WORKFLOW_REPO;
	const branch = process.env.EC_WORKFLOW_REF || "main";
	const dest = join(DATA, "workflow-src");
	if (!existsSync(join(dest, ".git"))) {
		rmSync(dest, { recursive: true, force: true });
		await runCmd("git", ["clone", "--depth", "1", "--filter=blob:none", "--sparse", "--branch", branch, repo, dest]);
		await runCmd("git", ["-C", dest, "sparse-checkout", "set", ...WORKFLOW_SPARSE]);
	} else {
		await runCmd("git", ["-C", dest, "fetch", "--depth", "1", "origin", branch]);
		await runCmd("git", ["-C", dest, "checkout", "-f", "FETCH_HEAD"]);
	}
	const srcRoot = join(dest, "workers", "ai-image-video");
	const wfSrc = join(srcRoot, "comfy", "workflows");
	if (!existsSync(wfSrc)) throw new Error("clone has no workers/ai-image-video/comfy/workflows");
	mkdirSync(WORKFLOW_DIR, { recursive: true });
	let workflows = 0;
	for (const name of readdirSync(wfSrc)) {
		if (!name.endsWith(".json")) continue;
		writeFileSync(join(WORKFLOW_DIR, name), readFileSync(join(wfSrc, name)));
		workflows++;
	}
	const workerDest = join(HERE, "..", "ai-image-video");
	let programs = 0;
	for (const folder of ["src", "scripts"]) {
		const from = join(srcRoot, folder);
		if (!existsSync(from)) continue;
		const to = join(workerDest, folder);
		mkdirSync(to, { recursive: true });
		for (const name of readdirSync(from)) {
			const file = join(from, name);
			if (!statSync(file).isFile()) continue;
			if (folder === "src" && !name.endsWith(".mjs")) continue;
			if (folder === "scripts" && !name.endsWith(".py")) continue;
			writeFileSync(join(to, name), readFileSync(file));
			programs++;
		}
	}
	const nodeFrom = join(srcRoot, "comfy", "custom_nodes", "openreel_locked");
	const nodeTo = join(COMFY_DIR, "custom_nodes", "openreel_locked");
	let nodes = 0;
	if (existsSync(nodeFrom) && existsSync(dirname(nodeTo))) {
		mkdirSync(nodeTo, { recursive: true });
		for (const name of readdirSync(nodeFrom)) {
			if (!name.endsWith(".py")) continue;
			writeFileSync(join(nodeTo, name), readFileSync(join(nodeFrom, name)));
			nodes++;
		}
	}
	return {
		ok: true,
		pulled: true,
		message: `Updated ${workflows} workflows from GitHub and ${programs} shared program files.${nodes ? ` Copied ${nodes} Comfy nodes.` : ""} The next job uses the new workflows. Restart the panel when it is idle so the shared program reloads.`,
		files: workflowFiles(),
	};
}

function scrubEnv(extra) {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE/i.test(key)) continue;
		env[key] = value;
	}
	return { ...env, ...extra };
}

function runCmd(cmd, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args);
		let text = "";
		child.stdout?.on("data", (d) => {
			text += String(d);
		});
		child.stderr?.on("data", (d) => {
			text += String(d);
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(text);
			else reject(new Error((text || `${cmd} exited ${code}`).trim().slice(-800)));
		});
	});
}

async function privileged(cmd, args) {
	if (process.getuid?.() === 0) return runCmd(cmd, args);
	try {
		return await runCmd("sudo", ["-n", cmd, ...args]);
	} catch (err) {
		try {
			return await runCmd(cmd, args);
		} catch {
			throw err;
		}
	}
}

function runBlenderCode() {
	return Promise.reject(new Error("Blender runs on a Clore GPU."));
}

async function resetBlender() {
	throw new Error("Blender runs on a Clore GPU.");
}

function startBlenderReset() {
	if (blenderResetState.status === "running") return blenderResetState;
	blenderResetState = { status: "running", error: null, finishedAt: null };
	resetBlender()
		.then((result) => {
			blenderResetState = {
				status: result.ok ? "ok" : "error",
				error: result.ok ? null : "Blender binary is missing after reset",
				finishedAt: new Date().toISOString(),
			};
		})
		.catch((err) => {
			blenderResetState = {
				status: "error",
				error: err?.message || String(err),
				finishedAt: new Date().toISOString(),
			};
		});
	return { status: "running" };
}

function mcpTools() {
	return Object.entries(JOBS).map(([name, spec]) => ({
		name,
		description: `${spec.blurb} Runs on this ${HOST.machine}. Poll job_status.`,
		inputSchema: mcpInputSchema(name),
	})).concat([
		{
			name: "translate",
			description: "Translate a script on this machine into a Kokoro voice's language. You can also translate it yourself and pass the words as translation on narrate, talk, scene, lip_sync, i2v, or interview. If you omit translation, those jobs translate here before the voice speaks. Spanish to Italian goes through English. No external API.",
			inputSchema: {
				type: "object",
				properties: {
					text: { type: "string", description: "Script to translate." },
					voice: { type: "string", description: "Kokoro voice id, such as if_sara. The voice's language is the target." },
					source: { type: "string", description: "Script language code, such as es. Omitted codes are guessed from the words." },
					target: { type: "string", description: "Voice language code, such as it. Omitted when voice is set." },
				},
				required: ["text"],
			},
		},
		{
			name: "job_status",
			description: "Status of a job started on this box.",
			inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] },
		},
		{
			name: "job_list",
			description: "Recent jobs on this box.",
			inputSchema: { type: "object", properties: {} },
		},
	]);
}

async function downloadInput(url, fallbackExt) {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`download ${res.status} ${url}`);
	const dest = join(DATA, "incoming", `${token(4)}${mediaExtension(url, res.headers.get("content-type"), fallbackExt)}`);
	writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
	return dest;
}

/** The app's in-browser translation (opus-mt / M2M100, workers/ai-image-video/src/translate-local.mjs), on this machine's CPU. */
async function translateLine(text, source, target) {
	const translated = String((await translateText({ text, source, target })) || "").trim();
	if (!translated) throw new Error("Could not translate.");
	return translated;
}

async function translateForMcp(args) {
	const original = String(args?.text || "").trim();
	if (!original) throw new Error("Write a script to translate.");
	const source = String(args?.source || "").trim() || detectScriptLang(original);
	const target = String(args?.target || "").trim() || voiceIdLang(args?.voice);
	if (!source || !target) throw new Error("Name the script language and the voice language.");
	if (source === target) return { text: original, source, target };
	return { text: await translateLine(original, source, target), source, target, original };
}

async function materializeInterview(inputs) {
	const take = async (url, ext) => (url ? downloadInput(url, ext) : "");
	inputs.left.imagePath = await take(inputs.left.imageUrl, ".png");
	inputs.left.refAudio = await take(inputs.left.refAudioUrl, ".wav");
	inputs.right.imagePath = await take(inputs.right.imageUrl, ".png");
	inputs.right.refAudio = await take(inputs.right.refAudioUrl, ".wav");
	inputs.background.imagePath = inputs.backgroundPath || (await take(inputs.background.imageUrl, ".png"));
	if (inputs.background.imagePath) inputs.backgroundPath = inputs.background.imagePath;
	for (const beat of inputs.beats) {
		if (beat.backgroundUrl) beat.backgroundPath = await downloadInput(beat.backgroundUrl, ".png");
	}
	inputs.beats = validateInterview({
		left: inputs.left,
		right: inputs.right,
		background: inputs.background,
		beats: inputs.beats,
	});
}

async function applyMcpTranslations(inputs, slots) {
	if (!slots.length) return;
	const notes = Array.isArray(inputs.translations) ? [...inputs.translations] : [];
	for (const slot of slots) {
		const translated = await translateLine(slot.text, slot.source, slot.target);
		if (slot.slot === "text") inputs.text = translated;
		else if (slot.slot === "segment" && inputs.segments?.[slot.index]) {
			inputs.segments[slot.index].text = translated;
			inputs.segments[slot.index].durationSec = segmentSeconds(translated, inputs.segments[slot.index].durationSec);
		} else if (slot.slot === "beat" && inputs.beats?.[slot.index]) inputs.beats[slot.index].text = translated;
		notes.push({
			slot: slot.slot,
			index: slot.index,
			source: slot.source,
			target: slot.target,
			original: slot.text,
			text: translated,
			provided: false,
		});
	}
	inputs.translations = notes;
}

async function mcpCall(name, args) {
	if (name === "job_list") return jobs.slice(0, 30).map(publicJob);
	if (name === "job_status") {
		const job = jobs.find((j) => j.id === args.jobId);
		if (!job) throw new Error("job not found");
		return publicJob(job);
	}
	if (name === "translate") return translateForMcp(args || {});
	if (!JOBS[name]) throw new Error("This studio does not run that job.");
	const input = args || {};
	const inputs = mcpScalarInputs(name, input);
	mkdirSync(join(DATA, "incoming"), { recursive: true });
	const imageUrls = [];
	if (input.imageUrl) imageUrls.push(String(input.imageUrl).trim());
	const extraUrls = Array.isArray(input.imageUrls) ? input.imageUrls : input.imageUrls ? [input.imageUrls] : [];
	for (const url of extraUrls) {
		const text = String(url || "").trim();
		if (text && !imageUrls.includes(text)) imageUrls.push(text);
	}
	if (imageUrls.length) {
		inputs.imagePaths = [];
		for (const url of imageUrls.slice(0, 4)) inputs.imagePaths.push(await downloadInput(url, ".png"));
		inputs.imagePath = inputs.imagePaths[0];
		inputs.image1Path = inputs.imagePath;
	}
	if (input.backgroundUrl) inputs.backgroundPath = await downloadInput(input.backgroundUrl, ".png");
	if (input.referenceUrl) inputs.referencePath = await downloadInput(String(input.referenceUrl), ".png");
	if (name === "scene") {
		if (input.endImageUrl) inputs.endImagePath = await downloadInput(String(input.endImageUrl), ".png");
		Object.assign(inputs, prepareSceneInputs(inputs, inputs.imagePaths));
	}
	if (name === "upscale") {
		const url = String(input.videoUrl || input.imageUrl || "").trim();
		if (!url) throw new Error("Send a videoUrl or an imageUrl.");
		inputs.sourcePath = await downloadInput(url, input.videoUrl ? ".mp4" : ".png");
		if (inputs.width) inputs.scale = undefined;
	}
	if (input.videoUrl) inputs.videoPath = await downloadInput(input.videoUrl, ".mp4");
	if (input.audioUrl) inputs.audioPath = await downloadInput(input.audioUrl, ".wav");
	if (input.refAudioUrl && wantsReferenceClip(name, inputs.source)) {
		inputs.refAudio = await downloadInput(input.refAudioUrl, ".wav");
	}
	if (name === "interview") await materializeInterview(inputs);
	if (Array.isArray(inputs.segments)) {
		for (let index = 0; index < inputs.segments.length; index++) {
			const segment = inputs.segments[index];
			if (!segment.imageUrl) continue;
			segment.imagePath = await downloadInput(segment.imageUrl, ".png");
			if (index > 0) segment.start = "image";
		}
	}
	await applyMcpTranslations(inputs, translationSlots(name, input));
	return publicJob(enqueue(name, inputs));
}

async function handleMcp(req, res) {
	const body = JSON.parse((await readBody(req, 2_000_000)).toString("utf8") || "{}");
	const id = body.id ?? null;
	const method = body.method;
	if (method === "notifications/initialized" || method === "initialized") {
		res.writeHead(202);
		res.end();
		return;
	}
	try {
		let result;
		if (method === "initialize") {
			result = {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {} },
				serverInfo: { name: HOST.mcpName, version: "1.0.0" },
			};
		} else if (method === "tools/list") {
			result = { tools: mcpTools() };
		} else if (method === "tools/call") {
			const data = await mcpCall(body.params?.name, body.params?.arguments || {});
			result = { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
		} else if (method === "ping") {
			result = {};
		} else {
			return send(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${method}` } });
		}
		send(res, 200, { jsonrpc: "2.0", id, result });
	} catch (err) {
		send(res, 200, { jsonrpc: "2.0", id, error: { code: -32000, message: err.message } });
	}
}

async function publicBase() {
	if (cachedPublicBase) return cachedPublicBase;
	if (HOST.id === "aws") {
		const ip = await ec2PublicIp();
		if (ip) cachedPublicBase = `https://${ip}${PORT === 443 ? "" : `:${PORT}`}`;
		return cachedPublicBase;
	}
	const host = process.env.LIGHTNING_CLOUDSPACE_HOST || "";
	if (host) {
		cachedPublicBase = `https://${PORT}-${host}`;
		return cachedPublicBase;
	}
	try {
		const res = await fetch(
			"http://169.254.169.254/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip",
			{ headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(1500) },
		);
		const ip = (await res.text()).trim();
		if (res.ok && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
			cachedPublicBase = `http://${ip}:${PORT}`;
			return cachedPublicBase;
		}
	} catch {
		// not a GCP instance
	}
	return "";
}

/**
 * The panel's TLS key and certificate (AWS). A self-signed pair is made on
 * first start; EC_TLS_KEY and EC_TLS_CERT point at the buyer's own instead.
 */
function panelTls() {
	const dir = join(DATA, "tls");
	const key = process.env.EC_TLS_KEY || join(dir, "key.pem");
	const cert = process.env.EC_TLS_CERT || join(dir, "cert.pem");
	if (!existsSync(key) || !existsSync(cert)) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const made = spawnSync(
			"openssl",
			["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=ec-gpu-panel", "-keyout", key, "-out", cert],
			{ stdio: "ignore" },
		);
		if (made.status !== 0) throw new Error("openssl could not make the panel's certificate");
		chmodSync(key, 0o600);
	}
	const trusted = trustedPair();
	if (trusted && certDaysLeft(trusted.cert) > 0) return trusted;
	return { key: readFileSync(key), cert: readFileSync(cert) };
}

// A trusted certificate for the public IP (Let's Encrypt, six days, renewed here). Only after
// the owner asks for it on the page; until then the self-signed pair above is used.
const TRUSTED_DIR = join(DATA, "tls", "trusted");
const trustedState = { busy: false, error: "", step: "" };

function trustedConfig() {
	return readJson(join("tls", "trusted.json"), { enabled: false });
}

function saveTrustedConfig(config) {
	mkdirSync(join(DATA, "tls"), { recursive: true, mode: 0o700 });
	writeJson(join("tls", "trusted.json"), config);
}

function trustedPair() {
	const key = join(TRUSTED_DIR, "key.pem");
	const cert = join(TRUSTED_DIR, "cert.pem");
	if (process.env.EC_TLS_KEY || !existsSync(key) || !existsSync(cert)) return null;
	if (!trustedConfig().enabled) return null;
	return { key: readFileSync(key), cert: readFileSync(cert) };
}

/** Answer only Let's Encrypt's port 80 check while a certificate is being issued. */
function serveAcmeChallenge(token, keyAuth) {
	const challenge = createServer((req, res) => {
		if (req.method === "GET" && req.url === `/.well-known/acme-challenge/${token}`) {
			res.writeHead(200, { "Content-Type": "text/plain" });
			return res.end(keyAuth);
		}
		res.writeHead(404);
		res.end();
	});
	challenge.on("error", (err) => { trustedState.error = `Port 80: ${err.message}`; });
	challenge.listen(80, "0.0.0.0");
	return () => challenge.close();
}

async function getTrustedCertificate({ staging = false } = {}) {
	if (trustedState.busy) throw new Error("A certificate is already being requested.");
	if (!HOST.tls || process.env.EC_TLS_KEY) throw new Error("This machine uses its own certificate.");
	trustedState.busy = true;
	trustedState.error = "";
	try {
		const ip = await ec2PublicIp();
		if (!ip) throw new Error("This instance has no public IPv4 address.");
		const config = trustedConfig();
		const directory = process.env.EC_ACME_DIRECTORY || (staging ? LETSENCRYPT_STAGING : LETSENCRYPT);
		mkdirSync(TRUSTED_DIR, { recursive: true, mode: 0o700 });
		const accountPath = join(TRUSTED_DIR, `account-${createHash("sha256").update(directory).digest("hex").slice(0, 8)}.pem`);
		if (!existsSync(accountPath)) writeFileSync(accountPath, newAccountKeyPem(), { mode: 0o600 });
		const kids = config.kids || {};
		const account = { keyPem: readFileSync(accountPath, "utf8"), kid: kids[directory] || "" };
		const issued = await issueIpCertificate({
			ip,
			account,
			directory,
			serveChallenge: serveAcmeChallenge,
			log: (step) => { trustedState.step = step; },
		});
		writeFileSync(join(TRUSTED_DIR, "key.pem"), issued.keyPem, { mode: 0o600 });
		writeFileSync(join(TRUSTED_DIR, "cert.pem"), issued.certPem);
		saveTrustedConfig({ enabled: true, ip, staging: directory !== LETSENCRYPT, issuedAt: new Date().toISOString(), kids: { ...kids, [directory]: issued.account.kid } });
		server.setSecureContext({ key: issued.keyPem, cert: issued.certPem });
		return trustedStatus();
	} catch (err) {
		trustedState.error = err.message;
		throw err;
	} finally {
		trustedState.busy = false;
		trustedState.step = "";
	}
}

function useSelfSigned() {
	saveTrustedConfig({ ...trustedConfig(), enabled: false });
	server.setSecureContext(panelTls());
	return trustedStatus();
}

function trustedStatus() {
	const config = trustedConfig();
	const certPath = join(TRUSTED_DIR, "cert.pem");
	const cert = config.enabled && existsSync(certPath) ? readFileSync(certPath, "utf8") : "";
	return {
		available: Boolean(HOST.tls && !process.env.EC_TLS_KEY),
		trusted: Boolean(cert) && certDaysLeft(cert) > 0,
		staging: Boolean(config.staging),
		ip: config.ip || "",
		daysLeft: cert ? Math.max(0, Math.round(certDaysLeft(cert) * 10) / 10) : 0,
		busy: trustedState.busy,
		step: trustedState.step,
		error: trustedState.error,
		terms: LETSENCRYPT_TERMS,
	};
}

/** Renew when under 3 days are left or the public IP changed. Every 6 hours, and soon after start. */
async function renewTrustedCertificate() {
	const config = trustedConfig();
	if (!config.enabled || trustedState.busy) return;
	const ip = await ec2PublicIp();
	const certPath = join(TRUSTED_DIR, "cert.pem");
	const cert = existsSync(certPath) ? readFileSync(certPath, "utf8") : "";
	if (!ip || !needsRenewal(cert, ip)) return;
	try {
		await getTrustedCertificate({ staging: Boolean(config.staging) });
		console.log(`trusted certificate renewed for ${ip}`);
	} catch (err) {
		console.error(`trusted certificate renewal failed: ${err.message}`);
	}
}

function page(req) {
	const scriptLang = readFileSync(join(HERE, "script-lang.mjs"), "utf8").replace(/^export /gm, "");
	const words = readFileSync(join(HERE, "page-text.json"), "utf8");
	const lang = pageLangFor(req?.headers?.["accept-language"], req?.headers?.cookie, JSON.parse(words).languages);
	return withPageText(pageAssets(pageForHost(readFileSync(join(HERE, "gpu-panel.html"), "utf8"), HOST), HOST), words, lang)
		.replaceAll("{{MACHINE}}", HOST.machine)
		.replaceAll("{{VOICES}}", JSON.stringify(VOICES))
		.replaceAll("{{JOBS}}", JSON.stringify(JOBS))
		.replaceAll("{{UPGRADE_URL}}", UPGRADE_URL)
		.replaceAll("{{SCRIPT_LANG}}", scriptLang);
}

const server = (HOST.tls ? (handler) => createTlsServer(panelTls(), handler) : createServer)(async (req, res) => {
	try {
		const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
		const path = url.pathname;
		// Direct connect: the Action Editor page in the owner's browser calls this machine with its key.
		const cors = editorCors(req.headers.origin, path);
		if (cors) for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
		if (req.method === "OPTIONS") {
			res.writeHead(cors ? 204 : 403);
			return res.end();
		}
		if (req.method === "GET" && (path === "/" || path === "/panel")) {
			return send(res, 200, page(req));
		}
		// The page's own copies of outside libraries (the 3D viewer on AWS). Public, like the page.
		if (req.method === "GET" && path.startsWith("/vendor/")) {
			const name = path.slice("/vendor/".length);
			const file = join(VENDOR_DIR, name);
			if (!Object.hasOwn(VENDOR_FILES, name) || !existsSync(file)) return send(res, 404, { error: "not found" });
			res.writeHead(200, { "Content-Type": VENDOR_FILES[name], "Cache-Control": "public, max-age=86400" });
			return createReadStream(file).pipe(res);
		}
		if (req.method === "POST" && path === "/control/compare") {
			if (!workerControlAuthed(req)) return send(res, 401, { error: "control token required" });
			const body = JSON.parse((await readBody(req, 200_000)).toString("utf8") || "{}");
			const images = Array.isArray(body.images)
				? body.images.filter((url) => typeof url === "string" && /^https?:\/\//i.test(url.trim()))
				: [];
			if (!images.length) return send(res, 400, { error: "images is required" });
			const job = {
				id: token(8),
				kind: "compare",
				status: "running",
				createdAt: new Date().toISOString(),
				inputs: {
					compareUrls: images,
					referenceUrl: typeof body.referenceImage === "string" ? body.referenceImage : "",
					minFace: body.minFaceSimilarity,
					minBody: body.minBodySimilarity,
					requireFace: body.requireFace,
				},
				summary: "Comparing faces",
			};
			jobs.unshift(job);
			saveJobs();
			try {
				await runCompare(job, job.inputs);
				job.status = "done";
				job.finishedAt = new Date().toISOString();
				saveJobs();
				return send(res, 200, { ok: true, kept: job.kept, discarded: job.discarded });
			} catch (err) {
				job.status = "error";
				job.error = formatJobError(err);
				job.finishedAt = new Date().toISOString();
				saveJobs();
				return send(res, 500, { error: job.error });
			}
		}
		if (req.method === "POST" && path === "/api/login") {
			const body = JSON.parse((await readBody(req, 20_000)).toString("utf8") || "{}");
			// Until the first password is replaced, this instance's ID signs in too (AWS only).
			const byInstanceId =
				HOST.id === "aws" && mustChangePassword() && instanceIdSignIn(body.password, await ec2InstanceId());
			if (!byInstanceId && !passwordMatches(body.password)) {
				return send(res, 401, { error: "wrong password" });
			}
			const sid = token(18);
			sessions.add(sid);
			saveSessions();
			return send(res, 200, { ok: true, mustChangePassword: mustChangePassword() }, {
				"Set-Cookie": `ec_panel=${encodeURIComponent(sid)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`,
			});
		}
		const mcpRoute = path === "/mcp" || /^\/mcp\/lg_[a-f0-9]+$/.test(path);
		if (mcpRoute && (req.method === "POST" || req.method === "GET")) {
			if (!mcpKey(req, url)) return send(res, 401, { error: "API key required" });
			if (mustChangePassword()) return send(res, 403, { error: "Set a new panel password first.", mustChangePassword: true });
			if (req.method === "GET") return send(res, 200, { ok: true, mcp: true });
			return handleMcp(req, res);
		}
		const openFile = req.method === "GET" && jobFilePath(path) && publicFilesEnabled();
		if (path.startsWith("/api/v1/") && !openFile && !mcpKey(req, url)) return send(res, 401, { error: "API key required" });
		if (path.startsWith("/api/") && path !== "/api/login" && !openFile && !authed(req)) {
			return send(res, 401, { error: "sign in" });
		}
		if (path.startsWith("/api/") && path !== "/api/login" && path !== "/api/password" && mustChangePassword()) {
			return send(res, 403, { error: "Set a new panel password first.", mustChangePassword: true });
		}
		if (req.method === "POST" && path === "/api/translate") {
			const body = JSON.parse((await readBody(req, 100_000)).toString("utf8") || "{}");
			try {
				const text = await translateLine(String(body.text || ""), String(body.source || ""), String(body.target || ""));
				return send(res, 200, { text });
			} catch (err) {
				return send(res, 400, { error: err instanceof Error ? err.message : "Could not translate." });
			}
		}
		if (req.method === "POST" && path === "/api/settings") {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			const body = JSON.parse((await readBody(req, 20_000)).toString("utf8") || "{}");
			if (typeof body.publicFiles !== "boolean") return send(res, 400, { error: "publicFiles must be true or false." });
			panelSettings = { ...panelSettings, publicFiles: body.publicFiles };
			savePanelSettings();
			return send(res, 200, { publicFiles: publicFilesEnabled() });
		}
		if (HOST.accountLink && req.method === "POST" && path === "/api/account-link") {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			const body = JSON.parse((await readBody(req, 8_000)).toString("utf8") || "{}");
			try {
				return send(res, 200, await linkContentRewardsAccount(body.apiKey));
			} catch (err) {
				return send(res, 400, { error: err instanceof Error ? err.message : "Could not connect this account." });
			}
		}
		if (req.method === "POST" && path === "/api/password") {
			const sid = sessionId(req);
			if (!sid) return send(res, 401, { error: "sign in" });
			const body = JSON.parse((await readBody(req, 20_000)).toString("utf8") || "{}");
			// The first change follows a sign-in with the first password moments ago; it asks only for the new password.
			if (!mustChangePassword() && !passwordMatches(body.current)) return send(res, 400, { error: "Current password is wrong." });
			const next = String(body.next || "");
			if (next.length < 8 || next.length > 200) return send(res, 400, { error: "Use 8 to 200 characters." });
			if (passwordMatches(next)) return send(res, 400, { error: "Choose a password different from the current one." });
			savePanelPassword(next);
			sessions = new Set([sid]);
			saveSessions();
			return send(res, 200, { ok: true });
		}
		if (req.method === "GET" && path === "/api/status") {
			return send(res, 200, {
				ready: readiness(),
				models: downloadStatus(MODELS_DIR),
				workflows: workflowFiles(),
				upgradeUrl: UPGRADE_URL,
				mcpPath: "/mcp",
				restPath: "/api/v1/jobs",
				publicBase: await publicBase(),
				publicFiles: publicFilesEnabled(),
				passwordFile: join(DATA, "panel-password.txt"),
				accountLinked: Boolean(readWorkerEnv()),
				tls: trustedStatus(),
				running,
				blenderReset: blenderResetState,
			});
		}
		if (req.method === "GET" && path === "/api/v1/info") {
			const ready = readiness();
			return send(res, 200, {
				machine: "action-editor-gpu",
				host: HOST.id,
				instanceId: HOST.id === "aws" ? await ec2InstanceId() : null,
				ready: { narration: Boolean(ready.narration), comfy: Boolean(ready.comfyInstalled) },
				running: Boolean(running),
				restPath: "/api/v1/jobs",
				...editorCatalog(JOBS, VOICES),
			});
		}
		const jobOne = path.match(/^\/api\/v1\/jobs\/([a-f0-9]+)$/);
		if (req.method === "GET" && jobOne) {
			const job = jobs.find((item) => item.id === jobOne[1]);
			if (!job) return send(res, 404, { error: "not found" });
			await rememberMediaSize(job);
			return send(res, 200, publicJob(job));
		}
		if (req.method === "GET" && (path === "/api/jobs" || path === "/api/v1/jobs")) {
			for (const job of jobs) await rememberMediaSize(job);
			return send(res, 200, { jobs: jobs.map(publicJob) });
		}
		if (path.startsWith("/api/connect")) {
			const origin = (await publicBase()) || `https://${req.headers.host}`;
			const back = (message) => send(res, 303, "", { Location: `/?connections=${encodeURIComponent(message)}` });
			try {
				if (req.method === "GET" && path === "/api/connect") {
					return send(res, 200, { connections: connections.summaries(), autoSave: connections.autoSave() });
				}
				if (req.method === "GET" && path === "/api/connect/actioneditor/callback") {
					await connections.actionEditorFinish(url.searchParams);
					return back("Signed in to your Action Editor account.");
				}
				if (req.method !== "POST") return send(res, 405, { error: "POST" });
				if (!sessionId(req)) return send(res, 401, { error: "sign in" });
				const body = JSON.parse((await readBody(req, 20_000)).toString("utf8") || "{}");
				if (path === "/api/connect/actioneditor") return send(res, 200, { url: await connections.actionEditorStart(`${origin}/api/connect/actioneditor/callback`) });
				if (path === "/api/connect/highlevel") {
					connections.setHighLevel(body);
					return send(res, 200, { ok: true, connections: connections.summaries() });
				}
				if (path === "/api/connect/s3") {
					connections.setS3(body);
					return send(res, 200, { ok: true, connections: connections.summaries() });
				}
				if (path === "/api/connect/disconnect") {
					connections.disconnect(String(body.provider || ""));
					if (connections.autoSave() === body.provider) connections.setAutoSave("");
					return send(res, 200, { ok: true, connections: connections.summaries(), autoSave: connections.autoSave() });
				}
				if (path === "/api/connect/autosave") {
					connections.setAutoSave(String(body.provider || ""));
					void autoSaveSweep();
					return send(res, 200, { ok: true, autoSave: connections.autoSave() });
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (req.method === "GET") return back(message);
				return send(res, 400, { error: message });
			}
			return send(res, 404, { error: "not found" });
		}
		const jobSave = path.match(/^\/api\/(?:v1\/)?jobs\/([a-f0-9]+)\/save$/);
		if (req.method === "POST" && jobSave) {
			const job = jobs.find((item) => item.id === jobSave[1]);
			if (!job || job.status !== "done") return send(res, 404, { error: "No finished job with that id." });
			const body = JSON.parse((await readBody(req, 10_000)).toString("utf8") || "{}");
			try {
				return send(res, 200, { ok: true, urls: await saveJobTo(job, String(body.provider || "")) });
			} catch (err) {
				return send(res, 502, { error: err instanceof Error ? err.message : String(err) });
			}
		}
		if (req.method === "GET" && path === "/api/tls") {
			return send(res, 200, trustedStatus());
		}
		if (req.method === "POST" && path === "/api/tls/trusted") {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			const body = JSON.parse((await readBody(req, 10_000)).toString("utf8") || "{}");
			if (body.acceptTerms !== true) return send(res, 400, { error: "Accept the Let's Encrypt Subscriber Agreement first." });
			try {
				return send(res, 200, await getTrustedCertificate({ staging: body.staging === true }));
			} catch (err) {
				return send(res, 502, { error: err.message, ...trustedStatus() });
			}
		}
		if (req.method === "POST" && path === "/api/tls/self-signed") {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			return send(res, 200, useSelfSigned());
		}
		if (req.method === "POST" && path === "/api/private/reset") {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			try {
				const result = resetPrivateData();
				return send(res, 200, { ok: true, password: result.password }, {
					"Set-Cookie": sessionCookie(result.sid),
				});
			} catch (err) {
				return send(res, err.status || 500, { error: err.message });
			}
		}
		if (req.method === "POST" && path === "/api/jobs/history/clear") {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			const result = clearJobHistory();
			return send(res, 200, { ok: true, ...result, jobs: jobs.map(publicJob) });
		}
		const jobRedo = path.match(/^\/api\/jobs\/([a-f0-9]+)\/redo$/);
		if (req.method === "POST" && jobRedo) {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			try {
				let body = {};
				try {
					body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
				} catch {
					body = {};
				}
				const job = redoInterviewLine(jobRedo[1], body.line);
				return send(res, 200, { ok: true, job: publicJob(job), jobs: jobs.map(publicJob) });
			} catch (err) {
				return send(res, err.status || 500, { error: err.message });
			}
		}
		const jobDelete = path.match(/^\/api\/jobs\/([a-f0-9]+)$/);
		if (req.method === "DELETE" && jobDelete) {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			try {
				const result = deleteJob(jobDelete[1]);
				return send(res, 200, { ok: true, ...result, jobs: jobs.map(publicJob) });
			} catch (err) {
				return send(res, err.status || 500, { error: err.message });
			}
		}
		if (req.method === "POST" && path === "/api/jobs/order") {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			const body = JSON.parse((await readBody(req, 20_000)).toString("utf8") || "{}");
			try {
				reorderQueued(body.ids);
			} catch (err) {
				return send(res, err.status || 400, { error: err.message });
			}
			return send(res, 200, { jobs: jobs.map(publicJob) });
		}
		if (req.method === "GET" && path === "/api/workflows") {
			return send(res, 200, { files: workflowFiles() });
		}
		if (req.method === "POST" && path === "/api/workflows/update") {
			// On AWS the workflows are the ones the AMI was built with; a new version is a new AMI.
			if (!HOST.workflowUpdate) return send(res, 400, { error: "Workflows on this machine come with its image." });
			return send(res, 200, await updateWorkflows());
		}
		if (req.method === "GET" && path === "/api/keys") {
			return send(res, 200, {
				keys: keys.map((k) => ({ id: k.id, hint: k.hint, label: k.label, createdAt: k.createdAt })),
			});
		}
		if (req.method === "POST" && path === "/api/keys") {
			const body = JSON.parse((await readBody(req, 20_000)).toString("utf8") || "{}");
			const secret = `lg_${token(24)}`;
			const row = {
				id: token(6),
				hint: secret.slice(-4),
				hash: sha256(secret),
				label: String(body.label || "ChatGPT / Zapier").slice(0, 80),
				createdAt: new Date().toISOString(),
			};
			keys.unshift(row);
			saveKeys();
			return send(res, 200, { key: secret, id: row.id, hint: row.hint, label: row.label });
		}
		if (req.method === "POST" && (path === "/api/blender/reset" || path === "/api/blender/python")) {
			return send(res, 404, { error: "Blender runs on a Clore GPU." });
		}
		if (req.method === "DELETE" && path.startsWith("/api/keys/")) {
			if (!sessionId(req)) return send(res, 401, { error: "sign in" });
			const id = path.split("/")[3];
			const row = keys.find((k) => k.id === id);
			forgetPlaintextKey(row);
			keys = keys.filter((k) => k.id !== id);
			saveKeys();
			return send(res, 200, { ok: true });
		}
		const jobFile = path.match(/^\/api\/(?:v1\/)?jobs\/([a-f0-9]+)\/file$/);
		if (req.method === "GET" && jobFile) {
			const job = jobs.find((j) => j.id === jobFile[1]);
			const names = Array.isArray(job?.outputNames) && job.outputNames.length ? job.outputNames : job?.outputName ? [job.outputName] : [];
			const partRaw = url.searchParams.get("part");
			const part = Math.max(1, Math.round(Number(partRaw) || 1));
			const outputName = partRaw === "captions" ? job?.captionsName || "" : names[part - 1] || "";
			if (!outputName) return send(res, 404, { error: "no file" });
			const file = join(DATA, "outputs", outputName);
			if (!existsSync(file)) return send(res, 404, { error: "missing file" });
			const type = outputType(file);
			const info = statSync(file);
			const attachment = url.searchParams.get("download") === "1";
			const disposition = `${attachment ? "attachment" : "inline"}; filename="${basename(file).replace(/"/g, "")}"`;
			const range = String(req.headers.range || "");
			const match = /^bytes=(\d+)-(\d*)$/.exec(range);
			if (match) {
				const start = Number(match[1]);
				const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
				if (start <= end && start < info.size) {
					res.writeHead(206, {
						"Content-Type": type,
						"Content-Disposition": disposition,
						"Content-Range": `bytes ${start}-${end}/${info.size}`,
						"Accept-Ranges": "bytes",
						"Content-Length": end - start + 1,
						"Cache-Control": "no-store",
					});
					createReadStream(file, { start, end }).pipe(res);
					return;
				}
			}
			res.writeHead(200, {
				"Content-Type": type,
				"Content-Disposition": disposition,
				"Content-Length": info.size,
				"Accept-Ranges": "bytes",
				"Cache-Control": "no-store",
			});
			createReadStream(file).pipe(res);
			return;
		}
		const jobSource = path.match(/^\/api\/(?:v1\/)?jobs\/([a-f0-9]+)\/source\/([a-z0-9-]+)$/);
		if (req.method === "GET" && jobSource) {
			const job = jobs.find((row) => row.id === jobSource[1]);
			const found = job ? sourceFile(job, jobSource[2]) : null;
			if (!found) return send(res, 404, { error: "no file" });
			const type = outputType(found.file);
			const info = statSync(found.file);
			res.writeHead(200, {
				"Content-Type": type,
				"Content-Length": info.size,
				"Cache-Control": "no-store",
			});
			createReadStream(found.file).pipe(res);
			return;
		}
		if (req.method === "POST" && (path === "/api/jobs" || path === "/api/v1/jobs")) {
			const type = req.headers["content-type"] || "";
			const raw = await readBody(req);
			let fields = {};
			let files = {};
			if (type.includes("multipart/form-data")) {
				const parsed = parseMultipart(raw, type);
				fields = parsed.fields;
				files = parsed.files;
			} else {
				fields = JSON.parse(raw.toString("utf8") || "{}");
			}
			const kind = String(fields.kind || "");
			if (kind === "upscale") {
				try {
					const source = jobs.find((job) => job.id === String(fields.sourceJobId || ""));
					if (!source?.outputName || source.status !== "done") {
						return send(res, 400, { error: "That job has no file to upscale." });
					}
					if (!rasterKind(source.outputName)) {
						return send(res, 400, { error: "Upscale works on a photo or a video." });
					}
					const sourcePath = join(DATA, "outputs", source.outputName);
					if (!existsSync(sourcePath)) {
						return send(res, 400, { error: "That file is no longer on this machine." });
					}
					const size = source.width && source.height
						? { width: source.width, height: source.height }
						: await probeImageSize(sourcePath);
					const video = rasterKind(source.outputName) === "video";
					const byWidth = String(fields.width || "").trim() !== "";
					const plan = upscalePlan({
						sourceWidth: size.width,
						sourceHeight: size.height,
						width: byWidth ? fields.width : undefined,
						scale: byWidth ? undefined : fields.scale,
						video,
					});
					const job = enqueue("upscale", {
						sourcePath,
						sourceJobId: source.id,
						scale: byWidth ? undefined : plan.scale,
						width: byWidth ? plan.width : undefined,
						summary: upscaleSummary(plan, { byWidth }),
					});
					return send(res, 200, publicJob(job));
				} catch (err) {
					return send(res, 400, { error: err.message || "Upscale failed." });
				}
			}
			const filled = (value) => {
				const text = String(value || "").trim();
				return text || undefined;
			};
			// Empty strings must stay unset. The shared input map writes every
			// present key, and a blank `text` would erase the real prompt.
			const inputs = {
				prompt: filled(fields.prompt),
				text: filled(fields.text),
				voice: String(fields.voice || "").trim() || (files.refAudio ? "" : "af_heart"),
				motionPrompt: filled(fields.motionPrompt),
				source: fields.source || "",
				width: fields.width ? Number(fields.width) : undefined,
				height: fields.height ? Number(fields.height) : undefined,
				aspectRatio: String(fields.aspectRatio || "").trim(),
				backgroundMode: String(fields.backgroundMode || "").trim(),
				durationSec: fields.durationSec ? Number(fields.durationSec) : undefined,
				negative: filled(fields.negative),
				...(String(fields.backend || "").trim() ? { backend: String(fields.backend).trim() } : {}),
				...(String(fields.quality || "").trim() ? { quality: String(fields.quality).trim() } : {}),
				// "qwen-edit-2511" on an image edit, "wan-5b" on a video (2026-12-07); unset is klein / the 14B.
				...(String(fields.model || "").trim() ? { model: String(fields.model).trim() } : {}),
			};
			const seed = Number(fields.seed);
			if (Number.isFinite(seed) && seed > 0) inputs.seed = Math.floor(seed);
			const job = {
				id: token(8),
				kind,
				status: "queued",
				createdAt: new Date().toISOString(),
				inputs,
				summary: "",
			};
			const imageUrl = String(fields.imageUrl || "");
			if (/^https:\/\//i.test(imageUrl)) {
				const downloaded = await fetch(imageUrl);
				if (!downloaded.ok) return send(res, 400, { error: "Could not download the image." });
				const dir = join(DATA, "jobs", job.id);
				mkdirSync(dir, { recursive: true });
				const dest = join(dir, "image.png");
				writeFileSync(dest, Buffer.from(await downloaded.arrayBuffer()));
				job.inputs.imagePath = dest;
				job.inputs.image1Path = dest;
			}
			const backgroundUrl = String(fields.backgroundUrl || "");
			if (/^https:\/\//i.test(backgroundUrl)) {
				const downloaded = await fetch(backgroundUrl);
				if (!downloaded.ok) return send(res, 400, { error: "Could not download the background." });
				const dir = join(DATA, "jobs", job.id);
				mkdirSync(dir, { recursive: true });
				const dest = join(dir, "background.png");
				writeFileSync(dest, Buffer.from(await downloaded.arrayBuffer()));
				job.inputs.backgroundPath = dest;
			}
			const endImageUrl = String(fields.endImageUrl || "");
			if (/^https:\/\//i.test(endImageUrl)) {
				const downloaded = await fetch(endImageUrl);
				if (!downloaded.ok) return send(res, 400, { error: "Could not download the end still." });
				const dir = join(DATA, "jobs", job.id);
				mkdirSync(dir, { recursive: true });
				const dest = join(dir, "end.png");
				writeFileSync(dest, Buffer.from(await downloaded.arrayBuffer()));
				job.inputs.endImagePath = dest;
			}
			if (files.endImage) job.inputs.endImagePath = saveUpload(job, "end", files.endImage);
			if (files.image) {
				job.inputs.imagePath = saveUpload(job, "image", files.image);
				job.inputs.image1Path = job.inputs.imagePath;
			}
			const moreImages = [files.image2, files.image3].filter(Boolean);
			if (job.inputs.imagePath || moreImages.length) {
				job.inputs.imagePaths = [job.inputs.imagePath, ...moreImages.map((file, index) => saveUpload(job, `image${index + 2}`, file))].filter(Boolean);
			}
			if (kind === "scene") {
				job.inputs = prepareSceneInputs(job.inputs, job.inputs.imagePaths);
			}
			if (kind === "room") {
				const paths = (job.inputs.imagePaths || [job.inputs.imagePath]).filter(Boolean);
				job.inputs.photos = roomPhotosFromList(paths.map((url) => ({ url })));
			}
			if (files.background) job.inputs.backgroundPath = saveUpload(job, "background", files.background);
			if (files.video) job.inputs.videoPath = saveUpload(job, "video", files.video);
			if (files.audio) job.inputs.audioPath = saveUpload(job, "audio", files.audio);
			if (files.refAudio) job.inputs.refAudio = saveUpload(job, "ref", files.refAudio);
			if (files.reference) job.inputs.referencePath = saveUpload(job, "reference", files.reference);
			job.inputs.removeBackground = flagOn(fields.removeBackground);
			job.inputs.clearGlass = flagOn(fields.clearGlass);
			const count = Math.round(Number(fields.count));
			if (Number.isFinite(count) && count > 0) job.inputs.count = Math.min(16, count);
			if (kind === "interview") {
				try {
					const beats = typeof fields.beats === "string" ? JSON.parse(fields.beats || "[]") : fields.beats;
					if (Array.isArray(beats)) {
						for (let i = 0; i < beats.length; i++) {
							if (files[`beatBg${i}`]) beats[i].backgroundPath = saveUpload(job, `beat-bg-${i}`, files[`beatBg${i}`]);
						}
					}
					const side = (prefix) => ({
						prompt: String(fields[`${prefix}Prompt`] || "").trim(),
						engine: fields[`${prefix}Engine`] === "chatterbox" ? "chatterbox" : "kokoro",
						voice: fields[`${prefix}Voice`] || "af_heart",
						imagePath: files[`${prefix}Image`] ? saveUpload(job, prefix, files[`${prefix}Image`]) : "",
						refAudio: files[`${prefix}Ref`] ? saveUpload(job, `${prefix}-ref`, files[`${prefix}Ref`]) : "",
					});
					const left = side("left");
					const right = side("right");
					const background = {
						prompt: String(fields.backgroundPrompt || "").trim(),
						imagePath: job.inputs.backgroundPath || "",
					};
					job.inputs.left = left;
					job.inputs.right = right;
					job.inputs.background = background;
					job.inputs.beats = validateInterview({ left, right, background, beats });
					Object.assign(job.inputs, interviewOptions(fields));
					job.summary = `Street Interview · ${job.inputs.beats.length} lines`;
				} catch (err) {
					return send(res, 400, { error: err.message || "Check the interview." });
				}
			}
			if (["i2v", "talk", "lip_sync", "scene"].includes(kind) && (job.inputs.text || fields.segments) && !String(job.inputs.source || "").startsWith("video")) {
				try {
					const segments = parseScriptSegments(fields.segments, job.inputs.text);
					for (let i = 1; i < segments.length; i++) {
						const file = files[`segmentImage${i}`];
						if (file) {
							segments[i].start = "image";
							segments[i].imagePath = saveUpload(job, `seg-${i}`, file);
						}
					}
					if (segments.length > 1) job.inputs.segments = segments;
				} catch (err) {
					return send(res, 400, { error: err instanceof Error ? err.message : "Check the segments." });
				}
			}
			applyReuse(job, fields);
			if (["i2v", "talk", "lip_sync", "scene"].includes(kind) && !String(job.inputs.source || "").startsWith("video")) {
				if (Array.isArray(job.inputs.segments) && job.inputs.segments.length > 1) {
					job.inputs.segments = job.inputs.segments.map((segment) => ({
						...segment,
						durationSec: segmentSeconds(segment.text, segment.durationSec),
					}));
					job.inputs.durationSec = job.inputs.segments[0].durationSec;
				} else {
					job.inputs.durationSec = segmentSeconds(job.inputs.text, job.inputs.durationSec);
				}
			}
			for (const [index, segment] of (job.inputs.segments || []).entries()) {
				if (segment.start === "image" && !segment.imagePath) {
					return send(res, 400, { error: `Upload a starting image for segment ${index + 1}.` });
				}
			}
			if (job.inputs.refAudio && !String(fields.voice || "").trim()) job.inputs.voice = "";
			if (kind === "lip_sync") {
				const source = String(fields.source || "image_voice");
				job.inputs.source = source;
				if (source !== "image_voice" && source !== "image_audio") return send(res, 400, { error: "Putting a voice on an existing video is no longer offered. Start from an image." });
				if (!files.image && !job.inputs.imagePath) return send(res, 400, { error: "Upload an image." });
				if (source === "image_audio" && !files.audio && !job.inputs.audioPath) return send(res, 400, { error: "Upload the audio." });
				if (source === "image_voice" && !String(fields.text || "").trim()) return send(res, 400, { error: "Write the script." });
				if (!String(fields.motionPrompt || fields.prompt || "").trim()) return send(res, 400, { error: "Write a prompt for the video." });
				job.summary = {
					image_voice: "Image, prompt, and narration",
					image_audio: "Image, prompt, and audio",
				}[source] || "Lip sync";
			}
			job.summary = job.summary || String(inputs.prompt || inputs.text || inputs.motionPrompt || JOBS[kind]?.label || kind).slice(0, 120);
			if (!JOBS[kind]) return send(res, 400, { error: "unknown job" });
			jobs.unshift(job);
			saveJobs();
			setTimeout(pump, 20);
			return send(res, 200, publicJob(job));
		}
		send(res, 404, { error: "not found" });
	} catch (err) {
		send(res, 500, { error: err.message || "error" });
	}
});

/** Where the account link lives: the panel's data folder on AWS (kept across container restarts). */
function linkDir() {
	return HOST.id === "aws" ? join(DATA, "ec-link") : join(HOME, "ec-link");
}

function readWorkerEnv() {
	const path = join(linkDir(), "worker.env");
	if (!existsSync(path)) return null;
	const env = {};
	for (const line of readFileSync(path, "utf8").split("\n")) {
		const idx = line.indexOf("=");
		if (idx < 1) continue;
		env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
	}
	if (!env.WORKER_APP_BASE_URL || !env.SALAD_CONTROL_TOKEN || !env.WORKER_INSTANCE_ID) return null;
	return {
		app: env.WORKER_APP_BASE_URL.replace(/\/$/, ""),
		token: env.SALAD_CONTROL_TOKEN,
		instanceId: env.WORKER_INSTANCE_ID,
	};
}

/**
 * A write of an account job's row. The one that ends the job is sent again while the site does not answer,
 * and so is the one that starts it (`again`). `skipped`: the site left it out, the job is not this machine's.
 */
async function patchFleet(link, body, again = isLastWrite(body)) {
	const send = async () => {
		try {
			const res = await fetch(`${link.app}/api/worker/jobs?instanceId=${encodeURIComponent(link.instanceId)}`, {
				method: "PATCH",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${link.token}`,
				},
				body: JSON.stringify({ ...body, instance_id: link.instanceId, claimed_by: link.instanceId }),
				// Without a limit an answer that is lost holds this machine for five minutes.
				signal: AbortSignal.timeout(answerWithinMs(body)),
			});
			const answer = await res.json().catch(() => ({}));
			return { ok: res.ok, status: res.status, skipped: answer?.skipped === true };
		} catch (err) {
			return { ok: false, status: 0, error: err?.message ?? String(err) };
		}
	};
	const reply = again ? await patchUntilAnswered(send, body, { log: (line) => console.warn("[panel]", line) }) : await send();
	if (!reply.ok) throw new Error(`Account job update ${reply.error ?? reply.status}`);
	return reply;
}

async function reportFleetJob(job) {
	if (!job.fleet) return;
	const link = job.fleet;
	try {
		if (job.status === "error") {
			await patchFleet(link, { jobId: link.jobId, status: "error", error: job.error || "failed" });
			return;
		}
		if (job.kind === "fleet_still") {
			const rows = Array.isArray(job.stillParts) ? job.stillParts : [];
			job.kept = await uploadStillKeepers(
				{
					contentType: job.contentType,
					kept: rows.map((row) => ({
						bytes: row?.file && existsSync(row.file) ? readFileSync(row.file) : null,
						png: row?.png === true,
						nsfw: row?.nsfw,
						face: row?.face,
						body: row?.body,
					})),
				},
				link.uploadUrl,
				uploadJobArtifact,
			);
			await patchFleet(link, {
				jobId: link.jobId,
				status: "done",
				result: fleetJobResult(job, job.kept[0]?.url || null),
			});
			return;
		}
		const file = job.outputName ? join(DATA, "outputs", job.outputName) : "";
		const bytes = file && existsSync(file) ? readFileSync(file) : null;
		if (job.kind === "svg" && bytes && !job.svg) job.svg = bytes.toString("utf8");
		const type = file.endsWith(".mp4")
			? "video/mp4"
			: file.endsWith(".webm")
				? "video/webm"
				: file.endsWith(".glb")
					? "model/gltf-binary"
					: file.endsWith(".svg")
						? "image/svg+xml"
						: file.endsWith(".wav")
							? "audio/wav"
							: "image/png";
		const url = bytes && job.kind !== "compare" ? await uploadJobArtifact(link.uploadUrl, bytes, type) : null;
		// A Street Interview's SRT rides beside its video.
		let captionsUrl = null;
		if (job.captionsName && link.uploadUrl) {
			try {
				const srt = join(DATA, "outputs", job.captionsName);
				const u = new URL(link.uploadUrl);
				u.searchParams.set("part", "captions");
				u.searchParams.set("ext", "srt");
				if (existsSync(srt)) captionsUrl = await uploadJobArtifact(u.toString(), readFileSync(srt), "application/x-subrip");
			} catch (err) {
				console.warn("[panel] captions upload failed", err?.message ?? err);
			}
		}
		// A Street Interview's lines ride beside it too, each clip by url, so
		// one line can be rendered again with the rest kept; and the cuts.
		const interviewExtras = {};
		if (job.kind === "interview" && link.uploadUrl) {
			const part = async (name, path, type, ext) => {
				if (!path || !existsSync(path)) return null;
				const u = new URL(link.uploadUrl);
				u.searchParams.set("part", name);
				u.searchParams.set("ext", ext);
				return uploadJobArtifact(u.toString(), readFileSync(path), type);
			};
			try {
				const lines = [];
				for (const row of Array.isArray(job.lineClips) ? job.lineClips : []) {
					const clips = [];
					for (let k = 0; k < row.clips.length; k++) {
						const { path, ...rest } = row.clips[k];
						const clipUrl = rest.url || (await part(`line-${row.index}-${k}`, path, "video/mp4", "mp4"));
						clips.push({ ...rest, line: row.index, ...(clipUrl ? { url: clipUrl } : {}) });
					}
					lines.push({ index: row.index, clips });
				}
				if (lines.length) interviewExtras.lines = lines;
				if (Array.isArray(job.cuts)) interviewExtras.cuts = job.cuts;
				const openingUrl = job.openingPath ? await part("opening", job.openingPath, "video/mp4", "mp4") : null;
				if (openingUrl) interviewExtras.openingUrl = openingUrl;
				if (Array.isArray(job.redoneLines)) interviewExtras.redoneLines = job.redoneLines;
			} catch (err) {
				console.warn("[panel] interview lines upload failed", err?.message ?? err);
			}
		}
		await patchFleet(link, {
			jobId: link.jobId,
			status: "done",
			result: {
				...fleetJobResult(job, url),
				...(captionsUrl ? { captionsUrl } : {}),
				...(Number(job.durationSec) > 0 ? { durationSec: job.durationSec } : {}),
				...interviewExtras,
			},
		});
	} catch (err) {
		console.warn("[panel] account job report failed", err?.message ?? err);
	}
}

async function acceptAccountJob(link, payload) {
	const kind = fleetKindForAccountJob(payload.tool, payload.args || {});
	if (!kind) {
		await patchFleet(link, { jobId: payload.jobId, status: "error", error: "This studio does not run that job." });
		return;
	}
	if (jobs.some((job) => job.fleet?.jobId === payload.jobId)) return;
	const args = payload.args || {};
	const room = args.room && typeof args.room === "object" ? args.room : null;
	const stills = sceneStillUrls(args);
	const inputs = {
		prompt: String(args.scenePrompt || args.prompt || args.motionPrompt || ""),
		motionPrompt: String(args.motionPrompt || args.prompt || ""),
		seed: args.seed,
		width: args.width,
		height: args.height,
		aspectRatio: args.aspectRatio || args.ratio || args.shape || "",
		durationSec: args.durationSec,
		quality: args.quality,
		backend: args.backend,
		backgroundMode: args.backgroundMode || "auto",
		sourceUrl: typeof args.sourceUrl === "string" ? args.sourceUrl : "",
		ops: Array.isArray(args.ops) ? args.ops : undefined,
		name: room?.name || args.name,
		roomKind: room?.kind,
		storey: room?.storey,
		sizeMeters: room?.sizeMeters,
		photos: roomPhotosFromList(room?.photos || args.photos),
	};
	if (kind === "fleet_scene") {
		inputs.sceneArgs = args;
		inputs.summary = sceneAccountSummary(args);
	} else if (kind === "fleet_still") {
		inputs.stillArgs = args;
		// Read by groupsForJob too: a Fast Start download waits only for this tool's models.
		inputs.stillTool = payload.tool === "editor_compose_image" ? "editor_compose_image" : "editor_generate_image";
		inputs.summary = payload.tool === "editor_compose_image" ? "Composing the still" : "Drawing stills";
	} else if (kind === "fleet_product") {
		const image = [args.image, args.imageUrl, args.initImage].find(
			(url) => typeof url === "string" && /^https?:\/\//i.test(url.trim()),
		);
		if (!image) {
			await patchFleet(link, { jobId: payload.jobId, status: "error", error: "image is required" });
			return;
		}
		inputs.productArgs = args;
		inputs.summary = args.clearGlass === true ? "Product mesh · glass stand-in" : "Product mesh";
	} else if (kind === "compare") {
		const images = Array.isArray(args.images)
			? args.images.filter((url) => typeof url === "string" && /^https?:\/\//i.test(url.trim()))
			: [];
		if (!images.length) {
			await patchFleet(link, { jobId: payload.jobId, status: "error", error: "images is required" });
			return;
		}
		inputs.compareUrls = images;
		inputs.referenceUrl = typeof args.referenceImage === "string" ? args.referenceImage : "";
		inputs.minFace = args.minFaceSimilarity;
		inputs.minBody = args.minBodySimilarity;
		inputs.requireFace = args.requireFace;
	}
	if (kind === "interview") {
		try {
			Object.assign(inputs, mcpScalarInputs("interview", args));
			await materializeInterview(inputs);
		} catch (err) {
			await patchFleet(link, {
				jobId: payload.jobId,
				status: "error",
				error: err?.message || "Interview could not start.",
			});
			return;
		}
	}
	const urls = [];
	if (kind === "scene") {
		if (stills.start) urls.push(stills.start);
		if (stills.end) urls.push(stills.end);
	} else if (kind !== "room" && kind !== "blender_object" && kind !== "upscale" && kind !== "fleet_scene" && kind !== "fleet_still" && kind !== "fleet_product" && kind !== "compare" && kind !== "interview") {
		if (typeof args.image === "string") urls.push(args.image);
		if (Array.isArray(args.images)) {
			for (const url of args.images) if (typeof url === "string") urls.push(url);
		}
	}
	const scratch = join(DATA, "jobs", `in-${token(4)}`);
	mkdirSync(scratch, { recursive: true });
	const paths = [];
	for (let i = 0; i < urls.length; i++) {
		try {
			const bytes = await readPicture(urls[i]);
			const dest = join(scratch, `ref-${i}.png`);
			writeFileSync(dest, bytes);
			paths.push(dest);
		} catch (err) {
			console.warn("[panel] reference download skipped", err?.message ?? err);
		}
	}
	if (kind === "upscale") {
		const url = String(args.video || args.url || args.image || "").trim();
		if (!/^https?:\/\//i.test(url)) {
			await patchFleet(link, { jobId: payload.jobId, status: "error", error: "Upscale needs a video or image URL." });
			return;
		}
		try {
			const video = Boolean(args.video) || /\.(mp4|webm|mov)(\?|$)/i.test(url);
			const dest = join(scratch, video ? "source.mp4" : "source.png");
			writeFileSync(dest, await readPicture(url));
			inputs.sourcePath = dest;
			inputs.scale = args.scale;
			inputs.width = args.width;
		} catch (err) {
			await patchFleet(link, { jobId: payload.jobId, status: "error", error: err.message || "Could not download the file to upscale." });
			return;
		}
	} else if (kind === "scene") {
		Object.assign(inputs, prepareSceneInputs({ ...inputs, imagePath: paths[0], endImagePath: paths[1] }, paths));
	} else if (paths[0] && kind !== "interview") {
		inputs.imagePath = paths[0];
		inputs.image1Path = paths[0];
		inputs.imagePaths = paths;
	}
	if (typeof args.backgroundImage === "string") {
		try {
			const dest = join(scratch, "background.png");
			writeFileSync(dest, await readPicture(args.backgroundImage));
			inputs.backgroundPath = dest;
		} catch (err) {
			console.warn("[panel] background download skipped", err?.message ?? err);
		}
	}
	// Sent until it is answered: it may have landed without its answer, and the site gives a running job to nobody.
	const started = await patchFleet(link, { jobId: payload.jobId, status: "running", progress: 6, progressMessage: `Starting on your ${HOST.machine}` }, true);
	if (started.skipped) return;
	const job = enqueue(kind, inputs);
	job.fleet = {
		...link,
		jobId: payload.jobId,
		tool: payload.tool,
		uploadUrl: payload.uploadUrl || "",
		objectId: typeof args.objectId === "string" ? args.objectId : null,
	};
	saveJobs();
}

function accountQuery(link) {
	const q = new URLSearchParams({
		instanceId: link.instanceId,
		gpuMode: "comfy",
		maxContexts: "1",
		contexts: "0",
		// The app routes an AWS machine by its own-gpu tag (lib/fleet/own-gpu.ts).
		imageTag: HOST.id === "aws" ? "own-gpu" : "lightning-gpu",
	});
	const origin = studioPanelOrigin();
	if (origin) q.set("panelUrl", origin);
	return q;
}

/** What this machine is doing and would report: read here, nobody is asked. */
function lookAtPanel() {
	const link = readWorkerEnv();
	return { idle: !running, report: link ? String(accountQuery(link)) : "" };
}

async function pollAccountJobs() {
	// At work it asks for nothing, but for the ask that tells the site a quiet time is over.
	const busy = running;
	if (busy && !accountQuiet.silent) return;
	const link = readWorkerEnv();
	if (!link) return;
	const query = accountQuery(link);
	const wish = accountQuiet.ask({ idle: !busy, report: String(query) });
	for (const [key, value] of Object.entries(wish ?? {})) query.set(key, String(value));
	const res = await fetch(`${link.app}/api/worker/pending?${query}`, {
		headers: { Authorization: `Bearer ${link.token}` },
		signal: AbortSignal.timeout(30_000),
	});
	if (!res.ok) return;
	const body = await res.json();
	const next = busy ? null : (body.comfyJobs ?? []).find((job) => job?.jobId && fleetKindForAccountJob(job.tool, job.args));
	accountQuiet.answer(body, Boolean(next));
	if (!next) return;
	await acceptAccountJob(link, next);
}

/**
 * The account's jobs: while it runs none, the panel asks /api/worker/pending
 * every 15 s. The ask is also its report, so the machine looks online while it
 * is linked. With nothing to do the ask says so, and the site may leave the
 * panel alone for a time (../ai-image-video/src/wake-cadence.mjs createQuiet).
 * The site has no address to call this machine on, so it hears of a new job
 * on its next ask; linking an account and the end of a job ask at once.
 */
const ACCOUNT_POLL_MS = 15_000;
let accountLoop = null;

function wakeAccountJobs() {
	accountLoop?.wake();
}

let accountJobsStarted = false;

function writeWorkerLink(link) {
	const appBaseUrl = String(link.appBaseUrl || "").replace(/\/$/, "");
	const instanceId = String(link.instanceId || "");
	const controlToken = String(link.controlToken || "");
	if (!/^https:\/\/[a-z0-9.-]+$/i.test(appBaseUrl)) throw new Error("The account link did not include an app address.");
	if (!/^(?:lt|gpu-aws)-[a-z0-9_-]+$/i.test(instanceId)) throw new Error("The account link did not include a machine id.");
	if (!/^[A-Za-z0-9_-]{16,}$/.test(controlToken)) throw new Error("The account link did not include a worker token.");
	const dir = linkDir();
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "worker.env");
	writeFileSync(
		path,
		`WORKER_APP_BASE_URL=${appBaseUrl}\nWORKER_INSTANCE_ID=${instanceId}\nSALAD_CONTROL_TOKEN=${controlToken}\n`,
		{ mode: 0o600 },
	);
	chmodSync(path, 0o600);
}

async function linkContentRewardsAccount(apiKey) {
	const key = String(apiKey || "").trim();
	if (!/^ec_[a-f0-9]{64}$/.test(key)) {
		throw new Error("Paste an Action Editor API key. It starts with ec_.");
	}
	const name = HOST.id === "aws" ? (await ec2InstanceId()) || "aws-gpu" : process.env.LIGHTNING_CLOUDSPACE_HOST || "gpu";
	const studio = String(name)
		.split(".")[0]
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.slice(0, 40);
	const route = HOST.id === "aws" ? "aws-gpu-link" : "lightning-gpu-link";
	if (!/^(?:https:\/\/[a-z0-9.-]+|http:\/\/(?:localhost|127\.0\.0\.1))(?::\d+)?$/i.test(APP_ORIGIN)) {
		throw new Error("This machine has no Action Editor site set. Set EC_APP_ORIGIN to it (https://…) and restart the panel.");
	}
	const res = await fetch(`${APP_ORIGIN}/api/worker/${route}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${key}`,
		},
		body: JSON.stringify({ studio: studio || "gpu" }),
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error || "Action Editor did not accept that key.");
	writeWorkerLink(data);
	startAccountJobs();
	return { ok: true, instanceId: data.instanceId };
}

function startAccountJobs() {
	if (!HOST.accountLink || !readWorkerEnv()) return;
	if (!accountJobsStarted) {
		accountJobsStarted = true;
		accountLoop = createQuietLoop({
			quiet: accountQuiet,
			run: () => pollAccountJobs(),
			delay: () => ACCOUNT_POLL_MS,
			look: lookAtPanel,
			lookMs: ACCOUNT_POLL_MS,
			onError: (err) => console.warn("[panel] account jobs", err?.message ?? err),
		});
		accountLoop.start(0);
		return;
	}
	wakeAccountJobs();
}

function ensureStudioLlama() {
	const persist = join(HOME, "ec-gpu", "persist");
	const llamaSrc = join(persist, "llama");
	const llmSrc = join(persist, "llm");
	const icd = join(persist, "nvidia_icd.json");
	const glx = "/usr/lib/x86_64-linux-gnu/libGLX_nvidia.so.0";
	if (!existsSync(icd) && existsSync(glx)) {
		mkdirSync(persist, { recursive: true });
		writeFileSync(
			icd,
			`${JSON.stringify({
				file_format_version: "1.0.1",
				ICD: { library_path: glx, api_version: "1.3" },
			})}\n`,
		);
	}
	const steps = [];
	if (existsSync(join(llamaSrc, "llama-server")) && !existsSync("/opt/llama/llama-server")) {
		steps.push(`ln -sfn ${llamaSrc} /opt/llama`);
	}
	if (existsSync(llmSrc) && !existsSync("/opt/llm")) {
		steps.push(`ln -sfn ${llmSrc} /opt/llm`);
	}
	if (existsSync(icd) && !existsSync("/usr/share/vulkan/icd.d/nvidia_icd.json")) {
		steps.push(`mkdir -p /usr/share/vulkan/icd.d && cp ${icd} /usr/share/vulkan/icd.d/nvidia_icd.json`);
	}
	if (!steps.length) return;
	spawnSync("sudo", ["-n", "bash", "-c", steps.join(" && ")], { stdio: "ignore" });
}

/** OmniSVG is gone from the product (2026-11-20). A panel start stops a leftover server and drops an old studio copy. */
function freeOmnisvgDisk() {
	const persist = join(HOME, "ec-gpu", "persist");
	const targets = [
		join(persist, "omnisvg"),
		join(persist, "omnisvg-venv"),
		join(persist, "models", "OmniSVG1.1_4B"),
		join(persist, "models", "Qwen2.5-VL-3B-Instruct"),
	].filter((path) => existsSync(path));
	// A previous panel can leave the server running. It holds the GPU, and the next Comfy load then runs out of memory.
	spawnSync("pkill", ["-f", "omnisvg-serve.py"], { stdio: "ignore" });
	if (!targets.length) return;
	const quoted = targets.map((path) => `'${path.replace(/'/g, "")}'`).join(" ");
	spawnSync(
		"sudo",
		["-n", "bash", "-c", `umount /opt/omnisvg 2>/dev/null || true; umount /opt/omnisvg-venv 2>/dev/null || true; rm -rf ${quoted}`],
		{ stdio: "ignore" },
	);
	console.log("[gpu-panel] removed OmniSVG from this studio");
}

/** Trellis and Blender stay on Clore. Older persists may still hold MIA or Hunyuan3D. */
function freeCloreMeshDisk() {
	const persist = join(HOME, "ec-gpu", "persist");
	const models = join(COMFY_DIR, "models");
	const targets = [
		join(persist, "mia-venv"),
		join(persist, "make-it-animatable"),
		join(persist, "blender"),
		join(persist, "cache", BLENDER_TARBALL),
		join(models, "trellis"),
		// Pre-TRELLIS-v1 leftovers (TRELLIS.2, DINOv3 under a use-restricted licence).
		join(models, "trellis2"),
		join(models, "dinov3"),
		join(models, "BiRefNet"),
		join(models, "diffusion_models", "hunyuan3d-dit-v2-mini.safetensors"),
		join(models, "diffusion_models", "hunyuan3d-dit-v2-mini.config.yaml"),
		join(models, "diffusers", "hunyuan3d-paint-v2-0-turbo"),
	].filter((path) => existsSync(path));
	// A previous panel can leave the server running. It holds the GPU, and the next Comfy load then runs out of memory.
	spawnSync("pkill", ["-f", "omnisvg-serve.py"], { stdio: "ignore" });
	if (!targets.length) return;
	const quoted = targets.map((path) => `'${path.replace(/'/g, "")}'`).join(" ");
	spawnSync(
		"sudo",
		[
			"-n",
			"bash",
			"-c",
			`umount /opt/mia-venv /opt/make-it-animatable /opt/blender 2>/dev/null || true; rm -rf ${quoted}`,
		],
		{ stdio: "ignore" },
	);
	console.log("[gpu-panel] removed mesh and Blender weights from this studio");
}

recoverStuckJobs();
resumeRunningComfy();
server.listen(PORT, "0.0.0.0", async () => {
	if (HOST.id === "lightning") ensureStudioLlama();
	if (HOST.templateIgnore) ensureTemplateIgnore();
	console.log(`[gpu-panel] ${HOST.tls ? "https" : "http"}://0.0.0.0:${PORT} (${HOST.machine})`);
	console.log(`[gpu-panel] password file ${join(DATA, "panel-password.txt")}`);
	if (!running) {
		// Lightning studios only: AWS runs the TRELLIS packshot, so its weights stay.
		if (HOST.id === "lightning") {
			freeOmnisvgDisk();
			freeCloreMeshDisk();
		}
		await releaseComfy();
	}
	setTimeout(pump, 200);
	setInterval(followRunningProgress, 1000);
	startAccountJobs();
	setInterval(() => void autoSaveSweep(), 15_000);
	if (HOST.tls) {
		setTimeout(renewTrustedCertificate, 60_000);
		setInterval(renewTrustedCertificate, 6 * 3600_000);
	}
});
