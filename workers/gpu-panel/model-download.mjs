/**
 * The AWS "Fast Start" image ships without its model weights: workers/aws/ai-image-video/ec-models-fetch.py
 * downloads them from our regional S3 bucket on the first boot (signed links from
 * aws/model-links). This is the panel's side: which weights a job needs, asking the
 * downloader for those first, and waiting until they are on the disk.
 *
 * On the image with the weights built in there is no download status file, so
 * nothing here waits.
 *
 * Files the downloader shares with the panel, in the models folder (/mnt/ec-models
 * in the container, /var/lib/ec-models on the host):
 *   .manifest.json  every file: { path, size, sha256, group }
 *   .status.json    { state, doneBytes, totalBytes, groups: { id: "done" | ... }, error }
 *   .wanted.json    { groups: [...] } the groups queued jobs need, fetched first
 *   .busy.json      { jobId, at } kept fresh while a job runs: the download waits
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The model groups, in the order the downloader fetches them when no job is waiting. */
export const MODEL_GROUPS = Object.freeze([
	{ id: "image", label: "Text to image", match: [/qwen_image/, /qwen_2\.5_vl/] },
	{ id: "edit", label: "Image editing", match: [/flux-2-klein/, /qwen_3_4b/, /flux2-vae/] },
	{ id: "voice", label: "Voice cloning", match: [/^hf-cache\//] },
	{ id: "mesh", label: "3D models", match: [/^comfy-models\/trellis\//] },
	{ id: "video", label: "Image to video", match: [/wan2\.2_i2v/, /umt5_xxl_fp8/, /wan_2\.1_vae/] },
	{ id: "talking", label: "Talking video", match: [/wan2\.2_s2v/, /wav2vec2/, /models_t5_umt5/] },
	{ id: "t2v", label: "Text to video", match: [/wan2\.2_t2v/] },
	// The caller's choices (2026-12-07 D1). Their shared
	// files are in the groups above (2511's VL encoder and VAE in "image", the 5B's
	// umT5 in "video"), so a job asking for one waits for that group too.
	{ id: "edit-2511", label: "Image editing (Qwen Edit 2511)", match: [/qwen_image_edit_2511/, /Qwen-Image-Edit-2511-Lightning/] },
	{ id: "video-5b", label: "Fast video (Wan 5B)", match: [/wan2\.2_ti2v_5B/, /wan2\.2_vae/] },
]);

function isWan5b(model) {
	return String(model ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b";
}

/** The choices' groups: only a job that names that model waits for one. */
const CHOICE_GROUPS = new Set(["edit-2511", "video-5b"]);

/**
 * The group a model file belongs to; "other" for anything no group names (fetched last).
 * The choices' patterns are tried first: qwen_image_edit_2511 also matches "image"'s /qwen_image/.
 */
export function groupForPath(path) {
	const p = String(path).replace(/^\.?\/+/, "");
	const hit = (g) => g.match.some((re) => re.test(p));
	return (MODEL_GROUPS.find((g) => CHOICE_GROUPS.has(g.id) && hit(g)) ?? MODEL_GROUPS.find(hit))?.id || "other";
}
const ALL_GROUPS = [...MODEL_GROUPS.map((g) => g.id).filter((id) => !CHOICE_GROUPS.has(id)), "other"];

/**
 * The groups a job needs before it can start. Kinds that can reach several
 * workflows (interview, compare, fleet_scene, anything new) wait for all of them.
 */
export function groupsForJob(kind, inputs = {}) {
	switch (kind) {
		case "upscale":
			return [];
		case "narrate":
			return inputs.refAudio ? ["voice"] : [];
		case "cutout":
			// The cutout needs no download: MediaPipe's segmenter is a face file
			// baked into the image, and a plain backdrop is keyed with no model (D18).
			return [];
		case "txt2img":
			return ["image"];
		case "image_edit":
			return /2511/.test(String(inputs.model ?? "")) ? ["image", "edit", "edit-2511"] : ["image", "edit"];
		case "fleet_still": {
			// An account's editor_generate_image / editor_compose_image. The nudity
			// gate and the face and body checks are in the image, not downloaded.
			if (inputs.stillTool === "editor_compose_image") {
				return /2511/.test(String(inputs.stillArgs?.editModel ?? "")) ? ["image", "edit", "edit-2511"] : ["image", "edit"];
			}
			return ["image"];
		}
		case "product_mesh":
		case "trellis":
			// "edit": a photo with a busy background is redrawn on a plain backdrop first (D18).
			return ["image", "edit", "mesh"];
		case "fleet_scene":
			return isWan5b(inputs.sceneArgs?.videoModel ?? inputs.args?.videoModel) ? [...ALL_GROUPS, "video-5b"] : ALL_GROUPS;
		case "i2v":
		case "scene":
			return isWan5b(inputs.model) ? ["image", "video", "video-5b"] : ["image", "video", "t2v"];
		case "talk":
		case "lip_sync":
			return ["image", "video", "talking", "voice"];
		default:
			return ALL_GROUPS;
	}
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

/** The downloader's status, or null on an image that downloads nothing. */
export function downloadStatus(dir) {
	const status = readJson(join(dir, ".status.json"));
	if (!status || typeof status !== "object") return null;
	return status;
}

/** Which of these groups are still missing on the disk. */
export function missingGroups(dir, groups) {
	const status = downloadStatus(dir);
	if (!status) return [];
	if (status.state === "done") return [];
	const done = status.groups || {};
	return groups.filter((g) => done[g] !== "done");
}

/** Put these groups at the front of the downloader's queue (kept with any earlier asks). */
export function requestGroups(dir, groups) {
	if (!groups.length) return;
	const path = join(dir, ".wanted.json");
	const now = readJson(path)?.groups || [];
	const next = [...groups, ...now.filter((g) => !groups.includes(g))];
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, JSON.stringify({ groups: next, at: new Date().toISOString() }));
	renameSync(tmp, path);
}

/** A short line for the job's progress while it waits. */
export function waitingPhase(status, missing) {
	const labels = missing.map((id) => MODEL_GROUPS.find((g) => g.id === id)?.label || id);
	const gb = (n) => (Number(n || 0) / 1e9).toFixed(0);
	const total = status?.totalBytes ? ` (${gb(status.doneBytes)} of ${gb(status.totalBytes)} GB on this machine)` : "";
	return `Downloading models for ${labels.join(", ")}${total}`;
}

/**
 * Wait until the groups a job needs are on the disk. Calls onProgress with a
 * phase line while it waits; throws when the downloader reports an error that
 * covers these groups.
 * @param {string} dir
 * @param {string[]} groups
 * @param {{ onProgress?: (phase: string, status?: any) => void, sleep?: (ms: number) => Promise<unknown>, pollMs?: number, timeoutMs?: number, now?: () => number }} [options]
 */
export async function waitForModels(dir, groups, { onProgress = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 3000, timeoutMs = 6 * 3600_000, now = Date.now } = {}) {
	if (!existsSync(join(dir, ".status.json"))) return;
	const started = now();
	let asked = false;
	for (;;) {
		const missing = missingGroups(dir, groups);
		if (!missing.length) return;
		if (!asked) {
			requestGroups(dir, missing);
			asked = true;
		}
		const status = downloadStatus(dir);
		if (status?.state === "error") throw new Error(`The model download stopped: ${status.error || "unknown error"}. Open the panel for details.`);
		onProgress(waitingPhase(status, missing), status);
		if (now() - started > timeoutMs) throw new Error("The models this job needs did not finish downloading in 6 hours.");
		await sleep(pollMs);
	}
}

/**
 * While a job runs, ask the downloader to wait: it and the job's model loads share
 * the instance's disk link (a first image took 377 s beside the download, 135 s
 * without). Call only once the job's own models are in, or the job waits on a
 * download that waits on it. Returns the release; a no-op when nothing downloads.
 * @param {string} dir
 * @param {string} jobId
 * @param {{ refreshMs?: number }} [options]
 */
export function holdDownload(dir, jobId, { refreshMs = 15_000 } = {}) {
	const status = downloadStatus(dir);
	if (!status || status.state === "done") return () => {};
	const path = join(dir, ".busy.json");
	const write = () => {
		try {
			const tmp = `${path}.tmp`;
			writeFileSync(tmp, JSON.stringify({ jobId, at: new Date().toISOString() }));
			renameSync(tmp, path);
		} catch {}
	};
	write();
	const timer = setInterval(write, refreshMs);
	timer.unref?.();
	return () => {
		clearInterval(timer);
		try {
			rmSync(path, { force: true });
		} catch {}
	};
}
