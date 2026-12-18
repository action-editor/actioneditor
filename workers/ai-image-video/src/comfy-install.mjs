/**
 * First-boot Comfy/Torch/Blender install. The GHA image stays lean (Playwright
 * + worker JS). Three CUDA venvs do not fit on a 2-core runner disk; the rented
 * GPU box has the overlay space. Never starts ComfyUI. Weight prefetch waits
 * until this stamp exists.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { config } from "./config.mjs";
import { comfyEnabled } from "./comfy-runtime.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STAMP =
	process.env.COMFY_INSTALL_STAMP || "/var/lib/openreel/comfy-install.ok";

/** Durable flag: this box runs Qwen 3.8 only. Comfy install and weight pulls skip. */
export const LLM_ONLY_FILE =
	process.env.WORKER_LLM_ONLY_FILE || "/var/lib/openreel/llm-only";

export function llmOnlyBox() {
	if (
		process.env.WORKER_LLM_ONLY === "1" ||
		process.env.WORKER_LLM_ONLY === "true"
	) {
		return true;
	}
	return existsSync(LLM_ONLY_FILE);
}

export function markLlmOnlyBox() {
	mkdirSync(dirname(LLM_ONLY_FILE), { recursive: true });
	writeFileSync(LLM_ONLY_FILE, `${new Date().toISOString()}\n`);
}

async function resolveLlmOnly() {
	if (llmOnlyBox()) return true;
	if (!config.appBaseUrl || !config.controlToken || !config.instanceId) return false;
	try {
		const res = await fetch(
			`${config.appBaseUrl}/api/worker/pending?instanceId=${encodeURIComponent(config.instanceId)}&gpuMode=idle&contexts=0`,
			{
				headers: { Authorization: `Bearer ${config.controlToken}` },
				signal: AbortSignal.timeout(8_000),
			},
		);
		if (!res.ok) return false;
		const body = await res.json();
		if (body?.llmOnly === true) {
			markLlmOnlyBox();
			return true;
		}
	} catch (e) {
		console.warn("[comfy-install] llm-only probe failed:", e?.message ?? e);
	}
	return false;
}

let llmOnlyGate = null;

export function llmOnlySettled() {
	return llmOnlyGate ?? Promise.resolve(llmOnlyBox());
}

const state = {
	started: false,
	running: false,
	done: false,
	error: null,
	startedAt: null,
	finishedAt: null,
};

/** Clore cloud-init holds dpkg for ~a minute; the image script may lack apt retry. */
const INSTALL_ATTEMPTS = 12;
const INSTALL_RETRY_MS = 15_000;

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function comfyMain() {
	return join(
		process.env.COMFY_DIR || join(ROOT, "comfy", "ComfyUI"),
		"main.py",
	);
}

export function comfyCodeReady() {
	return existsSync(comfyMain()) && existsSync(STAMP);
}

export function getComfyInstallStatus() {
	return {
		running: state.running,
		done: state.done || comfyCodeReady(),
		error: state.error,
		ready: comfyCodeReady(),
		stamp: STAMP,
		startedAt: state.startedAt,
		finishedAt: state.finishedAt,
	};
}

function installWanted() {
	if (
		process.env.INSTALL_COMFY_ON_BOOT === "0" ||
		process.env.INSTALL_COMFY_ON_BOOT === "false"
	) {
		return false;
	}
	if (
		process.env.INSTALL_COMFY_ON_BOOT === "1" ||
		process.env.INSTALL_COMFY_ON_BOOT === "true"
	) {
		return true;
	}
	return comfyEnabled();
}

const INCOMPLETE_CLONES = [
	"/app/comfy/ComfyUI",
	"/app/comfy/ComfyUI/custom_nodes/ComfyUI-WanVideoWrapper",
	"/app/comfy/ComfyUI/custom_nodes/ComfyUI-VideoHelperSuite",
];

/** A git clone that died mid-flight leaves a dir without .git; the next
 * install-comfy.sh then skips the clone and fails in a second. */
export function cloneLooksComplete(dest) {
	if (dest.endsWith("ComfyUI")) return existsSync(join(dest, "main.py"));
	return existsSync(join(dest, ".git"));
}

export function boxCloneStatus() {
	return INCOMPLETE_CLONES.map((dest) => ({
		dest,
		exists: existsSync(dest),
		complete: existsSync(dest) && cloneLooksComplete(dest),
		git: existsSync(join(dest, ".git")),
	}));
}

