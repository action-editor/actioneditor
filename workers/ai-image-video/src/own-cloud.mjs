/**
 * Switches for a browser-editor box a user runs on their own RunPod pod,
 * Hugging Face Space or Modal app. Every switch is off unless its env is set,
 * so Clore and Salad boxes behave exactly as before.
 *
 * - WORKER_CPU_EDITOR=1: a box without a GPU (free HF Space, Modal CPU) is
 *   ready once the GPU gate says "not-applicable" (WORKER_GPU=0). Pair it with
 *   WORKER_LLM_TIER=gemma270m so the app treats it as box_chrome_light.
 * - WORKER_IDLE_EXIT_MS: after this long with no Chrome page, Chrome job or
 *   Comfy work, run WORKER_IDLE_EXIT_CMD (a RunPod pod asks /api/worker/own-cloud-idle) and
 *   exit 0, which boot.mjs does not relaunch.
 * - OWN_CLOUD_HOST (set by the Space/Modal image): the host does not start the
 *   container again after an exit, so a wedged browser is recovered in place
 *   (exitRestartsBox).
 */

import { spawnSync } from "node:child_process";

/** @typedef {Record<string, string | undefined>} Env */

/** @param {Env} [env] */
export function cpuEditorEnabled(env = process.env) {
	return String(env.WORKER_CPU_EDITOR ?? "").trim() === "1";
}

/**
 * The GPU half of browser-editor readiness.
 * @param {string} gateStatus
 * @param {Env} [env]
 */
export function editorGpuPass(gateStatus, env = process.env) {
	if (gateStatus === "pass") return true;
	return cpuEditorEnabled(env) && gateStatus === "not-applicable";
}

/**
 * Whether exiting brings up a fresh container. Salad and our rented boxes do
 * that. A person's own Space does not: it shows "Runtime error" and stays down
 * until its owner restarts it (2026-12-23), so the watchdog there closes
 * Chrome and carries on instead of exiting.
 * @param {Env} [env]
 */
export function exitRestartsBox(env = process.env) {
	return String(env.OWN_CLOUD_HOST ?? "").trim() === "";
}

/**
 * 0 = never exit when idle (the default).
 * @param {Env} [env]
 */
export function idleExitMs(env = process.env) {
	const n = Number(env.WORKER_IDLE_EXIT_MS);
	return Number.isFinite(n) && n >= 60_000 ? Math.floor(n) : 0;
}

/**
 * Track when the box last did something; say when it has been idle long enough.
 * @param {{ busy: boolean, now: number, state: { lastBusyAt: number }, limitMs: number }} input
 */
export function idleExitDue({ busy, now, state, limitMs }) {
	if (busy || !state.lastBusyAt) {
		state.lastBusyAt = now;
		return false;
	}
	if (limitMs <= 0) return false;
	return now - state.lastBusyAt >= limitMs;
}

/**
 * Run the host's stop command (best effort), then the caller exits 0.
 * @param {Env} [env]
 */
export function runIdleExitCmd(env = process.env) {
	const cmd = String(env.WORKER_IDLE_EXIT_CMD ?? "").trim();
	if (!cmd) return { ran: false };
	const r = spawnSync("/bin/sh", ["-c", cmd], { stdio: "inherit", timeout: 60_000 });
	return { ran: true, status: r.status };
}
