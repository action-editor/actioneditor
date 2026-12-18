/**
 * Layout QC for a rendered clip. Qwen3-VL reviews opening, middle, and end
 * stills. The nudity model is not on this studio, so the verdict says so and does not
 * fail the clip for that alone.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askVision } from "./run-vision.mjs";

const LAYOUT_SYSTEM = `You are a visual QC reviewer for short social videos.
Look only at the still frames. Reply with a single JSON object, no markdown:
{"cutoff":boolean,"safeArea":boolean,"unreadable":boolean,"notes":string}
Rules:
- cutoff: true if any title, caption, or CTA is clipped by the frame edge or cut mid-word.
- safeArea: true when critical text sits in the vertical center ~80% (leave ~10–15% at the top and ~15–20% at the bottom clear for platform UI). false if text is in those bands or off-screen.
- unreadable: true if text is too small, low-contrast, or motion-blurred to read.
- notes: one short sentence.`;

export async function runQueueQc(opts) {
	const { app, token, instanceId, job } = opts;
	const jobId = job.jobId || job.id;
	if (!app || !token || !jobId) return;
	await patch(app, token, instanceId, { jobId, status: "running" });
	try {
		const args = job.args ?? {};
		const url = String(args.videoUrl ?? args.trimmed_video_url ?? "").trim();
		if (!url) throw new Error("videoUrl is required");
		const videoBytes = await fetchBytes(url);
		const durationSec = await probeVideoDuration(videoBytes);
		const times =
			Array.isArray(args.times) && args.times.length
				? args.times.filter((t) => typeof t === "number" && Number.isFinite(t) && t >= 0)
				: qcSampleTimes(durationSec);
		const layoutTimes = [
			times[0] ?? 0,
			times[Math.floor(times.length / 2)] ?? durationSec / 2,
			times[times.length - 1] ?? durationSec,
		];
		const frames = times.map((t) => ({
			time: t,
			imageUrl: null,
			nudity: {
				pass: true,
				nsfw: false,
				kind: null,
				issues: [],
				skipped: "nudenet-missing",
			},
			layout: null,
		}));
		const question = typeof args.question === "string" ? args.question.trim() : "";
		const issues = [];
		let onScreenOk = true;
		for (const t of layoutTimes) {
			const raw = await extractJpegFrame(videoBytes, t);
			const jpeg = await scaleJpegLongSide(raw, 768);
			const extra = question ? ` Also: ${question} Include onScreen:boolean.` : "";
			const text = await askVision({
				system: LAYOUT_SYSTEM,
				prompt: `Frame at ${t.toFixed(2)}s of a rendered social clip. JSON only.${extra}`,
				jpeg,
				maxTokens: 256,
			});
			const layout = parseLayout(text);
			const row = frames.find((frame) => Math.abs(frame.time - t) < 0.05) ?? frames[0];
			if (row) row.layout = layout;
			if (layout.cutoff) issues.push(`t=${t.toFixed(2)}: text cutoff`);
			if (!layout.safeArea) issues.push(`t=${t.toFixed(2)}: outside 9:16 safe area`);
			if (layout.unreadable) issues.push(`t=${t.toFixed(2)}: unreadable text`);
			if (question && layout.onScreen === false) {
				onScreenOk = false;
				issues.push(`t=${t.toFixed(2)}: on-screen CTA missing`);
			}
		}
		const queueItemId = args.queueItemId ?? args.id ?? null;
		await patch(app, token, instanceId, {
			jobId,
			status: "done",
			result: {
				ok: true,
				queueItemId,
				durationSec,
				frames,
				verdict: {
					pass: issues.length === 0,
					nsfw: false,
					kind: null,
					issues,
					visionReady: true,
					nudenetReady: false,
					onScreenOk,
				},
			},
		});
	} catch (err) {
		await patch(app, token, instanceId, {
			jobId,
			status: "error",
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

function parseLayout(text) {
	const raw = String(text ?? "").trim();
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	const slice = start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
	try {
		const obj = JSON.parse(slice);
		return {
			cutoff: obj.cutoff === true,
			safeArea: obj.safeArea !== false,
			unreadable: obj.unreadable === true,
			onScreen: obj.onScreen === false ? false : obj.onScreen === true ? true : null,
			notes: typeof obj.notes === "string" ? obj.notes.slice(0, 280) : "",
		};
	} catch {
		return {
			cutoff: true,
			safeArea: false,
			unreadable: true,
			notes: "layout model returned non-JSON",
		};
	}
}

function qcSampleTimes(durationSec) {
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const layout = [0, Math.min(dur * 0.25, dur), Math.min(dur * 0.5, dur), Math.max(0, dur - 0.05)];
	const seen = new Set();
	const out = [];
	const push = (t) => {
		const x = Math.max(0, Math.min(dur, Number(t)));
		const key = x.toFixed(2);
		if (seen.has(key)) return;
		seen.add(key);
		out.push(x);
	};
	for (const t of layout) push(t);
	const step = Math.max(1, dur / 12);
	for (let t = 0; t < dur && out.length < layout.length + 12; t += step) push(t);
	return out.sort((a, b) => a - b);
}

async function fetchBytes(url) {
	const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!res.ok) throw new Error(`fetch ${res.status} ${url}`);
	return new Uint8Array(await res.arrayBuffer());
}

function runFfmpeg(args) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", ...args], { stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			reject(new Error(`ffmpeg timeout: ${stderr.slice(-400)}`));
		}, 120_000);
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-400)}`));
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
	});
}

async function extractJpegFrame(videoBytes, ss) {
	const dir = await mkdtemp(join(tmpdir(), "ec-qc-"));
	const vid = join(dir, "in.mp4");
	const out = join(dir, "frame.jpg");
	try {
		await writeFile(vid, videoBytes);
		const args =
			ss > 0
				? ["-ss", String(ss), "-i", vid, "-vframes", "1", "-q:v", "3", out]
				: ["-i", vid, "-vframes", "1", "-q:v", "3", out];
		await runFfmpeg(args);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function scaleJpegLongSide(imageBytes, longSide) {
	const dir = await mkdtemp(join(tmpdir(), "ec-qc-scale-"));
	const src = join(dir, "in.bin");
	const dest = join(dir, "out.jpg");
	try {
		await writeFile(src, imageBytes);
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			`scale=${longSide}:${longSide}:force_original_aspect_ratio=decrease`,
			"-q:v",
			"3",
			dest,
		]);
		return new Uint8Array(await readFile(dest));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function probeVideoDuration(videoBytes) {
	const dir = await mkdtemp(join(tmpdir(), "ec-qc-probe-"));
	const vid = join(dir, "in.mp4");
	try {
		await writeFile(vid, videoBytes);
		return await new Promise((resolve, reject) => {
			const child = spawn(
				"ffprobe",
				["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", vid],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let out = "";
			child.stdout?.on("data", (d) => {
				out += String(d);
			});
			child.on("exit", (code) => {
				const n = Number(out.trim());
				if (code === 0 && Number.isFinite(n) && n > 0) resolve(n);
				else reject(new Error(`ffprobe duration ${code}`));
			});
			child.on("error", reject);
		});
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function patch(app, token, instanceId, body) {
	await fetch(`${app}/api/worker/jobs?instanceId=${encodeURIComponent(instanceId)}`, {
		method: "PATCH",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ ...body, instance_id: instanceId }),
	});
}