export function cleanIncompleteClones() {
	const removed = [];
	for (const dest of INCOMPLETE_CLONES) {
		const looksComplete = cloneLooksComplete(dest);
		if (existsSync(dest) && !looksComplete) {
			try {
				rmSync(dest, { recursive: true, force: true });
				removed.push(dest);
				console.warn(`[comfy-install] removed incomplete clone ${dest}`);
			} catch (e) {
				console.warn(
					`[comfy-install] could not remove ${dest}:`,
					e?.message ?? e,
				);
			}
		}
	}
	return removed;
}

const SSHD_BOOTSTRAP = `
set +e
mkdir -p /run/sshd /var/run/sshd /etc/ssh
if [ ! -x /usr/sbin/sshd ]; then
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server
fi
# Clore images sometimes ship /usr/sbin/sshd without the Debian config.
if [ ! -f /etc/ssh/sshd_config ]; then
  cat > /etc/ssh/sshd_config <<'EOF'
Port 22
Protocol 2
HostKey /etc/ssh/ssh_host_rsa_key
HostKey /etc/ssh/ssh_host_ecdsa_key
HostKey /etc/ssh/ssh_host_ed25519_key
PermitRootLogin yes
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
X11Forwarding no
PrintMotd no
PidFile /run/sshd/sshd.pid
AcceptEnv LANG LC_*
Subsystem sftp /usr/lib/openssh/sftp-server
EOF
fi
getent group sshd >/dev/null || groupadd -r sshd
getent passwd sshd >/dev/null || useradd -r -g sshd -d /run/sshd -s /usr/sbin/nologin -M sshd
command -v ssh-keygen >/dev/null && ssh-keygen -A
if pgrep -x sshd >/dev/null; then echo already; exit 0; fi
if command -v service >/dev/null; then service ssh start || service sshd start; fi
/usr/sbin/sshd -t && /usr/sbin/sshd
pgrep -x sshd >/dev/null
`;

export function ensureSshd() {
	return new Promise((resolve) => {
		const child = spawn(
			"/bin/bash",
			["-lc", SSHD_BOOTSTRAP],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		child.stdout?.on("data", (c) => {
			out += String(c);
		});
		child.stderr?.on("data", (c) => {
			out += String(c);
		});
		child.on("error", (e) => resolve({ ok: false, error: e.message }));
		child.on("exit", (code) =>
			resolve({
				ok: code === 0,
				started: code === 0,
				error: code === 0 ? null : out.trim().slice(-800) || `exit ${code}`,
			}),
		);
	});
}

function runScript(rel, extraEnv = {}) {
	const script = join(ROOT, "scripts", rel);
	return new Promise((resolve, reject) => {
		console.log(`[comfy-install] ${rel}`);
		const child = spawn("bash", [script], {
			stdio: "inherit",
			env: { ...process.env, ...extraEnv },
		});
		child.on("error", reject);
		child.on("exit", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`${rel} exited ${code ?? signal}`));
		});
	});
}

