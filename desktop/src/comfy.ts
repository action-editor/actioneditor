/**
 * Local AI: AI images on the person's own ComfyUI (the desktop ComfyUI plan,
 * stage 1). This file is the main process's half:
 *
 *  - finds a ComfyUI on this computer and remembers the one the person
 *    connects (`userData/local-ai.json`); it is never switched on by itself (D7),
 *  - asks it what it has and builds the checklist (lib/desktop/comfy/checklist.ts),
 *  - downloads missing model files into our own folder and links that folder
 *    into their ComfyUI through its extra model paths file (D8),
 *  - serves `/api/v1/info` + `/api/v1/jobs` on the asset server, so the
 *    editor's "My GPU" client runs jobs here (lib/desktop/comfy/job-api.ts).
 *
 * Only this process talks to ComfyUI: a page cannot (ComfyUI refuses another
 * site's Origin), and the window never learns its address.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, dialog, type IpcMainEvent, type IpcMainInvokeEvent, ipcMain } from "electron";
import { buildChecklist, type Checklist, type ComfyFacts, listensOnNetwork, probeComfy } from "../../lib/desktop/comfy/checklist";
import { featureById, type ModelFile, modelFoldersNeeded, VISION_MODEL_FILES } from "../../lib/desktop/comfy/features";
import { editKindFor, imageSize, KIND_WORKFLOW, type LocalJob, localInfo, publicLocalJob, wantsWan5bForm, workflowRuns } from "../../lib/desktop/comfy/job-api";
import {
	COMFY_CANDIDATE_ORIGINS,
	comfyDesktopBasePath,
	comfyDesktopConfigPath,
	modelPathsEntry,
	modelPathsFileFor,
	normalizeComfyOrigin,
	withModelPathsEntry,
} from "../../lib/desktop/comfy/model-paths";
import kleinWorkflow from "../../workers/ai-image-video/comfy/workflows/flux2_klein_edit.json";
import qwenEdit2511Workflow from "../../workers/ai-image-video/comfy/workflows/qwen_image_edit_2511.json";
import txt2imgWorkflow from "../../workers/ai-image-video/comfy/workflows/txt2img.json";
import { fetchComfyView, kleinSizeFor, runLockedWorkflow, setComfyOrigin, setPromptTransform } from "../../workers/ai-image-video/src/comfy-runtime.mjs";
import { speechToWav } from "./native/frames-video";
import { installNodePack, nodePackInstalled, nodePackState } from "./comfy-pack";
import { managedPaths } from "../../lib/desktop/comfy/managed-install";
import { type ObjectInfoNode, userdataUrl, workflowForComfy } from "../../lib/desktop/comfy/ui-workflow";
import { upscaleSourceKind } from "../../lib/desktop/comfy/upscale";
import { BLACK_BACKDROP_PROMPT, isPaleProduct, needsPlainBackdrop, PLAIN_BACKDROP_PROMPT, savedGlb, TRIPOSR_WORKFLOW, triposrProductGraph } from "../../lib/desktop/comfy/triposr";
import {
	planWanI2v,
	planWanT2v,
	WAN_BUILTIN_I2V_WORKFLOW,
	WAN_BUILTIN_T2V_WORKFLOW,
	WAN_DRAFT_KIND,
	type WanI2vPlan,
	wanBuiltinI2vGraph,
	wanBuiltinT2vGraph,
} from "../../lib/desktop/comfy/wan-builtin";
import { planWan5b, type SmallMacChoice, VIDEO_5B_KIND, WAN_5B_KIND, WAN_5B_WORKFLOW, type WanModel, wan5bGraph } from "../../lib/desktop/comfy/wan-5b";
import { type ModelVariant, variantGraph } from "../../lib/desktop/comfy/variants";
import { planWanS2v, WAN_S2V_WORKFLOW, wanS2vGraph, wavSeconds } from "../../lib/desktop/comfy/wan-s2v-builtin";
import { assetOrigin } from "./assets";
import { installRealEsrgan, realEsrganDownloadBytes, realEsrganInstalled, realEsrganPaths, upscaleOnThisComputer } from "./native/realesrgan";
import {
	defaultManagedFolder,
	type ManagedState,
	managedModelPathsFile,
	managedOrigin,
	managedState,
	removeManaged,
	setupManaged,
	startManaged,
	stopManaged,
} from "./comfy-managed";
import { log } from "./log";
import { uploadToComfy, wanGraphToMp4 } from "./comfy-wan-run";
import {
	hostReady as jobHostReady,
	hostRoot,
	installInterviewTools,
	interviewDownloadBytes,
	interviewToolsInstalled,
	runHostedInterview,
	setDraftLoraCheck,
	setWan5bCheck,
	visionDownloadBytes,
	visionInstalled,
} from "./comfy-jobs-host";
import { INTERVIEW_KIND, INTERVIEW_NEEDS_KINDS, INTERVIEW_ON_DESKTOP, tabRunsInterviewLocally } from "../../lib/desktop/comfy/fleet-job";

const GRAPHS: Record<string, unknown> = { txt2img: txt2imgWorkflow, flux2_klein_edit: kleinWorkflow, qwen_image_edit_2511: qwenEdit2511Workflow };

/** This launch's key for `/api/v1/*`, in the shape the editor's machine client takes. */
const localKey = `lg_${randomBytes(16).toString("hex")}`;

interface Settings {
	/** The ComfyUI connected, `http://127.0.0.1:8188`; null before Connect. */
	origin: string | null;
	/** Jobs go to it. Off keeps the connection for the checklist only. */
	on: boolean;
	/** A ComfyUI folder the person picked, for the extra model paths file when argv does not name it. */
	folder: string | null;
	/**
	 * The folder of a ComfyUI this app set up and runs (comfy-managed.ts);
	 * null for one the person connected. Its address changes every launch,
	 * so `origin` is never saved for it.
	 */
	managed: string | null;
	/** A Mac too small for the Wan 14B: Animate image and Text to video on the 5B, or elsewhere (D13). */
	smallMac: SmallMacChoice;
}

const settingsFile = () => path.join(app.getPath("userData"), "local-ai.json");
/** Our own model folder (D8), linked into their ComfyUI. */
export const comfyModelsDir = () => path.join(app.getPath("userData"), "comfy-models");

function readSettings(): Settings {
	try {
		const raw = JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as Partial<Settings>;
		const managed = typeof raw.managed === "string" && raw.managed ? raw.managed : null;
		const smallMac: SmallMacChoice = raw.smallMac === "cloud" ? "cloud" : "5b";
		if (managed) return { origin: managedOrigin(), on: Boolean(raw.on), folder: null, managed, smallMac };
		const origin = typeof raw.origin === "string" ? normalizeComfyOrigin(raw.origin) : null;
		return { origin, on: Boolean(origin && raw.on), folder: typeof raw.folder === "string" ? raw.folder : null, managed: null, smallMac };
	} catch {
		return { origin: null, on: false, folder: null, managed: null, smallMac: "5b" };
	}
}

function writeSettings(next: Settings): void {
	fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
	fs.writeFileSync(settingsFile(), JSON.stringify(next.managed ? { ...next, origin: null } : next, null, 2));
	cached = null;
}

/** `folder/name` for each model file already in our folder (complete: no `.part`). */
function ownFiles(): Set<string> {
	const out = new Set<string>();
	for (const folder of modelFoldersNeeded()) {
		try {
			for (const name of fs.readdirSync(path.join(comfyModelsDir(), folder))) {
				if (!name.endsWith(".part")) out.add(`${folder}/${name}`);
			}
		} catch {
			/* no folder yet */
		}
	}
	return out;
}

// ─── What the connected ComfyUI has ──────────────────────────────────────────

interface Status {
	origin: string | null;
	on: boolean;
	up: boolean;
	error: string | null;
	version: string | null;
	checklist: Checklist | null;
	/** It listens beyond this computer: anyone on the network can use it (it has no login). */
	onNetwork: boolean;
	/** The extra model paths file our folder is linked through, or null when we need their ComfyUI folder. */
	modelPathsFile: string | null;
	downloads: Record<string, DownloadState>;
	/** A ComfyUI this app set up: where, and how its install or start is going. */
	managed: ManagedState | null;
	/** Where "Set up ComfyUI for me" installs unless the person picks a folder (D6). */
	defaultFolder: string;
	/** The small-Mac choice (wan-5b.ts, D13). */
	smallMac: SmallMacChoice;
}

