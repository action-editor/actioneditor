/**
 * Pull worker JS (workers/ai-image-video) + locked workflows from the app when runtimeRev changes.
 * Writes onto /app (same paths the image uses) and exits 75 so boot.mjs relaunches.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const RELOAD_EXIT = 75;

const ONSTART = process.env.WORKER_ONSTART_FILE || "/root/onstart.sh";

const STAMP =
	process.env.WORKER_RUNTIME_REV_FILE || "/var/lib/openreel/worker-runtime.rev";

function sha256Text(s) {
	return createHash("sha256").update(s, "utf8").digest("hex");
}

export function isAllowedWorkerRuntimePath(raw) {
	const n = String(raw ?? "")
		.replace(/\\/g, "/")
		.replace(/^\/+/, "");
	if (!n || n.includes("..") || n.includes("\0")) return false;
	return (
		/^src\/[A-Za-z0-9._-]+\.mjs$/.test(n) ||
		/^comfy\/workflows\/[A-Za-z0-9._-]+\.json$/.test(n) ||
		/^comfy\/custom_nodes\/openreel_locked\/[A-Za-z0-9._-]+\.py$/.test(n) ||
		/^comfy\/custom_nodes\/0_openreel_compat\/[A-Za-z0-9._-]+\.py$/.test(n) ||
		/^scripts\/(face-box|mouth-state|subject-matte|tts-synth|tts-visemes|set-cuboid|object-bake|translate-script)\.py$/.test(n) ||
		// Boot-time shell: the weight loader, the Vulkan stage and the Clore
		// onstart. A fix to any of these reaches a live box without a re-rent.
		/^scripts\/(load-after-boot|stage-nvidia-gl|clore-onstart)\.sh$/.test(n) ||
		// What the loader runs, so a download fix reaches a rented box too.
		n === "scripts/fetch-models.mjs"
	);
}

export function localRuntimeRev() {
	try {
		return readFileSync(STAMP, "utf8").trim();
	} catch {
		return "";
	}
}

export function runtimePackCanApply(opts = {}) {
	if (opts.livestreamLive) return false;
	if (opts.comfyBusy) return false;
	// A doomed first-boot retry loop (apt lock, incomplete clone) used to
	// pin running=true for ~25 minutes and block the pack that heals it.
	// A clean in-progress install still blocks so we do not kill a real run.
	if (opts.comfyInstallRunning && !opts.comfyInstallFailed) return false;
	if ((opts.chromeJobs ?? 0) > 0) return false;
	if ((opts.comfyJobs ?? 0) > 0) return false;
	return true;
}

function imageRoot() {
	return process.env.WORKER_IMAGE_ROOT || "/app";
}

export function applyRuntimePackFiles(files, root = imageRoot()) {
	if (!Array.isArray(files) || files.length === 0) {
		throw new Error("runtime pack has no files");
	}
	const accepted = [];
	for (const f of files) {
		if (!isAllowedWorkerRuntimePath(f.path)) {
			console.warn(`[runtime-pack] skip path not allowed on this image: ${f.path}`);
			continue;
		}
		if (sha256Text(f.content) !== f.sha256) {
			throw new Error(`sha256 mismatch: ${f.path}`);
		}
		accepted.push(f);
	}
	if (accepted.length === 0) {
		throw new Error("runtime pack has no allowed files");
	}
	for (const f of accepted) {
		const dest = join(root, f.path);
		mkdirSync(dirname(dest), { recursive: true });
		writeFileSync(dest, f.content, "utf8");
		if (f.path.endsWith(".sh")) {
			chmodSync(dest, 0o755);
			// Clore runs /root/onstart.sh, a build-time copy of this script.
			if (f.path === "scripts/clore-onstart.sh" && existsSync(ONSTART)) {
				writeFileSync(ONSTART, f.content, "utf8");
				chmodSync(ONSTART, 0o755);
			}
		}
	}
}

export async function fetchRuntimePack(opts) {
	const base = String(opts.appBaseUrl ?? "").replace(/\/$/, "");
	if (!base) throw new Error("WORKER_APP_BASE_URL missing");
	const instanceId = opts.instanceId ? `?instanceId=${encodeURIComponent(opts.instanceId)}` : "";
	const res = await fetch(`${base}/api/worker/runtime${instanceId}`, {
		headers: { Authorization: `Bearer ${opts.controlToken}` },
		signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
	});
	if (!res.ok) throw new Error(`/api/worker/runtime ${res.status}`);
	return res.json();
}

export async function maybeApplyRuntimePack(opts) {
	const wanted = typeof opts.wantedRev === "string" ? opts.wantedRev.trim() : "";
	if (!wanted || wanted === localRuntimeRev()) return false;
	if (!runtimePackCanApply(opts)) return false;
	const pack = await fetchRuntimePack(opts);
	if (!pack?.rev || pack.rev !== wanted) {
		throw new Error(
			`runtime pack rev ${pack?.rev ?? "missing"} != wanted ${wanted}`,
		);
	}
	applyRuntimePackFiles(pack.files, opts.imageRoot ?? imageRoot());
	mkdirSync(dirname(STAMP), { recursive: true });
	writeFileSync(STAMP, `${pack.rev}\n`, "utf8");
	console.log(`[runtime-pack] applied ${pack.rev} (${pack.files.length} files)`);
	if (typeof opts.onApplied === "function") {
		await opts.onApplied(pack.rev);
	} else if (process.env.WORKER_BOOT === "1") {
		process.exit(RELOAD_EXIT);
	}
	return true;
}
