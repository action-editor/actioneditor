/**
 * The after-boot weight loader (scripts/load-after-boot.sh) for the Clore
 * editor and vision families, run until it has loaded everything.
 *
 * The script used to run once per process: a transient mirror miss during
 * the first fetch left the box with no stamp and no second try, and the only
 * fix was a runtime-pack relaunch or a hand run over SSH. This loop retries
 * a failed run with backoff (60 s, 2 min, 5 min, then every 10 min) until
 * the script exits 0, then re-verifies the tier's files every 10 minutes and
 * runs again when one has gone missing (a cleared /opt/models, a tier
 * change the stamp does not match). One run at a time; a call during a run
 * queues one more. /readyz shows the state (`payload`).
 *
 * Nothing here imports config.mjs: the controller passes family and tier,
 * which is also what makes the loop testable with a fake spawn.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { browserEditorMissingFiles } from "./browser-editor-ready.mjs";

export const PAYLOAD_BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
export const PAYLOAD_VERIFY_MS = 10 * 60_000;

/** Delay before retry number `attempt` (1-based). The last step repeats. */
export function payloadBackoffMs(attempt) {
	const i = Math.max(0, Math.min(PAYLOAD_BACKOFF_MS.length, attempt) - 1);
	return PAYLOAD_BACKOFF_MS[i];
}

/** Whether a family loads weights after boot at all. */
export function familyLoadsPayload(family) {
	return family === "browser-editor" || family === "vision";
}

function initialState() {
	return {
		/** "n/a" | "idle" | "loading" | "retrying" | "ready" */
		state: "idle",
		family: null,
		tier: null,
		runs: 0,
		attempt: 0,
		lastCode: null,
		lastError: null,
		startedAt: null,
		finishedAt: null,
		nextRetryAt: null,
		missing: [],
	};
}

let status = initialState();
let child = null;
let rerun = false;
let retryTimer = null;
let verifyTimer = null;
/** The newest request. A queued or retried run always uses this, not the one it replaced. */
let latestOpts = null;
let deps = defaultDeps();

function defaultDeps() {
	return {
		spawn: (script, env) => spawn("bash", [script], { stdio: "inherit", env }),
		exists: existsSync,
		missingFiles: (root, target) => browserEditorMissingFiles(root, target),
		setTimeout: (fn, ms) => {
			const t = setTimeout(fn, ms);
			t.unref?.();
			return t;
		},
		clearTimeout,
		now: () => Date.now(),
		log: (...a) => console.log(...a),
		warn: (...a) => console.warn(...a),
	};
}

export function getImagePayloadStatus() {
	return { ...status, missing: [...status.missing], running: Boolean(child) };
}

export function resetImagePayloadForTests(overrides = {}) {
	if (retryTimer) deps.clearTimeout(retryTimer);
	if (verifyTimer) deps.clearTimeout(verifyTimer);
	retryTimer = null;
	verifyTimer = null;
	child = null;
	rerun = false;
	latestOpts = null;
	status = initialState();
	deps = { ...defaultDeps(), ...overrides };
}

function scriptPath(root) {
	return `${root}/scripts/load-after-boot.sh`;
}

function missingNow(opts) {
	if (opts.family !== "browser-editor") return [];
	try {
		return deps.missingFiles(opts.modelsRoot, { family: opts.family, tier: opts.tier });
	} catch {
		return [];
	}
}

function scheduleRetry() {
	if (retryTimer) deps.clearTimeout(retryTimer);
	const delay = payloadBackoffMs(status.attempt);
	status.state = "retrying";
	status.nextRetryAt = deps.now() + delay;
	deps.warn(`[payload] retry ${status.attempt} in ${Math.round(delay / 1000)} s`);
	retryTimer = deps.setTimeout(() => {
		retryTimer = null;
		status.nextRetryAt = null;
		run();
	}, delay);
}

