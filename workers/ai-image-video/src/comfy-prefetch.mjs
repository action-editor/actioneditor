/**
 * Background first-boot weight pull. Starts at worker boot, never starts
 * ComfyUI, never blocks Chrome. 14B pairs can take hours; /readyz stays
 * Chrome-ready the whole time. Features stay disabled until their closed
 * bundle is on disk.
 */

import { spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "./config.mjs";
import { comfyEnabled } from "./comfy-runtime.mjs";
import { comfyCodeReady, llmOnlyBox } from "./comfy-install.mjs";
import { bundleReady, retiredFilesPresent } from "./comfy-bundle-status.mjs";
import {
	BUNDLE_FEATURE,
	bundleEntries,
	FIRST_BOOT_BACKGROUND_ORDER,
} from "./stack-plan.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FETCH = join(ROOT, "scripts", "fetch-comfy-weights.mjs");

const state = {
	started: false,
	running: false,
	current: null,
	done: [],
	failed: [],
	queued: [],
	startedAt: null,
	finishedAt: null,
};

const extraQueue = [];
let child = null;
let stopRequested = false;
let preemptRequested = false;
let loopPromise = null;

const PREEMPTABLE_EXTRAS = new Set(["qwen38-27b", "qwen3vl-8b"]);

export function backgroundOrder() {
	let order = [...FIRST_BOOT_BACKGROUND_ORDER];
	if (comfyEnabled()) {
		order = order.filter((id) => id !== "qwen3vl-8b" && id !== "qwen38-27b");
	}
	return order;
}

function bundleStates() {
	const out = {};
	for (const id of backgroundOrder()) {
		if (state.current === id) out[id] = "downloading";
		else if (state.done.includes(id) || bundleReady(id)) out[id] = "ready";
		else if (state.failed.includes(id)) out[id] = "failed";
		else if (state.running) out[id] = "queued";
		else out[id] = "pending";
	}
	return out;
}

export function getComfyPrefetchStatus() {
	return {
		running: state.running,
		current: state.current,
		done: [...state.done],
		failed: [...state.failed],
		queued: [...state.queued, ...extraQueue],
		order: backgroundOrder(),
		bundles: bundleStates(),
		startedAt: state.startedAt,
		finishedAt: state.finishedAt,
	};
}

function prefetchEnabled() {
	if (llmOnlyBox()) return false;
	if (process.env.COMFY_PREFETCH === "0" || process.env.COMFY_PREFETCH === "false") {
		return false;
	}
	return comfyEnabled() && comfyCodeReady();
}

/**
 * Loaders a dead controller left behind, and everything under them. A runtime
 * pack exits the controller with 75 while its fetch keeps running with parent
 * 1, and fetch-comfy-weights has no lock, so the next controller would pull the
 * same files beside it. Killing a fetch also leaves its spawnSync aria2c at
 * parent 1. A loader with a live parent is left alone.
 */
export function orphanPrefetchPids(procs) {
	const isLoader = (cmd) =>
		cmd.includes("fetch-comfy-weights.mjs") ||
		(/(^|\/)aria2c\s/.test(cmd) && cmd.includes("ComfyUI/models"));
	const out = new Set(
		procs.filter((p) => p.ppid === 1 && isLoader(p.cmd)).map((p) => p.pid),
	);
	for (let grew = true; grew; ) {
		grew = false;
		for (const p of procs) {
			if (out.has(p.ppid) && !out.has(p.pid)) {
				out.add(p.pid);
				grew = true;
			}
		}
	}
	return [...out];
}

function listProcs() {
	const procs = [];
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		try {
			// comm can hold spaces and parens; ppid is second after the last ")".
			const stat = readFileSync(`/proc/${name}/stat`, "utf8");
			const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
			const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ");
			procs.push({ pid: Number(name), ppid, cmd });
		} catch {
			// exited while listing
		}
	}
	return procs;
}

function signalAll(pids, signal) {
	for (const pid of pids) {
		try {
			process.kill(pid, signal);
		} catch {
			// gone
		}
	}
}

/** TERM lets aria2c save its control file, so the next fetch resumes (-c). */
async function stopOrphanFetches() {
	let pids;
	try {
		pids = orphanPrefetchPids(listProcs());
	} catch {
		return; // no /proc
	}
	if (pids.length === 0) return;
	console.warn(`[comfy-prefetch] stopping leftover loaders ${pids.join(" ")}`);
	signalAll(pids, "SIGTERM");
	const alive = () => {
		const live = new Set(listProcs().map((p) => p.pid));
		return pids.filter((pid) => live.has(pid));
	};
	for (let i = 0; i < 20 && alive().length > 0; i++) {
		await new Promise((r) => setTimeout(r, 250));
	}
	signalAll(alive(), "SIGKILL");
}