async function postFeature(status, detail = {}) {
	if (!config.appBaseUrl || !config.controlToken || !config.instanceId) return;
	try {
		await fetch(`${config.appBaseUrl}/api/fleet/probe`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${config.controlToken}`,
			},
			body: JSON.stringify({
				instanceId: config.instanceId,
				probeId: `comfy-install-${config.instanceId}`,
				feature: "comfy_install",
				status,
				detail,
			}),
		});
	} catch (e) {
		console.warn("[comfy-install] probe post failed:", e?.message ?? e);
	}
}

function writeStamp() {
	mkdirSync(dirname(STAMP), { recursive: true });
	writeFileSync(STAMP, `${new Date().toISOString()}\n`);
}

async function install() {
	state.running = true;
	state.startedAt = new Date().toISOString();
	await postFeature("unknown", { phase: "install-comfy" });
	const rig =
		process.env.INSTALL_COMFY_RIG === "0" ||
		process.env.INSTALL_COMFY_RIG === "false"
			? "0"
			: "1";
	await runScript("install-comfy.sh", {
		INCLUDE_COMFY: "1",
		INSTALL_COMFY_RIG: rig,
		COMFY_FETCH_WEIGHTS: "0",
	});
	if (!existsSync("/opt/realesrgan/realesrgan-ncnn-vulkan")) {
		await runScript("install-upscale.sh", { INCLUDE_COMFY: "1" });
	}
	if (!existsSync(comfyMain())) {
		throw new Error("install-comfy.sh finished but ComfyUI main.py is missing");
	}
	writeStamp();
	state.done = true;
	state.running = false;
	state.finishedAt = new Date().toISOString();
	await postFeature("pass", { stamp: STAMP });
	console.log("[comfy-install] ready");
}

async function markReadyFromDisk(detail = {}) {
	state.done = true;
	state.running = false;
	state.error = null;
	state.finishedAt = state.finishedAt ?? new Date().toISOString();
	await postFeature("pass", { stamp: STAMP, ...detail });
	return getComfyInstallStatus();
}

/**
 * RIFE was removed on 4 December 2026 (plan decision D20: its training data,
 * Vimeo-90K, carries no licence). A box that install-rife.sh reached before
 * then still has the node and its rife49 weights: delete them.
 */
function removeRifeNode() {
	const comfy = process.env.COMFY_DIR || join(ROOT, "comfy", "ComfyUI");
	const node = join(comfy, "custom_nodes", "ComfyUI-Frame-Interpolation");
	if (!existsSync(node)) return;
	try {
		rmSync(node, { recursive: true, force: true });
		console.log("[comfy-install] removed the RIFE node (D20)");
	} catch (e) {
		console.warn("[comfy-install] could not remove the RIFE node:", e?.message ?? e);
	}
}

async function installWithRetries() {
	cleanIncompleteClones();
	if (comfyCodeReady()) {
		console.log("[comfy-install] already on disk");
		removeRifeNode();
		if (!existsSync("/opt/realesrgan/realesrgan-ncnn-vulkan")) {
			try {
				await runScript("install-upscale.sh", { INCLUDE_COMFY: "1" });
			} catch (e) {
				console.warn(
					"[comfy-install] upscale sidecar missing after Comfy stamp:",
					e?.message ?? e,
				);
			}
		}
		return markReadyFromDisk({ alreadyOnDisk: true });
	}
	state.running = true;
	state.startedAt = state.startedAt ?? new Date().toISOString();
	for (let attempt = 1; attempt <= INSTALL_ATTEMPTS; attempt++) {
		try {
			await install();
			return getComfyInstallStatus();
		} catch (e) {
			state.running = false;
			state.error = e?.message ?? String(e);
			state.finishedAt = new Date().toISOString();
			console.warn(
				`[comfy-install] attempt ${attempt}/${INSTALL_ATTEMPTS} failed:`,
				state.error,
			);
			if (comfyCodeReady()) {
				console.log("[comfy-install] stamp appeared after a failed attempt");
				return markReadyFromDisk({ recovered: true });
			}
			await postFeature("fail", { error: state.error, attempt });
			if (attempt < INSTALL_ATTEMPTS) {
				state.running = true;
				await postFeature("unknown", {
					phase: "retry",
					attempt,
					sleepMs: INSTALL_RETRY_MS,
				});
				await sleep(INSTALL_RETRY_MS);
			}
		}
	}
	return getComfyInstallStatus();
}

/**
 * Fire-and-forget. Resolves when the code is on disk (or install is skipped).
 * Weight prefetch waits until this stamp exists. Apt/dpkg races retry.
 */
export function startComfyInstall() {
	if (state.started) {
		return Promise.resolve(getComfyInstallStatus());
	}
	state.started = true;
	llmOnlyGate = resolveLlmOnly();
	return (async () => {
		if (await llmOnlyGate) {
			console.log("[comfy-install] skipped (llm-only box)");
			return getComfyInstallStatus();
		}
		if (!installWanted()) {
			console.log("[comfy-install] skipped (FLEET_ENABLE_COMFY off)");
			return getComfyInstallStatus();
		}
		console.log("[comfy-install] first-boot Comfy/Torch/Blender (not baked in the image)");
		return installWithRetries();
	})();
}

/** Control-plane retry after a latched boot failure. No-op while a run is in flight. */
export function retryComfyInstall() {
	if (state.running) return Promise.resolve(getComfyInstallStatus());
	cleanIncompleteClones();
	void ensureSshd();
	if (comfyCodeReady()) {
		return installWithRetries();
	}
	state.started = true;
	state.error = null;
	return installWithRetries();
}
