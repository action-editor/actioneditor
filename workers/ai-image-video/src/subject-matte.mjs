/**
 * Subject matte for a still, in place of U²-Net (removed 2026-12-03, D18:
 * its training set has no commercial licence). scripts/subject-matte.py cuts
 * people out with MediaPipe's multiclass selfie segmenter and anything on a
 * plain backdrop with a colour key; it gives no matte for a busy picture with
 * no person, and the caller keeps its own fallback.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { faceBoxPython } from "./face-box.mjs";
import { ensureFaceModels } from "./face-models.mjs";
import { optScriptEnv } from "./opt-path.mjs";

// Unset in the desktop app's CommonJS bundle (stage 7 host): ROOT is "" there.
const ROOT = import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "";
const MATTE_TIMEOUT_MS = 60_000;
/** subject-matte.py's exit code for "no person and no plain backdrop". */
export const NO_MATTE_EXIT = 3;

export function subjectMatteScript() {
	const dir = String(process.env.EC_SCRIPTS_DIR ?? "").trim();
	if (dir && existsSync(join(dir, "subject-matte.py"))) return join(dir, "subject-matte.py");
	const local = join(ROOT, "scripts", "subject-matte.py");
	if (existsSync(local)) return local;
	if (existsSync("/app/scripts/subject-matte.py")) return "/app/scripts/subject-matte.py";
	return null;
}

/**
 * PNG mask bytes (white = subject) and how it was made, or null.
 * @param {Uint8Array | Buffer} bytes
 * With flatten, also the subject on a plain backdrop of the colour least like it (`flat`).
 * @param {{ mode?: "auto" | "person" | "backdrop", flatten?: boolean }} [opts]
 * @returns {Promise<{ mask: Buffer, how: string, flat?: Buffer } | null>}
 */
export async function subjectMatte(bytes, { mode = "auto", flatten = false } = {}) {
	const script = subjectMatteScript();
	if (!script || !bytes?.byteLength) return null;
	// The segmenter is one of the face files; a backdrop key needs none.
	if (mode !== "backdrop") await ensureFaceModels();
	const dir = await mkdtemp(join(tmpdir(), "openreel-matte-"));
	const src = join(dir, "in.png");
	const out = join(dir, "mask.png");
	const flat = join(dir, "flat.png");
	try {
		await writeFile(src, bytes);
		const { code, stdout, stderr } = await new Promise((resolve, reject) => {
			const child = spawn(faceBoxPython(), [script, "--in", src, "--out", out, "--mode", mode, ...(flatten ? ["--flatten", flat] : [])], {
				env: optScriptEnv(),
				stdio: ["ignore", "pipe", "pipe"],
			});
			let so = "";
			let se = "";
			child.stdout.on("data", (d) => {
				so += d;
			});
			child.stderr.on("data", (d) => {
				se += d;
			});
			const timer = setTimeout(() => child.kill("SIGKILL"), MATTE_TIMEOUT_MS);
			child.on("error", (e) => {
				clearTimeout(timer);
				reject(e);
			});
			child.on("exit", (c) => {
				clearTimeout(timer);
				resolve({ code: c, stdout: so, stderr: se });
			});
		});
		if (code === NO_MATTE_EXIT) return null;
		if (code !== 0) throw new Error(`subject-matte exited ${code}: ${String(stderr).trim().slice(-300)}`);
		const how = String(stdout).trim().split("\n").pop() || "matte";
		return { mask: await readFile(out), how, ...(flatten ? { flat: await readFile(flat) } : {}) };
	} catch (e) {
		console.warn("[subject-matte] skipped:", e?.message ?? e);
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