function runBundle(bundleId) {
	return new Promise((resolve, reject) => {
		const args = [FETCH, `--bundle=${bundleId}`, "--no-compile"];
		console.log(`[comfy-prefetch] start ${bundleId}`);
		child = spawn(process.execPath, args, {
			stdio: "inherit",
			env: process.env,
		});
		child.on("error", (e) => {
			child = null;
			reject(e);
		});
		child.on("exit", (code, signal) => {
			child = null;
			if (stopRequested || preemptRequested) {
				const preempted = preemptRequested && !stopRequested;
				preemptRequested = false;
				resolve({ skipped: true, preempted });
				return;
			}
			if (code === 0) resolve({ ok: true });
			else reject(new Error(`${bundleId} fetch exited ${code ?? signal}`));
		});
	});
}

async function postProbe(feature, status, detail) {
	if (!config.appBaseUrl || !config.controlToken || !config.instanceId) {
		return;
	}
	try {
		await fetch(`${config.appBaseUrl}/api/fleet/probe`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${config.controlToken}`,
			},
			body: JSON.stringify({
				instanceId: config.instanceId,
				probeId: `prefetch-${config.instanceId}`,
				feature,
				status,
				detail,
			}),
		});
	} catch (e) {
		console.warn(`[comfy-prefetch] probe ${feature} failed:`, e?.message ?? e);
	}
}

async function postBundleFeature(bundleId, status) {
	const feature = BUNDLE_FEATURE[bundleId];
	if (!feature) return;
	await postProbe(feature, status, { source: "prefetch", bundle: bundleId });
}

export async function postPrefetchSnapshot() {
	const snap = getComfyPrefetchStatus();
	const status = snap.running
		? "unknown"
		: snap.failed.length > 0
			? "degraded"
			: snap.done.length > 0
				? "pass"
				: "unknown";
	await postProbe("comfy_prefetch", status, snap);
}

/**
 * Delete files a bundle's rows have retired (a replaced model, a license swap).
 * fetch-comfy-weights does this before it downloads, but a bundle that reads
 * complete never reaches it, so the old files would stay on the box for good.
 */
export function removeRetiredFiles(bundleId) {
	const removed = [];
	for (const entry of bundleEntries(bundleId)) {
		for (const path of retiredFilesPresent(entry)) {
			try {
				rmSync(path, { recursive: true });
				removed.push(path);
				console.log(`[comfy-prefetch] ${bundleId}: removed retired ${path}`);
			} catch (e) {
				console.warn(`[comfy-prefetch] ${bundleId}: could not remove ${path}:`, e?.message ?? e);
			}
		}
	}
	return removed;
}

async function pullOne(bundleId) {
	removeRetiredFiles(bundleId);
	if (bundleReady(bundleId)) {
		console.log(`[comfy-prefetch] ${bundleId}: already on disk`);
		if (!state.done.includes(bundleId)) state.done.push(bundleId);
		state.failed = state.failed.filter((id) => id !== bundleId);
		await postBundleFeature(bundleId, "pass");
		await postPrefetchSnapshot();
		return;
	}
	state.current = bundleId;
	state.queued = state.queued.filter((id) => id !== bundleId);
	await postBundleFeature(bundleId, "unknown");
	await postPrefetchSnapshot();
	try {
		await stopOrphanFetches();
		const result = await runBundle(bundleId);
		if (result?.skipped) {
			if (
				result.preempted &&
				!bundleReady(bundleId) &&
				!extraQueue.includes(bundleId) &&
				!state.done.includes(bundleId)
			) {
				extraQueue.push(bundleId);
			}
			return;
		}
		if (stopRequested) return;
		if (!state.done.includes(bundleId)) state.done.push(bundleId);
		state.failed = state.failed.filter((id) => id !== bundleId);
		await postBundleFeature(bundleId, "pass");
	} catch (e) {
		console.warn(`[comfy-prefetch] ${bundleId} failed:`, e?.message ?? e);
		if (!state.failed.includes(bundleId)) state.failed.push(bundleId);
		await postBundleFeature(bundleId, "fail");
	} finally {
		state.current = null;
		await postPrefetchSnapshot();
	}
}

function takeQueued() {
	const extras = extraQueue.splice(0);
	const seen = new Set();
	const out = [];
	for (const id of extras) {
		if (seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return out;
}

async function drainExtras() {
	while (!stopRequested) {
		const more = takeQueued();
		if (more.length === 0) break;
		state.queued = more.filter((id) => !bundleReady(id));
		for (const bundleId of more) {
			if (stopRequested) break;
			await pullOne(bundleId);
		}
	}
}

async function loop() {
	state.running = true;
	state.startedAt = state.startedAt ?? new Date().toISOString();
	state.finishedAt = null;
	await postPrefetchSnapshot();
	// Extras (Qwen) before Wan. A mid-loop
	// requestPrefetch also jumps the line between first-boot items.
	await drainExtras();
	if (prefetchEnabled()) {
		state.queued = backgroundOrder().filter(
			(id) => !bundleReady(id) && !state.done.includes(id),
		);
		await postPrefetchSnapshot();
		for (const bundleId of backgroundOrder()) {
			if (stopRequested || llmOnlyBox()) break;
			await drainExtras();
			await pullOne(bundleId);
		}
	}
	await drainExtras();
	state.current = null;
	state.running = false;
	state.queued = [];
	state.finishedAt = new Date().toISOString();
	await postPrefetchSnapshot();
	console.log("[comfy-prefetch] idle", {
		done: state.done,
		failed: state.failed,
	});
}

function ensureLoop() {
	if (loopPromise) return;
	loopPromise = loop()
		.catch((e) => {
			console.warn("[comfy-prefetch] loop failed:", e?.message ?? e);
			state.running = false;
			state.current = null;
		})
		.finally(() => {
			loopPromise = null;
		});
}

/**
 * Fire-and-forget. Safe to call twice. Does not start ComfyUI.
 * Do not latch `started` on a skip — first-boot install can fail, then the
 * stamp appears later, and this has to actually start.
 */
export function startComfyPrefetch() {
	if (loopPromise || state.running) return getComfyPrefetchStatus();
	if (!prefetchEnabled()) {
		console.log("[comfy-prefetch] skipped (COMFY_PREFETCH=0 or Comfy code not on disk yet)");
		return getComfyPrefetchStatus();
	}
	state.started = true;
	console.log("[comfy-prefetch] Chrome stays up; pulling first-boot bundles in the background");
	ensureLoop();
	return getComfyPrefetchStatus();
}

/** Queue a closed bundle (retry, or Qwen). Starts the
 * prefetch loop even when Comfy code is not on disk yet so extras like
 * qwen38-27b can land before first-boot weights. Does not start Comfy. */
export function requestPrefetch(bundleId) {
	const id = String(bundleId ?? "").trim();
	if (!id || !BUNDLE_FEATURE[id]) {
		return { ok: false, error: `unknown bundle: ${bundleId}`, ...getComfyPrefetchStatus() };
	}
	if (bundleReady(id)) {
		if (!state.done.includes(id)) state.done.push(id);
		state.failed = state.failed.filter((x) => x !== id);
		void postBundleFeature(id, "pass");
		return { ok: true, alreadyReady: true, ...getComfyPrefetchStatus() };
	}
	if (state.current === id || extraQueue.includes(id) || state.queued.includes(id)) {
		return { ok: true, alreadyQueued: true, ...getComfyPrefetchStatus() };
	}
	extraQueue.push(id);
	state.started = true;
	if (!state.running) ensureLoop();
	return { ok: true, queued: id, ...getComfyPrefetchStatus() };
}

/** Jump a product bundle (Wan, Qwen-Image, …) ahead of idle extras like Qwen 3.8. */
export function prioritizePrefetch(bundleId) {
	const queued = requestPrefetch(bundleId);
	const id = String(bundleId ?? "").trim();
	const idx = extraQueue.lastIndexOf(id);
	if (idx > 0) {
		extraQueue.splice(idx, 1);
		extraQueue.unshift(id);
	}
	if (
		state.current &&
		state.current !== id &&
		PREEMPTABLE_EXTRAS.has(state.current) &&
		child &&
		child.exitCode == null
	) {
		console.warn(`[comfy-prefetch] preempt ${state.current} so ${id} can run`);
		preemptRequested = true;
		try {
			child.kill("SIGTERM");
		} catch {
			preemptRequested = false;
		}
	}
	return queued;
}

export function stopComfyPrefetch() {
	stopRequested = true;
	if (child && child.exitCode == null) {
		try {
			child.kill("SIGTERM");
		} catch {
			// gone
		}
	}
}
