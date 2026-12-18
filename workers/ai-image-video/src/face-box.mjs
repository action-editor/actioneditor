/**
 * Face bbox for one still or the first video frame (scripts/face-box.py:
 * YuNet + AuraFace + CLIP, which face-models.mjs fetches and a run waits for).
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureFaceModels } from "./face-models.mjs";
import { optPath, optScriptEnv } from "./opt-path.mjs";

// Unset in the desktop app's CommonJS bundle (stage 7 host): ROOT is "" there.
const ROOT = import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "";

export function faceBoxScript() {
	const dir = String(process.env.EC_SCRIPTS_DIR ?? "").trim();
	if (dir && existsSync(join(dir, "face-box.py"))) return join(dir, "face-box.py");
	const fromEnv = String(process.env.MUSETALK_FACE_BOX ?? "").trim();
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	const local = join(ROOT, "scripts", "face-box.py");
	if (existsSync(local)) return local;
	if (existsSync("/app/scripts/face-box.py")) return "/app/scripts/face-box.py";
	return null;
}

/** The start-still mouth reader (photo or drawn, open or shut) the S2V path closes a mouth with. */
export function mouthStateScript() {
	const dir = String(process.env.EC_SCRIPTS_DIR ?? "").trim();
	if (dir && existsSync(join(dir, "mouth-state.py"))) return join(dir, "mouth-state.py");
	const local = join(ROOT, "scripts", "mouth-state.py");
	if (existsSync(local)) return local;
	if (existsSync("/app/scripts/mouth-state.py")) return "/app/scripts/mouth-state.py";
	return null;
}

export function faceBoxPython() {
	return (
		process.env.FACE_BOX_PYTHON ||
		process.env.MUSETALK_WRAPPER_PYTHON ||
		["/opt/face-venv/bin/python", "/opt/musetalk-venv/bin/python"].map(optPath).find((p) => existsSync(p)) ||
		"python3"
	);
}

async function runJson(cmd, args, timeoutMs = 45_000) {
	// Waited for: the script has no other face models. A failed fetch lets it say so.
	await ensureFaceModels();
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: optScriptEnv() });
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (d) => {
			stdout += String(d);
		});
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		const t = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			reject(new Error(`face-box timeout: ${(stderr || stdout).slice(-300)}`));
		}, timeoutMs);
		child.on("exit", () => {
			clearTimeout(t);
			const line = stdout
				.trim()
				.split("\n")
				.reverse()
				.find((s) => s.startsWith("{"));
			if (!line) {
				reject(new Error(`face-box no json: ${(stderr || stdout).slice(-300)}`));
				return;
			}
			try {
				resolve(JSON.parse(line));
			} catch {
				reject(new Error(`face-box bad json: ${line.slice(0, 200)}`));
			}
		});
		child.on("error", (e) => {
			clearTimeout(t);
			reject(e);
		});
	});
}

function asRect(body) {
	if (!body?.ok) return null;
	const x = Number(body.x);
	const y = Number(body.y);
	const w = Number(body.w);
	const h = Number(body.h);
	if (!(w >= 8 && h >= 8)) return null;
	// The five points (eyes, nose, mouth corners) ride along for the yaw read.
	const kps = Array.isArray(body.kps) && body.kps.length >= 5 ? body.kps : undefined;
	return { x: Math.max(0, x), y: Math.max(0, y), w, h, ...(kps ? { kps } : {}) };
}

function speakerArgs(hint, refPath) {
	const extra = [];
	if (hint === "left" || hint === "right") extra.push("--hint", hint);
	if (refPath) extra.push("--ref", refPath);
	return extra;
}

/** First-frame face box, or null. */
export async function detectFaceRect(bytes, { image = false, hint, referenceImageBytes } = {}) {
	const script = faceBoxScript();
	if (!script || !bytes?.byteLength) return null;
	const dir = await mkdtemp(join(tmpdir(), "openreel-face-"));
	const src = join(dir, image ? "in.png" : "in.mp4");
	const ref = referenceImageBytes?.byteLength ? join(dir, "ref.png") : null;
	try {
		await writeFile(src, bytes);
		if (ref) await writeFile(ref, referenceImageBytes);
		const body = await runJson(faceBoxPython(), [
			script,
			image ? "--image" : "--video",
			src,
			...speakerArgs(hint, ref),
		]);
		return asRect(body);
	} catch (e) {
		console.warn("[talking_scene] face box skipped", e?.message ?? e);
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Open-mouth + photo/stylized on a start still. */
export async function detectStillMouth(bytes, { talkingStyle } = {}) {
	const script = mouthStateScript();
	if (!script || !bytes?.byteLength) return null;
	const dir = await mkdtemp(join(tmpdir(), "openreel-mouth-"));
	const src = join(dir, "in.png");
	try {
		await writeFile(src, bytes);
		const extra =
			talkingStyle === "photo" || talkingStyle === "stylized"
				? ["--talking-style", talkingStyle]
				: [];
		const body = await runJson(faceBoxPython(), [
			script,
			"--op",
			"mouth-state",
			"--image",
			src,
			...extra,
		]);
		if (!body || body.ok === false) return null;
		return {
			ok: true,
			open: Boolean(body.open),
			style: body.style === "photo" ? "photo" : "stylized",
			score: Number(body.score) || 0,
		};
	} catch (e) {
		console.warn("[talking_scene] mouth-state skipped", e?.message ?? e);
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

function asTrack(body) {
	if (!body || !Array.isArray(body.boxes) || body.boxes.length === 0) return null;
	const hits = body.boxes.filter((b) => b && Number(b.w) >= 8 && Number(b.h) >= 8);
	if (!hits.length) return null;
	return {
		fps: Number(body.fps) || 16,
		width: Number(body.width) || 0,
		height: Number(body.height) || 0,
		hits: hits.length,
		boxes: body.boxes,
	};
}

/** Per-frame face boxes on the wide take. */
export async function detectFaceTrack(bytes, { hint, referenceImageBytes } = {}) {
	const script = faceBoxScript();
	if (!script || !bytes?.byteLength) return null;
	const dir = await mkdtemp(join(tmpdir(), "openreel-face-track-"));
	const src = join(dir, "in.mp4");
	const out = join(dir, "track.json");
	const ref = referenceImageBytes?.byteLength ? join(dir, "ref.png") : null;
	try {
		await writeFile(src, bytes);
		if (ref) await writeFile(ref, referenceImageBytes);
		const summary = await runJson(
			faceBoxPython(),
			[script, "--video", src, "--track", "--out", out, ...speakerArgs(hint, ref)],
			90_000,
		);
		if (!summary?.ok) return null;
		const raw = JSON.parse(await readFile(out, "utf8"));
		return asTrack(raw);
	} catch (e) {
		console.warn("[talking_scene] face track skipped", e?.message ?? e);
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