let cached: { at: number; status: Status; facts: ComfyFacts | null } | null = null;
const CACHE_MS = 30_000;

async function status(fresh = false): Promise<Status> {
	if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return { ...cached.status, downloads: downloadStates(), managed: managedState() };
	const settings = readSettings();
	const base: Status = {
		origin: settings.origin,
		on: settings.on,
		up: false,
		error: null,
		version: null,
		checklist: null,
		onNetwork: false,
		modelPathsFile: null,
		downloads: downloadStates(),
		managed: managedState(),
		defaultFolder: defaultManagedFolder(),
		smallMac: settings.smallMac,
	};
	if (settings.managed && !settings.origin) {
		// Ours and not running (a new launch, or it stopped): start it; the panel shows "Starting".
		const now = managedState();
		if (!now?.installing && !now?.starting) void ensureManagedRunning(settings.managed).catch(() => {});
		return { ...base, managed: managedState() ?? base.managed };
	}
	if (!settings.origin) return base;
	const probe = await probeComfy(settings.origin);
	if (!probe.up) {
		const down = { ...base, error: probe.error };
		cached = { at: Date.now(), status: down, facts: null };
		return down;
	}
	const facts = probe.facts;
	const sep = facts.os === "nt" ? "\\" : "/";
	const checklist = buildChecklist(facts, ownFiles(), helperFacts(), { smallMac: settings.smallMac });
	// Every graph from here on reads this computer's files (GGUF/bf16 on an Apple chip or AMD card).
	modelVariantNow = checklist.variant;
	wanModelNow = checklist.wanModel;
	const up: Status = {
		...base,
		up: true,
		version: facts.version,
		checklist,
		onNetwork: listensOnNetwork(facts.argv),
		// A folder the person picked wins; else the one ComfyUI reports.
		modelPathsFile: modelPathsFileFor(facts.argv, settings.folder ?? facts.folder ?? null, sep),
	};
	cached = { at: Date.now(), status: up, facts };
	return up;
}

/** ComfyUIs answering on this computer's usual ports, and ComfyUI Desktop's folder when it still exists. */
async function find(): Promise<{ found: { origin: string; version: string | null }[]; desktopFolder: string | null }> {
	const found: { origin: string; version: string | null }[] = [];
	await Promise.all(
		COMFY_CANDIDATE_ORIGINS.map(async (origin) => {
			const probe = await probeComfy(origin, fetch, 2000);
			if (probe.up) found.push({ origin, version: probe.facts.version });
		}),
	);
	let desktopFolder: string | null = null;
	try {
		const config = fs.readFileSync(comfyDesktopConfigPath(process.platform, os.homedir(), process.env), "utf8");
		const base = comfyDesktopBasePath(config);
		// A removed ComfyUI Desktop leaves its settings behind: the folder must be there too.
		if (base && fs.statSync(base).isDirectory()) desktopFolder = base;
	} catch {
		/* no ComfyUI Desktop */
	}
	found.sort((a, b) => COMFY_CANDIDATE_ORIGINS.indexOf(a.origin) - COMFY_CANDIDATE_ORIGINS.indexOf(b.origin));
	return { found, desktopFolder };
}

// ─── Model downloads (D8) ────────────────────────────────────────────────────

interface DownloadState {
	feature: string;
	file: string;
	done: number;
	total: number;
	error: string | null;
	finished: boolean;
}

const downloads = new Map<string, DownloadState>();

function downloadStates(): Record<string, DownloadState> {
	return Object.fromEntries([...downloads].map(([key, state]) => [key, { ...state }]));
}

/** One file into our folder: resumes a `.part`, checks the size and, when the table has it, the checksum. */
/** Into ComfyUI's model folder, or under `root` (the job host's files). */
async function downloadFile(file: ModelFile, state: DownloadState, root = comfyModelsDir()): Promise<void> {
	const dir = path.join(root, file.folder);
	fs.mkdirSync(dir, { recursive: true });
	const dest = path.join(dir, file.name);
	const part = `${dest}.part`;
	let have = 0;
	try {
		have = fs.statSync(part).size;
	} catch {
		have = 0;
	}
	const res = await fetch(file.url, { headers: have ? { Range: `bytes=${have}-` } : {}, redirect: "follow" });
	if (!res.ok || !res.body) throw new Error(`${file.name}: the download answered ${res.status}`);
	// A server that ignores the range sends the whole file again.
	if (have && res.status !== 206) have = 0;
	const total = have + Number(res.headers.get("content-length") || 0);
	state.total = total || file.minBytes;
	state.done = have;
	const out = fs.createWriteStream(part, { flags: have ? "a" : "w" });
	try {
		for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
			if (!out.write(chunk)) await new Promise<void>((resolve) => out.once("drain", () => resolve()));
			state.done += chunk.byteLength;
		}
	} finally {
		await new Promise<void>((resolve) => out.end(() => resolve()));
	}
	const size = fs.statSync(part).size;
	if (size < file.minBytes) throw new Error(`${file.name} is smaller than it should be (${size} bytes); try again`);
	if (file.sha256) {
		const hash = createHash("sha256");
		for await (const chunk of fs.createReadStream(part)) hash.update(chunk as Buffer);
		if (hash.digest("hex") !== file.sha256.toLowerCase()) {
			fs.rmSync(part, { force: true });
			throw new Error(`${file.name} did not match its checksum and was removed; try again`);
		}
	}
	fs.renameSync(part, dest);
}

/**
 * Link our folder into their ComfyUI (one entry in its extra model paths
 * file; the rest of the file is left as it was). False when we do not know
 * where the file is: the person picks their ComfyUI folder.
 */
function linkModelFolder(file: string | null): boolean {
	if (!file) return false;
	let existing: string | null = null;
	try {
		existing = fs.readFileSync(file, "utf8");
	} catch {
		existing = null;
	}
	const next = withModelPathsEntry(existing, modelPathsEntry(comfyModelsDir(), modelFoldersNeeded()));
	if (next === existing) return true;
	if (existing !== null) fs.copyFileSync(file, `${file}.before-action-editor`);
	fs.writeFileSync(file, next);
	log("local-ai", `linked ${comfyModelsDir()} in ${file}`);
	return true;
}

/**
 * Start the app's own ComfyUI with our model folder already in the paths
 * file it reads (managedModelPathsFile), so files we download are found
 * without editing anything of theirs.
 */
async function ensureManagedRunning(folder: string): Promise<string> {
	linkModelFolder(managedModelPathsFile());
	const origin = await startManaged(folder);
	cached = null;
	return origin;
}

/**
 * The ComfyUI folder (where main.py and custom_nodes are): the app's own, a
 * folder the person picked, the one ComfyUI reports, or main.py's from its
 * command line. Null when none of them says.
 */
async function comfyFolderNow(): Promise<string | null> {
	const settings = readSettings();
	if (settings.managed) return managedPaths(path.resolve(settings.managed), process.platform).comfy;
	if (settings.folder) return settings.folder;
	if (!cached?.facts) await status(true);
	const facts = cached?.facts;
	if (facts?.folder) return facts.folder;
	const main = facts?.argv[0] ?? "";
	return path.isAbsolute(main) && /[\\/]main\.py$/.test(main) ? path.dirname(main) : null;
}

/** The programs the app runs itself (Upscale), for the checklist. */
function helperFacts() {
	return {
		upscale: { installed: realEsrganInstalled(), downloadBytes: realEsrganDownloadBytes() },
		"picture-checks": { installed: visionInstalled(), downloadBytes: visionDownloadBytes() },
		interview: { installed: interviewToolsInstalled(), downloadBytes: interviewDownloadBytes() },
	};
}

/**
 * The kinds this computer runs now. Upscale needs no ComfyUI, only Local AI
 * on and its program downloaded, so it stays when ComfyUI is not answering.
 */
