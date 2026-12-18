/**
 * "Set up ComfyUI for me" (the desktop ComfyUI plan, D1 and D6, stage 2):
 * the app installs a ComfyUI of its own and runs it. The pins and choices
 * are in lib/desktop/comfy/managed-install.ts; comfy.ts treats the running
 * one like a connected ComfyUI whose address it already knows.
 *
 * Every step can be run again: one that is already done is skipped, so
 * "Set up" on a half-finished folder carries on where it stopped (an app
 * closed mid-install, a dropped download).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { app } from "electron";
import {
	COMFYUI_SHA256,
	COMFYUI_TAG,
	COMFYUI_URL,
	folderUsable,
	type InstallStep,
	installGb,
	managedComfyArgs,
	managedPaths,
	PYTHON_VERSION,
	torchFor,
	type TorchChoice,
	uvAssetFor,
} from "../../lib/desktop/comfy/managed-install";
import { TORCH_PROBE, torchConstraints } from "../../lib/desktop/comfy/node-pack";
import { log } from "./log";
import { gpuVendor } from "./native/hardware";

/** The default folder (D6): the app's data folder. The person can pick another before the download. */
export const defaultManagedFolder = () => path.join(app.getPath("userData"), "comfyui");

/** The extra model paths file the app's own ComfyUI reads: ours, so nothing of theirs is edited. */
export const managedModelPathsFile = () => path.join(app.getPath("userData"), "comfy-extra-model-paths.yaml");

export interface ManagedState {
	folder: string;
	installing: boolean;
	step: InstallStep | null;
	/** 0–1 within a download step, else null. */
	fraction: number | null;
	error: string | null;
	torch: TorchChoice["label"] | null;
	/** The address while it runs; null while stopped or starting. */
	origin: string | null;
	starting: boolean;
}

let state: ManagedState | null = null;
let child: ChildProcess | null = null;

export function managedState(): ManagedState | null {
	return state ? { ...state } : null;
}

export function managedOrigin(): string | null {
	return state?.origin ?? null;
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as net.AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

/** The space free where the folder is (or would be), in GB; null when the system will not say. */
function freeGb(folder: string): number | null {
	let probe = folder;
	while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
	try {
		const stats = fs.statfsSync(probe);
		return (stats.bavail * stats.bsize) / 2 ** 30;
	} catch {
		return null;
	}
}

/** A download into `dest`, checked against `sha256` before it is kept. */
async function fetchChecked(url: string, dest: string, sha256: string, onFraction: (f: number) => void): Promise<void> {
	const res = await fetch(url, { redirect: "follow" });
	if (!res.ok || !res.body) throw new Error(`the download answered ${res.status} (${url})`);
	const total = Number(res.headers.get("content-length") || 0);
	const hash = createHash("sha256");
	const part = `${dest}.part`;
	const out = fs.createWriteStream(part);
	let done = 0;
	try {
		for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
			hash.update(chunk);
			if (!out.write(chunk)) await new Promise<void>((resolve) => out.once("drain", () => resolve()));
			done += chunk.byteLength;
			if (total) onFraction(Math.min(1, done / total));
		}
	} finally {
		await new Promise<void>((resolve) => out.end(() => resolve()));
	}
	if (hash.digest("hex") !== sha256) {
		fs.rmSync(part, { force: true });
		throw new Error(`${path.basename(dest)} did not match its checksum; try again`);
	}
	fs.renameSync(part, dest);
}