function scheduleVerify(opts) {
	if (verifyTimer) deps.clearTimeout(verifyTimer);
	verifyTimer = deps.setTimeout(() => {
		verifyTimer = null;
		const missing = missingNow(opts);
		status.missing = missing;
		if (missing.length > 0) {
			deps.warn(`[payload] ${missing.length} file(s) missing after load; running again`, {
				first: missing[0],
			});
			run();
			return;
		}
		scheduleVerify(opts);
	}, PAYLOAD_VERIFY_MS);
}

function run() {
	const opts = latestOpts;
	if (!opts) return;
	if (child) {
		rerun = true;
		return;
	}
	const script = scriptPath(opts.root);
	if (!deps.exists(script)) {
		status.state = "retrying";
		status.lastError = `missing ${script}`;
		deps.warn(`[payload] missing ${script}`);
		status.attempt += 1;
		scheduleRetry();
		return;
	}
	status.runs += 1;
	status.state = "loading";
	status.startedAt = deps.now();
	status.finishedAt = null;
	status.nextRetryAt = null;
	deps.log("[payload] loading weights after boot", {
		family: opts.family,
		tier: opts.tier,
		run: status.runs,
	});
	const env = { ...opts.env, WORKER_IMAGE_FAMILY: opts.family };
	if (opts.tier) env.WORKER_LLM_TIER = opts.tier;
	let proc;
	try {
		proc = deps.spawn(script, env);
	} catch (e) {
		status.lastError = e?.message ?? String(e);
		status.attempt += 1;
		scheduleRetry();
		return;
	}
	child = proc;
	proc.on("error", (e) => {
		status.lastError = e?.message ?? String(e);
	});
	proc.on("exit", (code) => {
		child = null;
		status.lastCode = code;
		status.finishedAt = deps.now();
		if (rerun) {
			rerun = false;
			run();
			return;
		}
		if (code === 0) {
			status.attempt = 0;
			status.lastError = null;
			status.missing = missingNow(opts);
			if (status.missing.length > 0) {
				// The script stamped, yet a file is not there: treat it as a failure
				// so the backoff, not the 10 min verify, decides the next run.
				status.state = "retrying";
				status.lastError = `stamped with ${status.missing.length} file(s) missing`;
				status.attempt += 1;
				scheduleRetry();
				return;
			}
			status.state = "ready";
			deps.log("[payload] weights ready");
			scheduleVerify(opts);
			return;
		}
		status.attempt += 1;
		status.lastError = `load-after-boot exited ${code}`;
		deps.warn(`[payload] load-after-boot failed (${code})`);
		scheduleRetry();
	});
}

/**
 * Start (or re-run) the loader for this box. Returns the status after the
 * call. A family that does not load weights after boot is "n/a".
 *
 * @param {{ family: string | null, tier?: string | null, root?: string, modelsRoot?: string, env?: Record<string, string | undefined> }} input
 */
export function startImagePayload(input) {
	const family = input.family ?? null;
	if (!familyLoadsPayload(family)) {
		status.state = "n/a";
		status.family = family;
		return getImagePayloadStatus();
	}
	const opts = {
		family,
		tier: family === "browser-editor" ? (input.tier ?? null) : null,
		root: input.root ?? process.env.WORKER_IMAGE_ROOT ?? "/app",
		modelsRoot: input.modelsRoot ?? process.env.HF_MODELS_DIR ?? "/opt/models",
		env: input.env ?? process.env,
	};
	latestOpts = opts;
	status.family = opts.family;
	status.tier = opts.tier;
	if (retryTimer) {
		// A new request (a tier change) does not wait out the backoff.
		deps.clearTimeout(retryTimer);
		retryTimer = null;
		status.nextRetryAt = null;
	}
	if (verifyTimer) {
		deps.clearTimeout(verifyTimer);
		verifyTimer = null;
	}
	run();
	return getImagePayloadStatus();
}