function readyKindsNow(current: Status, on: boolean): string[] {
	if (!on) return [];
	const kinds = current.up ? [...(current.checklist?.readyKinds ?? [])] : [];
	if (realEsrganInstalled() && !kinds.includes("upscale")) kinds.push("upscale");
	// The box's street interview through the job host (stage 7): its four kinds ready, the face
	// tools' Python made, the ambient beds in, and D19 met. The fleet's heartbeat reports it too.
	// Never on the 5B (a small Mac): the interview's stand-up needs the 14B's end frame.
	if (INTERVIEW_ON_DESKTOP && jobHostReady() && interviewToolsInstalled() && !kinds.includes(WAN_5B_KIND) && INTERVIEW_NEEDS_KINDS.every((kind) => kinds.includes(kind))) {
		kinds.push(INTERVIEW_KIND);
	}
	return kinds;
}

/** Download what a feature is missing, one file at a time. Answers at once; progress is in the status. */
async function downloadFeature(featureId: string): Promise<{ ok: true } | { ok: false; error: string }> {
	const feature = featureById(featureId);
	if (!feature?.built) return { ok: false, error: "that feature cannot be downloaded yet" };
	if (feature.id === "picture-checks") {
		// The boxes' vision model, for the job host: into its own folder, not ComfyUI's.
		void (async () => {
			for (const file of VISION_MODEL_FILES) {
				const key = `${file.folder}/${file.name}`;
				if (fs.existsSync(path.join(hostRoot(), file.folder, file.name)) || downloads.get(key)?.finished === false) continue;
				const state: DownloadState = { feature: featureId, file: key, done: 0, total: file.minBytes, error: null, finished: false };
				downloads.set(key, state);
				try {
					await downloadFile(file, state, hostRoot());
					log("local-ai", `downloaded ${key}`);
				} catch (err) {
					state.error = err instanceof Error ? err.message : String(err);
					log("local-ai", `download of ${key} failed: ${state.error}`);
				} finally {
					state.finished = true;
					cached = null;
				}
			}
		})();
		return { ok: true };
	}
	if (feature.id === "interview") {
		// The ambient beds (comfy-jobs-host.ts).
		const key = "helper/interview";
		if (downloads.get(key)?.finished === false) return { ok: true };
		const state: DownloadState = { feature: featureId, file: key, done: 0, total: interviewDownloadBytes(), error: null, finished: false };
		downloads.set(key, state);
		void installInterviewTools((done, total) => {
			state.done = done;
			state.total = total;
		})
			.catch((err) => {
				state.error = err instanceof Error ? err.message : String(err);
				log("local-ai", `interview tools download failed: ${state.error}`);
			})
			.finally(() => {
				state.finished = true;
				cached = null;
			});
		return { ok: true };
	}
	if (feature.engine === "helper") {
		const key = `helper/${feature.id}`;
		if (downloads.get(key)?.finished === false) return { ok: true };
		const state: DownloadState = { feature: featureId, file: key, done: 0, total: realEsrganDownloadBytes() ?? 0, error: null, finished: false };
		downloads.set(key, state);
		void installRealEsrgan((done, total) => {
			state.done = done;
			state.total = total;
		})
			.catch((err) => {
				state.error = err instanceof Error ? err.message : String(err);
				log("local-ai", `Real-ESRGAN download failed: ${state.error}`);
			})
			.finally(() => {
				state.finished = true;
				cached = null;
			});
		return { ok: true };
	}
	const current = await status(true);
	const row = current.checklist?.rows.find((item) => item.id === featureId);
	if (!row) return { ok: false, error: current.error || "ComfyUI is not answering" };
	if (!linkModelFolder(current.modelPathsFile)) return { ok: false, error: "choose your ComfyUI folder first" };
	void (async () => {
		for (const file of row.missingFiles) {
			const key = `${file.folder}/${file.name}`;
			if (downloads.get(key)?.finished === false) continue;
			const state: DownloadState = { feature: featureId, file: key, done: 0, total: file.minBytes, error: null, finished: false };
			downloads.set(key, state);
			try {
				await downloadFile(file, state);
				log("local-ai", `downloaded ${key}`);
			} catch (err) {
				state.error = err instanceof Error ? err.message : String(err);
				log("local-ai", `download of ${key} failed: ${state.error}`);
			} finally {
				state.finished = true;
				cached = null;
			}
		}
		// The app's own ComfyUI is restarted for the new files; a connected one is the person's to restart.
		const settings = readSettings();
		if (settings.managed) {
			stopManaged();
			await ensureManagedRunning(settings.managed).catch(() => {});
		}
	})();
	return { ok: true };
}

// ─── The job API ─────────────────────────────────────────────────────────────

const jobs = new Map<string, LocalJob>();
let queue: Promise<void> = Promise.resolve();
let running = false;
const JOB_KEEP_MS = 60 * 60_000;
const MAX_BODY = 80 * 1024 * 1024;
const jobsDir = () => path.join(os.tmpdir(), "action-editor-local-ai");

function forgetOldJobs(): void {
	for (const [id, job] of jobs) {
		if (job.status !== "running" && job.status !== "queued" && Date.now() - job.createdAt > JOB_KEEP_MS) {
			fs.rmSync(path.join(jobsDir(), id), { recursive: true, force: true });
			jobs.delete(id);
		}
	}
}

function keyOk(req: IncomingMessage): boolean {
	const given = Buffer.from(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
	const want = Buffer.from(localKey);
	return given.length === want.length && timingSafeEqual(given, want);
}

function json(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) return null;
		parts.push(chunk as Buffer);
	}
	return Buffer.concat(parts);
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };

async function runJob(job: LocalJob, runs: { workflow: string; inputs: Record<string, unknown> }[], origin: string): Promise<void> {
	job.status = "running";
	running = true;
	const dir = path.join(jobsDir(), job.id);
	try {
		setComfyOrigin(origin);
		for (const [index, run] of runs.entries()) {
			const result = (await runLockedWorkflow({
				name: run.workflow,
				graph: GRAPHS[run.workflow],
				inputs: run.inputs,
				onProgress: (snap: { fraction?: number }) => {
					const share = Math.max(0, Math.min(1, Number(snap.fraction) || 0));
					job.progress = { value: Math.round(((index + share) / runs.length) * 100), max: 100 };
				},
			})) as { bytes: Uint8Array | null; contentType: string | null };
			if (!result.bytes) throw new Error("ComfyUI finished without a picture.");
			const type = result.contentType || "image/png";
			const name = `${job.kind}-${job.id}-${index + 1}.${EXT[type] ?? "png"}`;
			const file = path.join(dir, name);
			fs.writeFileSync(file, result.bytes);
			job.files.push({ path: file, name, type });
		}
		job.status = "done";
		job.progress = { value: 100, max: 100 };
	} catch (err) {
		job.status = "failed";
		job.error = err instanceof Error ? err.message : String(err);
		log("local-ai", `${job.kind} ${job.id} failed: ${job.error}`);
	} finally {
		running = false;
	}
}

/** The Local AI kinds this computer runs now: none while it is off or ComfyUI is not answering. */
/** The files this computer reads (variants.ts), from the last probe; the fp8 graphs are swapped on the way to ComfyUI. */
let modelVariantNow: ModelVariant = "fp8";
/** Which Wan animates here (wan-5b.ts): a small Mac's Animate image and Text to video take the 5B graph. */
let wanModelNow: WanModel = "14b";
setWan5bCheck(() => wanModelNow === "5b");
setPromptTransform((graph: unknown) => variantGraph(graph, modelVariantNow));

/** Fast previews ready: a draft Animate image takes the 4-step distill pair. */
const draftLoraReady = async (): Promise<boolean> => (await localReadyKinds()).includes(WAN_DRAFT_KIND);
setDraftLoraCheck(draftLoraReady);

export async function localReadyKinds(): Promise<string[]> {
	const settings = readSettings();
	if (!settings.on || !settings.origin) return [];
	return readyKindsNow(await status(), true);
}

/**
 * `work` in the Local AI queue, given ComfyUI's address: the job host's still
 * job (comfy-jobs-host.ts) waits its turn like any other, so two jobs never
 * load ComfyUI at once.
 */
export function inLocalQueue<T>(work: (origin: string) => Promise<T>): Promise<T> {
	const settings = readSettings();
	if (!settings.on || !settings.origin) return Promise.reject(new Error("Local AI is off, or ComfyUI is not set."));
	const origin = settings.origin;
	const done = queue.then(async () => {
		running = true;
		try {
			return await work(origin);
		} finally {
			running = false;
		}
	});
	queue = done.then(
		() => undefined,
		() => undefined,
	);
	return done;
}

