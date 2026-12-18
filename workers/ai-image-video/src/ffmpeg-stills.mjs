/**
 * Frame grab and duration probe. No face-track or talking-head imports,
 * so a CPU studio can load the vision index without the rest of ffmpeg-media.
 */

import { spawnFfprobe } from "./ffprobe-run.mjs";
import { spawn } from "node:child_process";
import { trackChild } from "./job-cancel.mjs";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(args, timeoutMs = 120_000) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", ...args], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		trackChild(child);
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		const t = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			reject(new Error(`ffmpeg timeout: ${stderr.slice(-400)}`));
		}, timeoutMs);
		child.on("exit", (code) => {
			clearTimeout(t);
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-400)}`));
		});
		child.on("error", (e) => {
			clearTimeout(t);
			reject(e);
		});
	});
}

function probeDuration(path) {
	return new Promise((resolve, reject) => {
		const child = spawnFfprobe(
			["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		trackChild(child);
		let out = "";
		let err = "";
		child.stdout?.on("data", (d) => {
			out += String(d);
		});
		child.stderr?.on("data", (d) => {
			err += String(d);
		});
		child.on("exit", (code) => {
			const n = Number(out.trim());
			if (code === 0 && Number.isFinite(n) && n > 0) resolve(n);
			else reject(new Error(`ffprobe duration ${code}: ${err || out}`));
		});
		child.on("error", reject);
	});
}

export function extractJpegFrameArgs(vid, out, opts = {}) {
	const fromEnd = opts.from === "end" || opts.at === "end";
	const ss =
		typeof opts.ss === "number"
			? opts.ss
			: typeof opts.at === "number"
				? opts.at
				: null;
	if (fromEnd) {
		return ["-i", vid, "-update", "1", "-q:v", "3", out];
	}
	if (ss != null && Number.isFinite(ss) && ss > 0) {
		return ["-ss", String(ss), "-i", vid, "-vframes", "1", "-q:v", "3", out];
	}
	return ["-i", vid, "-vframes", "1", "-q:v", "3", out];
}

export async function extractJpegFrame(videoBytes, opts = {}) {
	if (typeof videoBytes === "string") return extractJpegFrameFromFile(videoBytes, opts);
	const dir = await mkdtemp(join(tmpdir(), "openreel-frame-"));
	const vid = join(dir, "in.mp4");
	try {
		await writeFile(vid, videoBytes);
		return await extractJpegFrameFromFile(vid, opts);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** The same, from a video already on disk: a walk over many stills writes the file once. */
export async function extractJpegFrameFromFile(vid, opts = {}) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-frame-"));
	const out = join(dir, "frame.jpg");
	try {
		const attempts = [opts];
		if (opts.from !== "end" && opts.at !== "end") {
			attempts.push({ ...opts, ss: 0, at: 0 });
			const mid =
				typeof opts.durationSec === "number" && opts.durationSec > 0
					? opts.durationSec / 2
					: 0.5;
			attempts.push({ ...opts, ss: mid, at: mid });
		}
		let lastErr = null;
		for (const attempt of attempts) {
			try {
				await run(extractJpegFrameArgs(vid, out, attempt));
				return new Uint8Array(await readFile(out));
			} catch (e) {
				lastErr = e;
			}
		}
		const detail = lastErr?.message ?? String(lastErr ?? "");
		throw new Error(
			`could not decode a frame from the video${detail ? ` (${detail})` : ""}`,
		);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function probeVideoDuration(videoBytes) {
	// A path on disk (source-cache.mjs) is probed where it is.
	if (typeof videoBytes === "string") return probeDuration(videoBytes);
	const dir = await mkdtemp(join(tmpdir(), "openreel-probe-"));
	const vid = join(dir, "in.mp4");
	try {
		await writeFile(vid, videoBytes);
		return await probeDuration(vid);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
