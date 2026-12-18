/**
 * Filesystem completeness for first-boot bundles. Used to gate Comfy jobs
 * without starting ComfyUI — Chrome stays up while 14B files are still arriving.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BUNDLE_FEATURE, bundleEntries, firstBootFiles } from "./stack-plan.mjs";

// Unset in the desktop app's CommonJS bundle (stage 7 host): ROOT is "" there.
const ROOT = import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "";

export function modelsRoot() {
	return (
		process.env.COMFY_MODELS_DIR ||
		join(process.env.COMFY_DIR || join(ROOT, "comfy", "ComfyUI"), "models")
	);
}

function matchDest(entry) {
	if (!entry.destFolder || !Array.isArray(entry.match) || entry.match.length === 0) {
		return null;
	}
	const folder = join(modelsRoot(), entry.destFolder);
	if (!existsSync(folder)) return null;
	const needles = entry.match.map((s) => String(s).toLowerCase());
	for (const name of readdirSync(folder)) {
		const p = join(folder, name);
		try {
			if (!statSync(p).isFile()) continue;
		} catch {
			continue;
		}
		const lower = name.toLowerCase();
		if (needles.every((n) => lower.includes(n))) return p;
	}
	return null;
}

export function destOf(entry) {
	if (entry.absPath) return entry.absPath;
	if (entry.destFolder && entry.destName) {
		return join(modelsRoot(), entry.destFolder, entry.destName);
	}
	return matchDest(entry);
}

function dirSize(root) {
	let total = 0;
	for (const name of readdirSync(root, { withFileTypes: true })) {
		const p = join(root, name.name);
		if (name.isDirectory()) total += dirSize(p);
		else total += statSync(p).size;
	}
	return total;
}

function findNamed(root, name) {
	if (!existsSync(root)) return null;
	for (const ent of readdirSync(root, { withFileTypes: true })) {
		const p = join(root, ent.name);
		if (ent.isDirectory()) {
			const hit = findNamed(p, name);
			if (hit) return hit;
			continue;
		}
		if (ent.name !== name) continue;
		// HF hub snapshots are symlinks into blobs; Dirent.isFile() is false.
		try {
			if (statSync(p).isFile()) return p;
		} catch {
			// dangling link
		}
	}
	return null;
}

function pathComplete(dest, minBytes) {
	if (!dest) return false;
	if (existsSync(`${dest}.aria2`)) return false;
	if (!existsSync(dest)) return false;
	const info = statSync(dest);
	const min = minBytes ?? 1;
	const size = info.isDirectory() ? dirSize(dest) : info.size;
	return size >= min;
}

/**
 * Files an entry replaced that are still on the box, matched by path and the
 * old file's exact size. An image baked before the swap keeps them. One at the
 * new file's own path makes the entry incomplete (entryComplete). A retired
 * folder (`dir: true`, a diffusers snapshot) matches on the exact total size
 * of everything inside it.
 */
export function retiredFilesPresent(entry) {
	const out = [];
	for (const r of entry?.retires ?? []) {
		const path = retiredPath(r);
		try {
			const info = statSync(path);
			if (r.dir) {
				if (info.isDirectory() && dirSize(path) === r.bytes) out.push(path);
			} else if (info.isFile() && info.size === r.bytes) out.push(path);
		} catch {
			// not there
		}
	}
	return out;
}

/** A retired path is absolute, or relative to the Comfy models root. */
function retiredPath(r) {
	return isAbsolute(r.path) ? r.path : join(modelsRoot(), r.path);
}

/** True when `path` is a file some first-boot entry has retired. */
export function isRetiredFile(path) {
	return firstBootFiles().some((e) =>
		(e.retires ?? []).some((r) => retiredPath(r) === path) &&
		retiredFilesPresent(e).includes(path),
	);
}