/**
 * An account job from the fleet (comfy-fleet.ts), run through the same queue
 * as the editor's own, so the two never load ComfyUI at once. `images` are
 * files already on disk in `dir`, Picture 1 first.
 */
export async function runFleetStill(
	kind: string,
	fields: Record<string, string>,
	images: string[],
	dir: string,
	onProgress: (percent: number) => void,
): Promise<{ ok: true; files: { path: string; type: string }[]; seed: number | null; width: number | null; height: number | null } | { ok: false; error: string }> {
	const settings = readSettings();
	if (!settings.origin || !(await localReadyKinds()).includes(kind)) return { ok: false, error: "Local AI is not ready for this job on that computer." };
	const named: Record<string, string> = {};
	images.forEach((file, index) => {
		named[index === 0 ? "image" : `image${index + 1}`] = file;
	});
	const runs = workflowRuns(kind, { fields, images: named });
	if ("error" in runs) return { ok: false, error: runs.error };
	if (kind === "image_edit" && !(Number(fields.width) > 0) && images[0]) {
		const size = imageSize(new Uint8Array(fs.readFileSync(images[0]).subarray(0, 64 * 1024)));
		const fit = size ? kleinSizeFor(size.width, size.height) : null;
		if (fit) runs[0].inputs.kleinSize = fit;
	}
	const id = randomBytes(8).toString("hex");
	const job: LocalJob = { id, kind, status: "queued", error: null, files: [], progress: null, createdAt: Date.now() };
	jobs.set(id, job);
	fs.mkdirSync(path.join(jobsDir(), id), { recursive: true });
	const origin = settings.origin;
	const timer = setInterval(() => job.progress && onProgress(job.progress.value), 3000);
	const done = queue.then(() => runJob(job, runs, origin));
	queue = done;
	await done;
	clearInterval(timer);
	fs.rmSync(dir, { recursive: true, force: true });
	if (job.status !== "done") return { ok: false, error: job.error || "The job did not finish." };
	const first = runs[0].inputs;
	return {
		ok: true,
		files: job.files.map((f) => ({ path: f.path, type: f.type })),
		seed: Number(first.seed) || null,
		width: Number(first.width) || null,
		height: Number(first.height) || null,
	};
}

/**
 * Upscale (stage 6): Real-ESRGAN on the source in `image`, a photo or a video,
 * at `scale` (up to 4) or to `width`. On the same queue as ComfyUI's jobs, so
 * the two never share the graphics card.
 */
