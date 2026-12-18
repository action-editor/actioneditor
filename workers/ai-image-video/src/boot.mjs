/**
 * Supervisor: relaunch controller after a runtime-pack apply (exit 75).
 * The next Clore image must use this as CMD so JS updates do not need a rebuild.
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { websocketFlags } from "./comfy-ws.mjs";

export const RELOAD_EXIT = 75;

const IMAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(IMAGE_ROOT, "src", "controller.mjs");

/** @type {import("node:child_process").ChildProcess | null} */
let child = null;

function launch() {
	console.log(`[boot] start ${ENTRY}`);
	child = spawn(process.execPath, [...websocketFlags(), ENTRY], {
		stdio: "inherit",
		env: {
			...process.env,
			WORKER_BOOT: "1",
			WORKER_IMAGE_ROOT: process.env.WORKER_IMAGE_ROOT || IMAGE_ROOT,
		},
	});
	child.on("exit", (code, signal) => {
		child = null;
		if (code === RELOAD_EXIT) {
			console.log("[boot] runtime pack applied; relaunch");
			launch();
			return;
		}
		if (signal) {
			process.kill(process.pid, signal);
			return;
		}
		process.exit(code ?? 1);
	});
}

for (const sig of ["SIGTERM", "SIGINT"]) {
	process.on(sig, () => {
		if (child) child.kill(sig);
		else process.exit(0);
	});
}

launch();