/** A file that ships in the worker tree (`localFile`, relative to workers/ai-image-video/), when this image has it. */
export function localSourceOf(entry) {
	if (!entry?.localFile) return null;
	const p = join(ROOT, entry.localFile);
	return existsSync(p) ? p : null;
}

export function entryComplete(entry) {
	// Shipped in the tree: the dest must be that file, not whatever an older image left there.
	const local = localSourceOf(entry);
	if (local) {
		const dest = destOf(entry);
		try {
			return Boolean(dest) && statSync(dest).size === statSync(local).size;
		} catch {
			return false;
		}
	}
	if (entry.absDir && entry.matchFile) {
		return Boolean(findNamed(entry.absDir, entry.matchFile));
	}
	const dest = destOf(entry);
	// A retired file at the new file's own path (flux2-vae) is not the new file.
	if (dest && retiredFilesPresent(entry).includes(dest)) return false;
	if (pathComplete(dest, entry.minBytes)) return true;
	// Named dest missing, but the box already has a matching file (manual pull).
	if (entry.destName && entry.match) {
		return pathComplete(matchDest(entry), entry.minBytes);
	}
	return false;
}

/** Compose defaults to FLUX.2 klein 4B (2026-11-16 A/B: holds the body better
 * than Edit 2511 at 8 s a still), and every internal pipeline stays on it. Since
 * 2026-12-07 a caller may ask for Qwen Image Edit 2511 (`editModel`). */
export const COMPOSE_BUNDLE = "flux2-klein";
export const QWEN_EDIT_2511_BUNDLE = "qwen-image-edit";
export const WAN_5B_BUNDLE = "wan-ti2v-5b";

/** `editModel` names: "klein" (default) or "qwen-edit-2511" (any spelling with 2511). */
export function isQwenEdit2511(model) {
	return /2511/.test(String(model ?? ""));
}