/** A program run for a step; its output goes to the install log, the last lines into the error. */
function runLogged(program: string, args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv; logFile: string }): Promise<void> {
	return new Promise((resolve, reject) => {
		const logStream = fs.createWriteStream(opts.logFile, { flags: "a" });
		logStream.write(`\n$ ${path.basename(program)} ${args.join(" ")}\n`);
		const proc = spawn(program, args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
		let tail = "";
		const keep = (chunk: Buffer) => {
			logStream.write(chunk);
			tail = (tail + chunk.toString("utf8")).slice(-1500);
		};
		proc.stdout?.on("data", keep);
		proc.stderr?.on("data", keep);
		proc.once("error", (err) => {
			logStream.end();
			reject(err);
		});
		proc.once("exit", (code) => {
			logStream.end();
			if (code === 0) resolve();
			else reject(new Error(`${path.basename(program)} stopped (code ${code}): ${tail.trim().split("\n").slice(-3).join(" | ")}`));
		});
	});
}

/**
 * pip in the app's own ComfyUI (Install Action Editor nodes): the requirements
 * under a constraints file that holds the Torch it already has, so a node
 * pack's requirement can never swap it. Logged to the install log.
 */
export async function managedPipInstall(folder: string, requirementsFile: string, constraintsFile: string): Promise<void> {
	const paths = managedPaths(path.resolve(folder), process.platform);
	if (!fs.existsSync(paths.python) || !fs.existsSync(paths.uv)) throw new Error("The app's ComfyUI is not set up.");
	const probe = spawnSync(paths.python, ["-c", TORCH_PROBE], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
	const held = torchConstraints(String(probe.stdout ?? ""));
	if (!held.some((line) => line.startsWith("torch=="))) throw new Error("Could not read the Torch version of the app's ComfyUI.");
	fs.writeFileSync(constraintsFile, `${held.join("\n")}\n`);
	const env: NodeJS.ProcessEnv = { ...process.env, UV_CACHE_DIR: paths.cache, UV_PYTHON_INSTALL_DIR: paths.pythonDir, UV_NO_CONFIG: "1", UV_PYTHON_PREFERENCE: "only-managed" };
	await runLogged(paths.uv, ["pip", "install", "--python", paths.python, "-r", requirementsFile, "-c", constraintsFile], { env, logFile: paths.log });
	await runLogged(paths.uv, ["cache", "clean"], { env, logFile: paths.log }).catch(() => {});
}

/** tar unpacks both: macOS and Linux have it, and Windows 10 and later ship bsdtar, which reads .zip too. */
function unpack(archive: string, into: string, strip: number, logFile: string): Promise<void> {
	fs.mkdirSync(into, { recursive: true });
	const args = ["-xf", archive, "-C", into, ...(strip ? ["--strip-components", String(strip)] : [])];
	return runLogged(process.platform === "win32" ? "tar.exe" : "tar", args, { env: process.env, logFile });
}

/**
 * Install (or finish installing) into `folder`. Answers once the checks
 * pass; the steps run on and report through managedState().
 */
export async function setupManaged(
	folder: string,
	hooks: { beforeStart: () => void; onReady: () => void },
): Promise<{ ok: true } | { ok: false; error: string }> {
	if (state?.installing) return { ok: false, error: "ComfyUI is already being set up." };
	const target = path.resolve(folder);
	const paths = managedPaths(target, process.platform);
	if (fs.existsSync(target) && !folderUsable(fs.readdirSync(target))) {
		return { ok: false, error: "Choose an empty folder: that one already has files in it." };
	}
	const torch = torchFor(process.platform, await gpuVendor());
	const needGb = installGb(torch);
	const free = freeGb(target);
	if (!fs.existsSync(paths.marker) && free !== null && free < needGb) {
		return { ok: false, error: `That disk has ${free.toFixed(1)} GB free; setting up ComfyUI needs about ${needGb} GB before any model.` };
	}
	const asset = uvAssetFor(process.platform, process.arch);
	if (!asset) return { ok: false, error: `ComfyUI cannot be set up on ${process.platform} ${process.arch} yet.` };
	fs.mkdirSync(target, { recursive: true });
	fs.writeFileSync(paths.marker, `ComfyUI set up by Action Editor (${COMFYUI_TAG}). Remove it from Settings → Local AI.\n`);
	stopManaged();
	state = { folder: target, installing: true, step: null, fraction: null, error: null, torch: torch.label, origin: null, starting: false };
	const current = state;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		UV_CACHE_DIR: paths.cache,
		UV_PYTHON_INSTALL_DIR: paths.pythonDir,
		// Their own uv settings and pins must not change what we install.
		UV_NO_CONFIG: "1",
		UV_PYTHON_PREFERENCE: "only-managed",
	};
	const step = (name: InstallStep) => {
		current.step = name;
		current.fraction = null;
		log("local-ai", `set up: ${name}`);
	};
	void (async () => {
		try {
			step("uv");
			if (!fs.existsSync(paths.uv)) {
				const archive = path.join(target, asset.file);
				await fetchChecked(asset.url, archive, asset.sha256, (f) => (current.fraction = f));
				await unpack(archive, path.dirname(paths.uv), process.platform === "win32" ? 0 : 1, paths.log);
				fs.rmSync(archive, { force: true });
				if (!fs.existsSync(paths.uv)) throw new Error("uv was not where its archive should have put it");
				if (process.platform !== "win32") fs.chmodSync(paths.uv, 0o755);
			}
			step("python");
			await runLogged(paths.uv, ["python", "install", PYTHON_VERSION], { env, logFile: paths.log });
			step("comfyui");
			if (!fs.existsSync(path.join(paths.comfy, "main.py"))) {
				const archive = path.join(target, `ComfyUI-${COMFYUI_TAG}.tar.gz`);
				await fetchChecked(COMFYUI_URL, archive, COMFYUI_SHA256, (f) => (current.fraction = f));
				fs.rmSync(paths.comfy, { recursive: true, force: true });
				await unpack(archive, paths.comfy, 1, paths.log);
				fs.rmSync(archive, { force: true });
			}
			step("torch");
			if (!fs.existsSync(paths.python)) await runLogged(paths.uv, ["venv", "--python", PYTHON_VERSION, paths.venv], { env, logFile: paths.log });
			const index = torch.indexUrl ? ["--index-url", torch.indexUrl] : [];
			await runLogged(paths.uv, ["pip", "install", "--python", paths.python, ...index, "torch", "torchvision", "torchaudio"], { env, logFile: paths.log });
			step("packages");
			// Torch is already there, so its requirement is met and the build we chose stays.
			await runLogged(paths.uv, ["pip", "install", "--python", paths.python, "-r", path.join(paths.comfy, "requirements.txt")], { env, logFile: paths.log });
			await runLogged(paths.uv, ["cache", "clean"], { env, logFile: paths.log }).catch(() => {});
			step("start");
			current.installing = false;
			hooks.beforeStart();
			await startManaged(target);
			current.step = null;
			hooks.onReady();
		} catch (err) {
			current.installing = false;
			current.error = err instanceof Error ? err.message : String(err);
			log("local-ai", `set up stopped at ${current.step}: ${current.error}`);
		}
	})();
	return { ok: true };
}

/** Start the app's own ComfyUI (or keep the one running). Resolves once it answers. Call through comfy.ts. */
export async function startManaged(folder: string): Promise<string> {
	if (child && child.exitCode === null && state?.origin) return state.origin;
	const paths = managedPaths(path.resolve(folder), process.platform);
	if (!fs.existsSync(paths.python) || !fs.existsSync(path.join(paths.comfy, "main.py"))) {
		throw new Error("ComfyUI is not fully set up in that folder: run Set up again.");
	}
	if (!state || state.folder !== path.resolve(folder)) {
		state = { folder: path.resolve(folder), installing: false, step: null, fraction: null, error: null, torch: null, origin: null, starting: false };
	}
	const current = state;
	current.starting = true;
	current.error = null;
	const port = await freePort();
	// Written by comfy.ts before every start, with our model folder in it.
	const modelPaths = managedModelPathsFile();
	const proc = spawn(paths.python, managedComfyArgs(port, modelPaths), { cwd: paths.comfy, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
	child = proc;
	let tail = "";
	proc.stderr?.on("data", (chunk: Buffer) => {
		tail = (tail + chunk.toString("utf8")).slice(-2000);
	});
	proc.once("exit", (code) => {
		if (child !== proc) return;
		child = null;
		current.origin = null;
		current.starting = false;
		if (code) {
			current.error = `ComfyUI stopped (code ${code}): ${tail.trim().split("\n").slice(-2).join(" | ")}`;
			log("local-ai", current.error);
		}
	});
	const origin = `http://127.0.0.1:${port}`;
	// The first start compiles and loads its nodes: give it a few minutes.
	const deadline = Date.now() + 5 * 60_000;
	while (Date.now() < deadline) {
		if (proc.exitCode !== null) throw new Error(current.error ?? "ComfyUI stopped while starting");
		try {
			const res = await fetch(`${origin}/system_stats`, { signal: AbortSignal.timeout(2000) });
			if (res.ok) {
				current.origin = origin;
				current.starting = false;
				log("local-ai", `own ComfyUI up at ${origin}`);
				return origin;
			}
		} catch {
			/* not listening yet */
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	proc.kill();
	current.starting = false;
	throw new Error("ComfyUI did not start in five minutes");
}

export function stopManaged(): void {
	const was = child;
	child = null;
	if (state) {
		state.origin = null;
		state.starting = false;
	}
	if (was && was.exitCode === null) was.kill();
}

/** Stop it and delete the folder, only when the folder is one this app made. */
export function removeManaged(folder: string): { ok: true } | { ok: false; error: string } {
	if (state?.installing) return { ok: false, error: "Wait for the set up to finish or fail first." };
	const target = path.resolve(folder);
	if (!fs.existsSync(managedPaths(target, process.platform).marker)) return { ok: false, error: "That folder was not set up by this app, so it is left alone." };
	stopManaged();
	fs.rmSync(target, { recursive: true, force: true });
	state = null;
	log("local-ai", `removed own ComfyUI at ${target}`);
	return { ok: true };
}

app.on("will-quit", stopManaged);