async function submitUpscale(form: FormData, res: ServerResponse): Promise<void> {
	const source = form.get("image");
	if (!source || typeof source === "string") return json(res, 400, { error: "The job needs a photo or a video." });
	const what = upscaleSourceKind(source.type, source.name);
	if (!what) return json(res, 400, { error: "Upscale works on a photo or a video." });
	const scale = String(form.get("scale") ?? "").trim();
	const width = String(form.get("width") ?? "").trim();
	forgetOldJobs();
	const id = randomBytes(8).toString("hex");
	const dir = path.join(jobsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const ext = what === "video" ? (EXT[source.type] ?? "mp4") : (EXT[source.type] ?? "png");
	const file = path.join(dir, `source.${ext}`);
	fs.writeFileSync(file, new Uint8Array(await source.arrayBuffer()));
	const job = queueUpscale(id, file, what === "video", scale, width, dir);
	json(res, 200, publicLocalJob(job));
}

/** An upscale job on the shared queue; the file it makes ends up in `dir`. */
function queueUpscale(id: string, file: string, video: boolean, scale: string, width: string, dir: string): LocalJob & { done: Promise<{ width: number; height: number } | null> } {
	const job: LocalJob = { id, kind: "upscale", status: "queued", error: null, files: [], progress: null, createdAt: Date.now() };
	jobs.set(id, job);
	const done = queue.then(async () => {
		job.status = "running";
		running = true;
		try {
			const out = await upscaleOnThisComputer({
				file,
				video,
				scale: scale || undefined,
				width: width || undefined,
				dir,
				onProgress: (percent) => {
					job.progress = { value: percent, max: 100 };
				},
			});
			const name = `upscale-${id}.${out.type === "video/mp4" ? "mp4" : "png"}`;
			const kept = path.join(dir, name);
			fs.renameSync(out.file, kept);
			fs.rmSync(file, { force: true });
			job.files.push({ path: kept, name, type: out.type });
			job.status = "done";
			job.progress = { value: 100, max: 100 };
			return { width: out.width, height: out.height };
		} catch (err) {
			job.status = "failed";
			job.error = err instanceof Error ? err.message : String(err);
			log("local-ai", `upscale ${id} failed: ${job.error}`);
			return null;
		} finally {
			running = false;
		}
	});
	queue = done.then(() => {});
	return Object.assign(job, { done });
}

/** An account upscale from the fleet (comfy-fleet.ts): `file` is the downloaded source, in `dir`. */
export async function runFleetUpscale(
	file: string,
	video: boolean,
	fields: Record<string, string>,
	dir: string,
	onProgress: (percent: number) => void,
): Promise<{ ok: true; file: string; type: string; width: number; height: number } | { ok: false; error: string }> {
	if (!(await localReadyKinds()).includes("upscale")) return { ok: false, error: "Upscale is not ready on that computer." };
	const job = queueUpscale(randomBytes(8).toString("hex"), file, video, fields.scale ?? "", fields.width ?? "", dir);
	const timer = setInterval(() => job.progress && onProgress(job.progress.value), 3000);
	const size = await job.done;
	clearInterval(timer);
	const out = job.files[0];
	if (!size || !out) return { ok: false, error: job.error || "The upscale did not finish." };
	return { ok: true, file: out.path, type: out.type, ...size };
}

/** The shape a clip's form asks for, for the planners (lib/desktop/comfy/wan-builtin.ts wanSceneSize). */
function askedShape(form: FormData) {
	return {
		width: Number(form.get("width")) || null,
		height: Number(form.get("height")) || null,
		ratio: String(form.get("ratio") ?? form.get("aspectRatio") ?? ""),
		orientation: String(form.get("orientation") ?? ""),
	};
}

/**
 * Animate image (stage 3) on ComfyUI's own Wan nodes: the picture is uploaded,
 * the built-in graph (lib/desktop/comfy/wan-builtin.ts) saves each frame, and
 * the app joins them into an MP4 with its own encoder.
 */
async function submitI2v(form: FormData, res: ServerResponse, origin: string): Promise<void> {
	const source = form.get("image");
	if (!source || typeof source === "string") return json(res, 400, { error: "The job needs an image." });
	const bytes = new Uint8Array(await source.arrayBuffer());
	const size = imageSize(bytes.subarray(0, 256 * 1024));
	if (!size) return json(res, 400, { error: "Could not read that picture (PNG, JPEG or WebP)." });
	// The frame the clip travels to, when the editor sends one (a stand-up, a shot change).
	const endFile = form.get("endImage");
	const endBytes = endFile && typeof endFile !== "string" ? new Uint8Array(await endFile.arrayBuffer()) : null;
	if (endBytes && !imageSize(endBytes.subarray(0, 256 * 1024))) return json(res, 400, { error: "Could not read the end frame (PNG, JPEG or WebP)." });
	// The 5B when this Mac has only it, or when the job asks for it (`model: "wan-5b"`, 2026-12-07).
	const on5b = wanModelNow === "5b" || wantsWan5bForm(form.get("model"));
	if (endBytes && wanModelNow === "5b") return json(res, 400, { error: "An end frame needs the Wan 14B; this Mac runs the smaller 5B." });
	if (endBytes && on5b) return json(res, 400, { error: "The Wan 5B has no end frame; leave the end frame out or use the 14B." });
	if (on5b) {
		const small = planWan5b({
			prompt: String(form.get("motionPrompt") ?? form.get("prompt") ?? ""),
			durationSec: Number(form.get("durationSec")) || 3,
			quality: String(form.get("quality") ?? ""),
			seed: Number(form.get("seed")) || null,
			...askedShape(form),
			imageWidth: size.width,
			imageHeight: size.height,
		});
		queueWanFramesJob("i2v", small, origin, res, async (id) => ({
			name: WAN_5B_WORKFLOW,
			graph: wan5bGraph(small, await uploadToComfy(origin, bytes, `ae-i2v-${id}.${EXT[source.type] ?? "png"}`, source.type || "image/png"), `action_editor_i2v5b_${id}`),
		}));
		return;
	}
	const plan = planWanI2v({
		prompt: String(form.get("motionPrompt") ?? form.get("prompt") ?? ""),
		durationSec: Math.min(5, Number(form.get("durationSec")) || 3),
		quality: String(form.get("quality") ?? ""),
		seed: Number(form.get("seed")) || null,
		...askedShape(form),
		imageWidth: size.width,
		imageHeight: size.height,
		draftLora: await draftLoraReady(),
	});
	queueWanFramesJob("i2v", plan, origin, res, async (id) => {
		const upload = new FormData();
		upload.append("image", new Blob([bytes], { type: source.type || "image/png" }), `ae-i2v-${id}.${EXT[source.type] ?? "png"}`);
		upload.append("overwrite", "true");
		const up = await fetch(`${origin}/upload/image`, { method: "POST", body: upload });
		if (!up.ok) throw new Error(`ComfyUI would not take the picture (${up.status}).`);
		const uploaded = ((await up.json()) as { name?: string }).name ?? `ae-i2v-${id}.png`;
		const end = endBytes && endFile && typeof endFile !== "string" ? await uploadToComfy(origin, endBytes, `ae-i2v-${id}-end.${EXT[endFile.type] ?? "png"}`, endFile.type || "image/png") : null;
		return { name: WAN_BUILTIN_I2V_WORKFLOW, graph: wanBuiltinI2vGraph(plan, uploaded, `action_editor_i2v_${id}`, end) };
	});
}

/**
 * Text to video (stage 7): Wan 2.2 T2V 14B on the same built-in nodes, an
 * empty latent in place of the still (lib/desktop/comfy/wan-builtin.ts), sized
 * as the boxes size a T2V scene.
 */
async function submitT2v(form: FormData, res: ServerResponse, origin: string): Promise<void> {
	const prompt = String(form.get("motionPrompt") ?? form.get("prompt") ?? "").trim();
	if (!prompt) return json(res, 400, { error: "Text to video needs a prompt." });
	if (wanModelNow === "5b" || wantsWan5bForm(form.get("model"))) {
		const small = planWan5b({
			prompt,
			durationSec: Number(form.get("durationSec")) || 3,
			quality: String(form.get("quality") ?? ""),
			seed: Number(form.get("seed")) || null,
			...askedShape(form),
		});
		queueWanFramesJob("t2v", small, origin, res, async (id) => ({ name: WAN_5B_WORKFLOW, graph: wan5bGraph(small, null, `action_editor_t2v5b_${id}`) }));
		return;
	}
	const plan = planWanT2v({
		prompt,
		durationSec: Math.min(5, Number(form.get("durationSec")) || 3),
		quality: String(form.get("quality") ?? ""),
		seed: Number(form.get("seed")) || null,
		...askedShape(form),
		draftLora: await draftLoraReady(),
	});
	queueWanFramesJob("t2v", plan, origin, res, async (id) => ({
		name: WAN_BUILTIN_T2V_WORKFLOW,
		graph: wanBuiltinT2vGraph(plan, `action_editor_t2v_${id}`),
	}));
}

/**
 * A street interview sent by the editor tab (stage 7): the box's own job run
 * whole by the job host, as an account job is (comfy-fleet.ts runInterview),
 * but its files stay on this computer. The video is the job's first file and
 * the captions, when there are any, its second; the box's result rides along
 * with its addresses pointing at those files.
 */
async function submitInterview(form: FormData, res: ServerResponse, origin: string): Promise<void> {
	let args: Record<string, unknown>;
	try {
		const parsed = JSON.parse(String(form.get("args") ?? "{}"));
		args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return json(res, 400, { error: "The interview's settings did not read." });
	}
	if (!tabRunsInterviewLocally(args)) return json(res, 400, { error: "This interview needs the cloud (a cloned voice, a part of another interview, or a photo only the browser holds)." });
	forgetOldJobs();
	const id = randomBytes(8).toString("hex");
	const dir = path.join(jobsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const job: LocalJob = { id, kind: INTERVIEW_KIND, status: "queued", error: null, files: [], progress: null, createdAt: Date.now() };
	jobs.set(id, job);
	const filePath = (index: number) => `/api/v1/jobs/${id}/files/${index}`;
	let video: LocalJob["files"][number] | null = null;
	let captions: LocalJob["files"][number] | null = null;
	queue = queue.then(async () => {
		job.status = "running";
		running = true;
		try {
			const result = await runHostedInterview({ jobId: id, tool: "editor_interview", args }, origin, { esrgan: realEsrganPaths() }, {
				onProgress: (progress) => {
					const percent = Number(progress.progress);
					if (Number.isFinite(percent)) job.progress = { value: Math.max(0, Math.min(99, Math.round(percent))), max: 100 };
				},
				// Line previews and stills are for the cloud's saved interview; on this computer only the captions are kept.
				uploadPart: async (part, bytes, contentType, ext) => {
					if (part !== "captions") return null;
					const name = `interview-${id}.${ext || "srt"}`;
					fs.writeFileSync(path.join(dir, name), bytes);
					captions = { path: path.join(dir, name), name, type: contentType };
					return filePath(1);
				},
				uploadMain: async (bytes, contentType) => {
					const name = `interview-${id}.mp4`;
					fs.writeFileSync(path.join(dir, name), bytes);
					video = { path: path.join(dir, name), name, type: contentType || "video/mp4" };
					return filePath(0);
				},
			});
			if (!video) throw new Error("The interview finished without a video.");
			job.files.push(video);
			if (captions) job.files.push(captions);
			job.result = { ...(result ?? {}), url: filePath(0), ...(captions ? { captionsUrl: filePath(1) } : {}) };
			job.status = "done";
			job.progress = { value: 100, max: 100 };
			log("local-ai", `interview ${id} done`);
		} catch (err) {
			job.status = "failed";
			job.error = err instanceof Error ? err.message : String(err);
			log("local-ai", `interview ${id} failed: ${job.error}`);
		} finally {
			running = false;
		}
	});
	json(res, 200, publicLocalJob(job));
}

/** A Wan graph that saves frames: run it in the queue, join the frames into an MP4, answer with the job. */
function queueWanFramesJob(
	kind: "i2v" | "t2v",
	plan: Pick<WanI2vPlan, "width" | "height" | "frames" | "fps" | "steps" | "cfg" | "seed"> & { mid?: number },
	origin: string,
	res: ServerResponse,
	prepare: (id: string) => Promise<{ name: string; graph: Record<string, unknown> }>,
): void {
	forgetOldJobs();
	const id = randomBytes(8).toString("hex");
	const dir = path.join(jobsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const job: LocalJob = { id, kind, status: "queued", error: null, files: [], progress: null, createdAt: Date.now() };
	jobs.set(id, job);
	queue = queue.then(async () => {
		job.status = "running";
		running = true;
		try {
			setComfyOrigin(origin);
			const { name, graph } = await prepare(id);
			const file = path.join(dir, `${kind}-${id}.mp4`);
			await wanGraphToMp4({
				origin,
				name,
				graph,
				fps: plan.fps,
				size: plan,
				dir,
				out: file,
				timeoutMs: 60 * 60_000,
				onFraction: (fraction) => {
					job.progress = { value: Math.round(fraction * 90), max: 100 };
				},
			});
			job.files.push({ path: file, name: `${kind}-${id}.mp4`, type: "video/mp4" });
			job.status = "done";
			job.progress = { value: 100, max: 100 };
			log("local-ai", `${kind} ${id}: ${plan.width}x${plan.height} ${plan.frames}f steps ${plan.steps}/${plan.mid} cfg ${plan.cfg} seed ${plan.seed}`);
		} catch (err) {
			job.status = "failed";
			job.error = err instanceof Error ? err.message : String(err);
			log("local-ai", `${kind} ${id} failed: ${job.error}`);
		} finally {
			running = false;
		}
	});
	json(res, 200, publicLocalJob(job));
}

/**
 * Talking video / Talking scene (D14): Wan 2.2 S2V on ComfyUI's own nodes
 * (lib/desktop/comfy/wan-s2v-builtin.ts). The speech becomes 16 kHz mono WAV
 * (the clip's length comes from it), both files go to ComfyUI's input folder,
 * the graph samples one chunk per 5 s of speech and saves the frames, and the
 * app joins them with the speech into an MP4.
 */
async function submitTalking(kind: "talking_s2v" | "talking_scene", form: FormData, res: ServerResponse, origin: string): Promise<void> {
	const source = form.get("image");
	const speech = form.get("audio");
	if (!source || typeof source === "string") return json(res, 400, { error: "The job needs an image." });
	if (!speech || typeof speech === "string") return json(res, 400, { error: "The job needs the speech (audio)." });
	const bytes = new Uint8Array(await source.arrayBuffer());
	const size = imageSize(bytes.subarray(0, 256 * 1024));
	if (!size) return json(res, 400, { error: "Could not read that picture (PNG, JPEG or WebP)." });
	forgetOldJobs();
	const id = randomBytes(8).toString("hex");
	const dir = path.join(jobsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const speechIn = path.join(dir, `speech-in${path.extname(speech.name || "") || ".audio"}`);
	fs.writeFileSync(speechIn, new Uint8Array(await speech.arrayBuffer()));
	const job: LocalJob = { id, kind, status: "queued", error: null, files: [], progress: null, createdAt: Date.now() };
	jobs.set(id, job);
	queue = queue.then(async () => {
		job.status = "running";
		running = true;
		try {
			const wav = path.join(dir, "speech.wav");
			await speechToWav(speechIn, wav);
			const wavBytes = fs.readFileSync(wav);
			const audioSec = wavSeconds(wavBytes);
			if (!audioSec || audioSec < 0.2) throw new Error("The speech is empty.");
			const plan = planWanS2v({
				prompt: String(form.get("motionPrompt") ?? form.get("prompt") ?? ""),
				audioSec,
				durationSec: Number(form.get("durationSec")) || null,
				quality: String(form.get("quality") ?? ""),
				seed: Number(form.get("seed")) || null,
				...askedShape(form),
				imageWidth: size.width,
				imageHeight: size.height,
			});
			const image = await uploadToComfy(origin, bytes, `ae-s2v-${id}.${EXT[source.type] ?? "png"}`, source.type || "image/png");
			const audio = await uploadToComfy(origin, wavBytes, `ae-s2v-${id}.wav`, "audio/wav");
			const name = `talking-${id}.mp4`;
			const file = path.join(dir, name);
			const frameCount = await wanGraphToMp4({
				origin,
				name: WAN_S2V_WORKFLOW,
				graph: wanS2vGraph(plan, image, audio, `action_editor_s2v_${id}`),
				saveNode: "90",
				fps: plan.fps,
				size: plan,
				dir,
				out: file,
				audio: wav,
				timeoutMs: 90 * 60_000,
				onFraction: (fraction) => {
					job.progress = { value: Math.round(fraction * 90), max: 100 };
				},
			});
			job.files.push({ path: file, name, type: "video/mp4" });
			job.status = "done";
			job.progress = { value: 100, max: 100 };
			log("local-ai", `${kind} ${id}: ${plan.width}x${plan.height} chunks ${plan.chunks.join("+")} (${frameCount}f, speech ${audioSec.toFixed(2)} s) steps ${plan.steps} cfg ${plan.cfg} seed ${plan.seed}`);
		} catch (err) {
			job.status = "failed";
			job.error = err instanceof Error ? err.message : String(err);
			log("local-ai", `${kind} ${id} failed: ${job.error}`);
		} finally {
			running = false;
		}
	});
	json(res, 200, publicLocalJob(job));
}

/**
 * Product 3D (D16): the photo is uploaded and our pack's TripoSR node
 * (triposr_v1.py) cuts it out, builds the mesh, bakes its colours and saves a
 * GLB, which comes back through ComfyUI's /view.
 */
async function submitProductMesh(form: FormData, res: ServerResponse, origin: string): Promise<void> {
	const source = form.get("image");
	if (!source || typeof source === "string") return json(res, 400, { error: "The job needs an image." });
	const bytes = new Uint8Array(await source.arrayBuffer());
	if (!imageSize(bytes.subarray(0, 256 * 1024))) return json(res, 400, { error: "Could not read that picture (PNG, JPEG or WebP)." });
	const watertight = String(form.get("watertight") ?? "") === "true";
	forgetOldJobs();
	const id = randomBytes(8).toString("hex");
	const dir = path.join(jobsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const job = queueProductMesh(id, bytes, source.type, watertight, dir, origin);
	json(res, 200, publicLocalJob(job));
}

/**
 * Product 3D (D16) on the shared queue: TripoSR through our pack's node, a busy
 * photo redrawn on a plain backdrop by klein first. The GLB ends up in `dir`.
 */
function queueProductMesh(id: string, bytes: Uint8Array, type: string, watertight: boolean, dir: string, origin: string): LocalJob & { done: Promise<boolean> } {
	const job: LocalJob = { id, kind: "product_mesh", status: "queued", error: null, files: [], progress: null, createdAt: Date.now() };
	jobs.set(id, job);
	const done = queue.then(async (): Promise<boolean> => {
		job.status = "running";
		running = true;
		try {
			setComfyOrigin(origin);
			const upload = new FormData();
			upload.append("image", new Blob([new Uint8Array(bytes)], { type: type || "image/png" }), `ae-mesh-${id}.${EXT[type] ?? "png"}`);
			upload.append("overwrite", "true");
			const up = await fetch(`${origin}/upload/image`, { method: "POST", body: upload });
			if (!up.ok) throw new Error(`ComfyUI would not take the picture (${up.status}).`);
			const uploaded = ((await up.json()) as { name?: string }).name ?? `ae-mesh-${id}.png`;
			const started = Date.now();
			const mesh = async (image: string) =>
				(await runLockedWorkflow({
					name: TRIPOSR_WORKFLOW,
					graph: triposrProductGraph(image, watertight),
					inputs: {},
					timeoutMs: 30 * 60_000,
					onProgress: (snap: { fraction?: number }) => {
						job.progress = { value: Math.round(Math.max(0, Math.min(1, Number(snap.fraction) || 0)) * 90), max: 100 };
					},
				})) as { history: unknown };
			// The product drawn again by klein on another backdrop, and that meshed.
			const redraw = async (prompt: string, tag: string) => {
				const sourceFile = path.join(dir, `source.${EXT[type] ?? "png"}`);
				fs.writeFileSync(sourceFile, bytes);
				const size = imageSize(bytes.subarray(0, 256 * 1024));
				const fit = size ? kleinSizeFor(size.width, size.height) : null;
				const redrawn = (await runLockedWorkflow({
					name: "flux2_klein_edit",
					graph: GRAPHS.flux2_klein_edit,
					inputs: { image1: sourceFile, prompt, seed: 1, ...(fit ? { kleinSize: fit } : {}) },
					timeoutMs: 10 * 60_000,
				})) as { bytes: Uint8Array | null };
				if (!redrawn.bytes?.byteLength) throw new Error("Could not put the product on a plain backdrop. Try a photo on a plain background.");
				const again = new FormData();
				again.append("image", new Blob([new Uint8Array(redrawn.bytes)], { type: "image/png" }), `ae-mesh-${id}-${tag}.png`);
				again.append("overwrite", "true");
				const up2 = await fetch(`${origin}/upload/image`, { method: "POST", body: again });
				if (!up2.ok) throw new Error(`ComfyUI would not take the picture (${up2.status}).`);
				return mesh(((await up2.json()) as { name?: string }).name ?? `ae-mesh-${id}-${tag}.png`);
			};
			let result: { history: unknown };
			try {
				result = await mesh(uploaded).catch((err) => {
					// The node keys the product off a plain backdrop (no U²-Net, D18). A busy
					// photo is redrawn on one by klein, as the boxes do, and meshed again.
					if (!needsPlainBackdrop(err)) throw err;
					log("local-ai", `product mesh ${id}: no plain backdrop, redrawing the product on one`);
					return redraw(PLAIN_BACKDROP_PROMPT, "plain");
				});
			} catch (err) {
				// White on a light backdrop: the cutout would lose its body.
				if (!isPaleProduct(err)) throw err;
				log("local-ai", `product mesh ${id}: a pale product, redrawing it on black`);
				result = await redraw(BLACK_BACKDROP_PROMPT, "black");
			}
			const glb = savedGlb(result.history);
			if (!glb) throw new Error("ComfyUI finished without a model.");
			const view = (await fetchComfyView(glb)) as { bytes: Uint8Array };
			const name = `product-${id}.glb`;
			const file = path.join(dir, name);
			fs.writeFileSync(file, view.bytes);
			job.files.push({ path: file, name, type: "model/gltf-binary" });
			job.status = "done";
			job.progress = { value: 100, max: 100 };
			log("local-ai", `product mesh ${id}: ${Math.round(view.bytes.byteLength / 1024)} KB in ${Math.round((Date.now() - started) / 1000)} s`);
			return true;
		} catch (err) {
			job.status = "failed";
			job.error = err instanceof Error ? err.message : String(err);
			log("local-ai", `product mesh ${id} failed: ${job.error}`);
			return false;
		} finally {
			running = false;
		}
	});
	queue = done.then(() => {});
	return Object.assign(job, { done });
}

/** An account product mesh from the fleet (comfy-fleet.ts): the photo's bytes, the GLB's path back. */
export async function runFleetProductMesh(
	bytes: Uint8Array,
	type: string,
	dir: string,
	onProgress: (percent: number) => void,
): Promise<{ ok: true; file: string } | { ok: false; error: string }> {
	const settings = readSettings();
	if (!settings.origin || !(await localReadyKinds()).includes("product_mesh")) return { ok: false, error: "Product 3D is not ready on that computer." };
	const job = queueProductMesh(randomBytes(8).toString("hex"), bytes, type, false, dir, settings.origin);
	const timer = setInterval(() => job.progress && onProgress(job.progress.value), 3000);
	const ok = await job.done;
	clearInterval(timer);
	const out = job.files[0];
	if (!ok || !out) return { ok: false, error: job.error || "The model was not made." };
	return { ok: true, file: out.path };
}

async function submit(req: IncomingMessage, res: ServerResponse): Promise<void> {
	const settings = readSettings();
	const current = await status();
	const ready = readyKindsNow(current, settings.on && Boolean(settings.origin));
	if (!ready.length) return json(res, 503, { error: "Local AI is off or ComfyUI is not answering." });
	const raw = await readBody(req);
	if (!raw) return json(res, 413, { error: "That request is too large." });
	let form: FormData;
	try {
		form = await new Response(new Uint8Array(raw), { headers: { "content-type": String(req.headers["content-type"] ?? "") } }).formData();
	} catch {
		return json(res, 400, { error: "Send the job as a form." });
	}
	const asked = String(form.get("kind") ?? "");
	// An image_edit that names Qwen Image Edit 2511 is that feature's own kind (job-api.ts editKindFor).
	const kind = editKindFor(asked, { model: String(form.get("model") ?? "") });
	const talking = kind === "talking_s2v" || kind === "talking_scene";
	const known = kind === "upscale" || kind === "i2v" || kind === "t2v" || kind === "product_mesh" || kind === INTERVIEW_KIND || talking || Boolean(KIND_WORKFLOW[kind]);
	if (!ready.includes(kind) || !known) {
		return json(res, 400, { error: `This computer is not ready for ${kind || "that"} jobs.` });
	}
	// The 5B by choice needs its own files (the "fast-video" row), unless this Mac runs only the 5B.
	if ((kind === "i2v" || kind === "t2v") && wantsWan5bForm(form.get("model")) && wanModelNow !== "5b" && !ready.includes(VIDEO_5B_KIND)) {
		return json(res, 400, { error: "This computer is not ready for Wan 5B jobs (Settings → Local AI → Fast video)." });
	}
	if (kind === "upscale") return submitUpscale(form, res);
	if (!settings.origin || !current.up) return json(res, 503, { error: "ComfyUI is not answering." });
	if (kind === "i2v") return submitI2v(form, res, settings.origin);
	if (kind === "t2v") return submitT2v(form, res, settings.origin);
	if (kind === "product_mesh") return submitProductMesh(form, res, settings.origin);
	if (talking) return submitTalking(kind, form, res, settings.origin);
	if (kind === INTERVIEW_KIND) return submitInterview(form, res, settings.origin);
	forgetOldJobs();
	const id = randomBytes(8).toString("hex");
	const dir = path.join(jobsDir(), id);
	fs.mkdirSync(dir, { recursive: true });
	const fields: Record<string, string> = {};
	const images: Record<string, string> = {};
	let firstSize: { width: number; height: number } | null = null;
	// forEach: the desktop check's DOM types have no FormData iterator.
	const entries: [string, FormDataEntryValue][] = [];
	form.forEach((value, name) => entries.push([name, value]));
	for (const [name, value] of entries) {
		if (typeof value === "string") {
			fields[name] = value;
		} else if (name === "image" || name === "image2" || name === "image3") {
			const bytes = new Uint8Array(await value.arrayBuffer());
			const file = path.join(dir, `${name}.${EXT[value.type] ?? "png"}`);
			fs.writeFileSync(file, bytes);
			images[name] = file;
			if (name === "image") firstSize = imageSize(bytes);
		}
	}
	const runs = workflowRuns(kind, { fields, images });
	if ("error" in runs) {
		fs.rmSync(dir, { recursive: true, force: true });
		return json(res, 400, { error: runs.error });
	}
	// Edit with no size asked draws at Picture 1's shape; the box reads it off its disk, this one from the bytes.
	if ((kind === "image_edit" || kind === "image_edit_2511") && !(Number(fields.width) > 0) && firstSize) {
		const fit = kleinSizeFor(firstSize.width, firstSize.height);
		if (fit) runs[0].inputs.kleinSize = fit;
	}
	const job: LocalJob = { id, kind, status: "queued", error: null, files: [], progress: null, createdAt: Date.now() };
	jobs.set(id, job);
	const origin = settings.origin;
	queue = queue.then(() => runJob(job, runs, origin));
	json(res, 200, publicLocalJob(job));
}

/** `/api/v1/*` on the asset server. The asset server has set the CORS headers already. */
export async function handleLocalAiApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	try {
		if (!keyOk(req)) return json(res, 401, { error: "wrong key" });
		const route = url.pathname;
		if (req.method === "GET" && route === "/api/v1/info") {
			const current = await status();
			const settings = readSettings();
			return json(res, 200, localInfo(readyKindsNow(current, settings.on && Boolean(settings.origin)), running));
		}
		if (req.method === "POST" && route === "/api/v1/jobs") return await submit(req, res);
		const one = /^\/api\/v1\/jobs\/([a-f0-9]{16})(?:\/files\/(\d+))?$/.exec(route);
		const job = one ? jobs.get(one[1]) : undefined;
		if (req.method === "GET" && one && !job) return json(res, 404, { error: "no such job" });
		if (req.method === "GET" && job && one?.[2] === undefined) return json(res, 200, publicLocalJob(job));
		if (req.method === "GET" && job && one?.[2] !== undefined) {
			const file = job.files[Number(one[2])];
			if (!file) return json(res, 404, { error: "no such file" });
			res.writeHead(200, {
				"content-type": file.type,
				"content-length": String(fs.statSync(file.path).size),
				"content-disposition": `attachment; filename="${file.name}"`,
				"cache-control": "no-store",
			});
			fs.createReadStream(file.path).pipe(res);
			return;
		}
		json(res, 404, { error: "not found" });
	} catch (err) {
		if (!res.headersSent) json(res, 500, { error: err instanceof Error ? err.message : String(err) });
		else res.destroy();
	}
}

// ─── Our workflows in their ComfyUI (section 7) ─────────────────────────────

/** The workflows a person can open in ComfyUI's sidebar, by the name it lists them under. */
const COPYABLE: { name: string; graph: string }[] = [
	{ name: "Generate image (Qwen-Image)", graph: "txt2img" },
	{ name: "Edit image (Flux 2 klein)", graph: "flux2_klein_edit" },
];

/**
 * Write our workflows into the connected ComfyUI's workflow list, in the
 * editor format its sidebar opens (lib/desktop/comfy/ui-workflow.ts). They
 * are copies to look at and adjust; jobs always send our own locked graph.
 */
async function copyWorkflows(): Promise<{ ok: true; copied: string[]; skipped: { name: string; error: string }[] } | { ok: false; error: string }> {
	const origin = readSettings().origin;
	if (!origin) return { ok: false, error: "Connect a ComfyUI first." };
	const infoRes = await fetch(`${origin}/object_info`, { signal: AbortSignal.timeout(30_000) });
	if (!infoRes.ok) return { ok: false, error: `ComfyUI answered ${infoRes.status} for its node list.` };
	const objectInfo = (await infoRes.json()) as Record<string, ObjectInfoNode>;
	const copied: string[] = [];
	const skipped: { name: string; error: string }[] = [];
	for (const item of COPYABLE) {
		try {
			const { path: file, body } = workflowForComfy(item.name, GRAPHS[item.graph] as Parameters<typeof workflowForComfy>[1], objectInfo);
			const res = await fetch(userdataUrl(origin, file), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
			if (!res.ok) throw new Error(`ComfyUI answered ${res.status}`);
			copied.push(item.name);
		} catch (err) {
			skipped.push({ name: item.name, error: err instanceof Error ? err.message : String(err) });
		}
	}
	log("local-ai", `copied workflows: ${copied.join(", ") || "none"}${skipped.length ? `; skipped ${skipped.map((s) => s.name).join(", ")}` : ""}`);
	return { ok: true, copied, skipped };
}

// ─── The window's calls ──────────────────────────────────────────────────────

type Trusted = (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;

/** Folders the person picked in the app's own folder dialog this run (`desktop:local-ai-choose-folder`). */
const pickedFolders = new Set<string>();

/** Where "Set up ComfyUI for me" may go: the app's own folder, the one it set up before, or one the person picked in its dialog. */
function setupFolderAllowed(folder: string): boolean {
	const target = path.resolve(folder);
	const own = [defaultManagedFolder(), readSettings().managed, managedState()?.folder].filter((f): f is string => typeof f === "string" && f.length > 0);
	return pickedFolders.has(target) || own.some((f) => path.resolve(f) === target);
}

export function registerLocalAiIpc(trustedSender: Trusted): void {
	const guard =
		<A extends unknown[], R>(fn: (...args: A) => Promise<R> | R) =>
		async (event: IpcMainInvokeEvent, ...args: A): Promise<R | { ok: false; error: string }> => {
			if (!trustedSender(event)) return { ok: false, error: "not allowed" };
			try {
				return await fn(...args);
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		};
	ipcMain.handle("desktop:local-ai-find", guard(find));
	ipcMain.handle("desktop:local-ai-status", guard((fresh?: unknown) => status(fresh === true)));
	ipcMain.handle(
		"desktop:local-ai-connect",
		guard(async (raw: unknown) => {
			const origin = normalizeComfyOrigin(String(raw ?? ""));
			if (!origin) return { ok: false as const, error: "Use an address on this computer, like 127.0.0.1:8188." };
			const probe = await probeComfy(origin);
			if (!probe.up) return { ok: false as const, error: probe.error };
			// Connecting is the person switching it on (D7: never on by itself).
			// Their own ComfyUI replaces one this app runs (whose files stay until Remove).
			const before = readSettings();
			if (before.managed) stopManaged();
			writeSettings({ ...before, origin, on: true, managed: null });
			log("local-ai", `connected ComfyUI ${probe.facts.version ?? "?"} at ${origin}`);
			return { ok: true as const, status: await status(true) };
		}),
	);
	ipcMain.handle(
		"desktop:local-ai-set-on",
		guard((on: unknown) => {
			const settings = readSettings();
			if (!settings.origin) return { ok: false as const, error: "Connect a ComfyUI first." };
			writeSettings({ ...settings, on: on === true });
			return { ok: true as const };
		}),
	);
	ipcMain.handle(
		"desktop:local-ai-small-mac",
		guard((choice: unknown) => {
			writeSettings({ ...readSettings(), smallMac: choice === "cloud" ? "cloud" : "5b" });
			return { ok: true as const };
		}),
	);
	ipcMain.handle(
		"desktop:local-ai-set-folder",
		guard((folder: unknown) => {
			const text = String(folder ?? "").trim();
			if (text && !fs.existsSync(path.join(text, "main.py"))) return { ok: false as const, error: "That folder has no ComfyUI in it (no main.py)." };
			writeSettings({ ...readSettings(), folder: text || null });
			return { ok: true as const };
		}),
	);
	ipcMain.handle(
		"desktop:local-ai-disconnect",
		guard(() => {
			// The app's own ComfyUI stops; its files stay until Remove.
			if (readSettings().managed) stopManaged();
			writeSettings({ origin: null, on: false, folder: null, managed: null, smallMac: readSettings().smallMac });
			return { ok: true as const };
		}),
	);
	ipcMain.handle("desktop:local-ai-download", guard((featureId: unknown) => downloadFeature(String(featureId ?? ""))));
	// "Set up ComfyUI for me" (D1, D6): into the folder given, or the app's data folder.
	ipcMain.handle(
		"desktop:local-ai-setup",
		guard(async (raw: unknown) => {
			const folder = typeof raw === "string" && raw.trim() ? raw.trim() : defaultManagedFolder();
			// Setting up runs programs from that folder (and reuses what a folder set up before holds), so
			// the page names only a folder the person picked in this app's own dialog, or the app's own.
			if (!setupFolderAllowed(folder)) {
				log("local-ai", "set up refused: the folder was not picked in the app's dialog");
				return { ok: false as const, error: "Choose the folder with Choose Folder… first." };
			}
			return setupManaged(folder, {
				beforeStart: () => linkModelFolder(managedModelPathsFile()),
				// Set up is the person switching it on (D7), as Connect is.
				onReady: () => writeSettings({ origin: null, on: true, folder: null, managed: folder, smallMac: readSettings().smallMac }),
			});
		}),
	);
	ipcMain.handle(
		"desktop:local-ai-choose-folder",
		guard(async () => {
			const window = BrowserWindow.getFocusedWindow();
			const options = { properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
			const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
			const folder = picked.canceled ? null : (picked.filePaths[0] ?? null);
			if (folder) pickedFolders.add(path.resolve(folder));
			return { ok: true as const, folder };
		}),
	);
	ipcMain.handle("desktop:local-ai-copy-workflows", guard(copyWorkflows));
	ipcMain.handle(
		"desktop:local-ai-nodes-state",
		guard(async () => {
			const folder = await comfyFolderNow();
			return { ok: true as const, ...nodePackState(), folder, installed: folder ? nodePackInstalled(path.join(folder, "custom_nodes")) : false };
		}),
	);
	ipcMain.handle(
		"desktop:local-ai-nodes-install",
		guard(async () => {
			const folder = await comfyFolderNow();
			if (!folder) return { ok: false as const, error: "Choose your ComfyUI folder first (the one with main.py)." };
			const settings = readSettings();
			return installNodePack({
				customNodes: path.join(folder, "custom_nodes"),
				managedFolder: settings.managed,
				torch: cached?.facts?.torch ?? null,
				restart: async () => {
					if (!settings.managed) return;
					stopManaged();
					await ensureManagedRunning(settings.managed);
				},
			});
		}),
	);
	ipcMain.handle(
		"desktop:local-ai-remove",
		guard(() => {
			const settings = readSettings();
			const folder = settings.managed ?? managedState()?.folder;
			if (!folder) return { ok: false as const, error: "There is no ComfyUI set up by this app." };
			const answer = removeManaged(folder);
			if (answer.ok && settings.managed) writeSettings({ origin: null, on: false, folder: null, managed: null, smallMac: settings.smallMac });
			return answer;
		}),
	);
	// The address and key the editor's machine client uses, and the kinds it may send now.
	ipcMain.handle(
		"desktop:local-ai-machine",
		guard(async () => {
			const settings = readSettings();
			if (!settings.on || !settings.origin) return { ok: false as const, error: "Local AI is off." };
			const current = await status();
			const kinds = readyKindsNow(current, true);
			if (!kinds.length) return { ok: false as const, error: current.error || "Nothing is ready on this computer yet." };
			return { ok: true as const, url: assetOrigin(), key: localKey, kinds };
		}),
	);
}