/** `videoModel` names: "wan-14b" (default) or "wan-5b". */
export function isWan5bModel(model) {
	return String(model ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b";
}

export function composeBundleId(model) {
	return isQwenEdit2511(model) ? QWEN_EDIT_2511_BUNDLE : COMPOSE_BUNDLE;
}

export function composeWorkflowName(model) {
	return isQwenEdit2511(model) ? "qwen_image_edit_2511" : "flux2_klein_edit";
}

export function bundleReady(bundleId) {
	const rows = bundleEntries(bundleId).filter((e) => e.phase === "first-boot");
	if (rows.length === 0) return false;
	return rows.every((e) => entryComplete(e));
}

function sceneBackend(args = {}) {
	return String(args.backend ?? "").trim().toLowerCase();
}

function sceneSkipsWan(args = {}) {
	const videoUrl = typeof args.videoUrl === "string" ? args.videoUrl.trim() : "";
	if (videoUrl && /^https?:\/\//i.test(videoUrl)) return true;
	const prompt = String(args.motionPrompt ?? args.prompt ?? "").trim();
	const closeUp = args.closeUp === true;
	if (closeUp && !prompt) return true;
	if (closeUp && /^(still|hold|no motion)$/i.test(prompt)) return true;
	return false;
}

function sceneHasSpeech(args = {}) {
	if (typeof args.script === "string" && args.script.trim()) return true;
	if (!Array.isArray(args.cast)) return false;
	return args.cast.some(
		(c) =>
			Array.isArray(c?.lines) && c.lines.some((l) => String(l ?? "").trim()),
	);
}

/** Closed bundles a Comfy job must have on disk before we leave Chrome. */
/**
 * Free space at the models root, and what each incomplete bundle still needs.
 *
 * `bundleReady` treats a bundle as closed, so a pull that runs out of disk
 * invalidates the whole bundle rather than degrading to a smaller one. That
 * makes free space a precondition to check *before* starting a download, not a
 * failure to recover from after. `minBytes` is a per-file floor, so the totals
 * here are lower bounds — treat them as "at least this much", not a quota.
 *
 * @typedef {{ entries: number, knownBytes: number, unsized: number }} BundleNeed
 * @typedef {{
 *   root: string,
 *   error?: string,
 *   freeBytes?: number | null,
 *   totalBytes?: number | null,
 *   needBytes?: Record<string, BundleNeed>,
 * }} ModelsDiskStat `error` and the measurements are mutually exclusive: a
 *   statfs failure returns the root it tried and nothing else, so a caller has
 *   to check before reading the numbers.
 * @returns {Promise<ModelsDiskStat>}
 */
export async function modelsDiskStat() {
	const root = modelsRoot();
	let freeBytes = null;
	let totalBytes = null;
	try {
		const fs = await statfs(root);
		freeBytes = Number(fs.bavail) * Number(fs.bsize);
		totalBytes = Number(fs.blocks) * Number(fs.bsize);
	} catch (e) {
		return { root, error: String(e?.message ?? e) };
	}
	/** @type {Record<string, BundleNeed>} */
	const needBytes = {};
	for (const id of Object.keys(BUNDLE_FEATURE)) {
		const missing = bundleEntries(id).filter((e) => !entryComplete(e));
		if (missing.length === 0) continue;
		// Not every entry declares minBytes — some are matched by filename with no
		// size floor at all. Summing those to 0 would report "incomplete, needs
		// nothing", which reads as complete. Keep the count of unsized entries so
		// a zero byte total is obviously a gap in what we know, not a green light.
		needBytes[id] = {
			entries: missing.length,
			knownBytes: missing.reduce((n, e) => n + (Number(e.minBytes) || 0), 0),
			unsized: missing.filter((e) => !(Number(e.minBytes) > 0)).length,
		};
	}
	return { root, freeBytes, totalBytes, needBytes };
}

export function bundlesForComfyJob(job) {
	const tool = job?.tool;
	const args = job?.args ?? {};
	if (
		tool === "media_understand" ||
		tool === "queue_qc_render" ||
		tool === "source_index_vision" ||
		tool === "source_index_moments" ||
		tool === "source_index_segments" ||
		tool === "source_search_vision" ||
		tool === "source_index_speakers" ||
		tool === "source_embed_cards"
	) {
		return [];
	}
	if (tool === "editor_generate_mesh") return ["trellis"];
	if (tool === "editor_generate_product_mesh") {
		const out = ["trellis"];
		if (args.clearGlass === true) out.push(composeBundleId());
		return out;
	}
	if (tool === "editor_compose_image") {
		// 2511 draws the picture; klein still extends a frame (outpaint) when asked.
		if (isQwenEdit2511(args.editModel)) return args.extendFrame ? [QWEN_EDIT_2511_BUNDLE, COMPOSE_BUNDLE] : [QWEN_EDIT_2511_BUNDLE];
		return [composeBundleId()];
	}
	if (tool === "editor_upscale_video") return [];
	if (tool === "editor_interview") {
		// Silent shots on I2V, every spoken line on S2V (the only lip-sync).
		return ["qwen-image", composeBundleId(), "wan-i2v-14b", "wan-s2v-14b"];
	}
	if (tool === "editor_animate_scene" || tool === "editor_animate_image") {
		// Every speaking scene is S2V, motion and lip-sync in one pass, whatever
		// backend was asked (MuseTalk removed 2026-12-03).
		if (sceneHasSpeech(args)) return ["wan-s2v-14b"];
		if (isWan5bModel(args.videoModel) && !sceneSkipsWan(args)) return [WAN_5B_BUNDLE];
		if (sceneBackend(args) === "t2v") return ["wan-t2v-14b"];
		return sceneSkipsWan(args) ? [] : ["wan-i2v-14b"];
	}
	return ["qwen-image"];
}

/** Which closed bundle a Comfy mcp_job needs before we may leave Chrome. */
export function bundleForComfyJob(job) {
	return bundlesForComfyJob(job)[0] ?? null;
}

export function firstBootRowCount() {
	return firstBootFiles().length;
}
