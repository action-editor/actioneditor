/**
 * One-shot Blender --background with factory settings and a kill deadline.
 * User config is forced into the job tmpdir so prefs cannot persist on the box.
 */
import { existsSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { trackChild } from "./job-cancel.mjs";
import { join } from "node:path";

export const BLENDER_BIN = existsSync("/opt/blender/blender")
	? "/opt/blender/blender"
	: existsSync("/usr/local/bin/blender")
		? "/usr/local/bin/blender"
		: null;

export const DEFAULT_BLENDER_TIMEOUT_MS = 3 * 60_000;

export function blenderReady() {
	return Boolean(BLENDER_BIN);
}

export function runBlenderPython(opts) {
	const blender = BLENDER_BIN;
	if (!blender) return Promise.reject(new Error("Blender is not installed on this box"));
	const timeoutMs = opts.timeoutMs ?? DEFAULT_BLENDER_TIMEOUT_MS;
	const workDir = opts.workDir;
	const configDir = join(workDir, "blender-home");
	mkdirSync(join(configDir, "scripts"), { recursive: true });
	const env = {
		...process.env,
		BLENDER_USER_CONFIG: configDir,
		BLENDER_USER_SCRIPTS: join(configDir, "scripts"),
	};
	const args = [
		"--factory-startup",
		"--background",
		"--python-exit-code",
		"1",
		"--python",
		opts.scriptPath,
		"--",
		...opts.scriptArgs,
	];
	return new Promise((resolve, reject) => {
		const child = spawn(blender, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		trackChild(child);
		let err = "";
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
			reject(new Error("Blender timed out"));
		}, timeoutMs);
		child.stderr.on("data", (d) => {
			err += String(d);
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(err.trim() || `blender exited ${code}`));
		});
	});
}
