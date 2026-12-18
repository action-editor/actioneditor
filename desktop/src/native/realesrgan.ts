/**
 * Real-ESRGAN on this computer, for Local AI's Upscale (stage 6). What is
 * pinned and why is in lib/desktop/comfy/upscale.ts. Downloaded only when the
 * person asks (the checklist's Download), checked against its sha256, and
 * unpacked into the app's data folder; nothing ships with the app.
 *
 * A photo goes straight through the program; a video is split into frames by
 * the app's FFmpeg, upscaled, and joined again with its sound, as the GPU
 * panel does (workers/gpu-panel/gpu-panel.mjs runUpscale).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, net } from "electron";
import {
	parseFfmpegInfo,
	REALESRGAN_BUILD,
	REALESRGAN_MODELS,
	realEsrganArgs,
	realEsrganAssetFor,
	keptFromZip,
	UPSCALE_MAX_FRAMES,
	UPSCALE_MAX_SOURCE_SEC,
	upscaleModelFor,
	type VideoInfo,
} from "../../../lib/desktop/comfy/upscale";
import { imageSize } from "../../../lib/desktop/comfy/job-api";
import { h264EncodeArgs } from "../../../lib/desktop/node/media-operations";
import { readZip } from "../../../lib/desktop/node/zip-read";
import { upscalePlan } from "../../../workers/gpu-panel/mcp-jobs.mjs";
import { log } from "../log";
import { detectH264Encoder } from "./h264";
import { ffmpegProgram } from "./openh264";

const asset = realEsrganAssetFor(process.platform, process.arch);
const home = () => path.join(app.getPath("userData"), "local-ai", `realesrgan-${REALESRGAN_BUILD}`);
const programFile = () => (asset ? path.join(home(), asset.program) : "");
const modelsDir = () => path.join(home(), "models");

let installing: Promise<void> | null = null;

/** The program and its models folder, for the box code the job host runs (REALESRGAN_BIN, REALESRGAN_MODELS); null until installed. */
export function realEsrganPaths(): { bin: string; models: string } | null {
	return realEsrganInstalled() ? { bin: programFile(), models: modelsDir() } : null;
}

/** The program and every model are on disk. */
export function realEsrganInstalled(): boolean {
	if (!asset || !fs.existsSync(programFile())) return false;
	return REALESRGAN_MODELS.every((model) => fs.existsSync(path.join(modelsDir(), `${model === "realesr-animevideov3" ? `${model}-x2` : model}.bin`)));
}

/** The download for this computer, or null when there is no build for it. */
export function realEsrganDownloadBytes(): number | null {
	return asset?.bytes ?? null;
}

/** Download, check and unpack. One at a time; a second call waits for the first. */
export function installRealEsrgan(onProgress: (done: number, total: number) => void = () => {}): Promise<void> {
	if (!asset) return Promise.reject(new Error("There is no Real-ESRGAN build for this computer."));
	installing ??= (async () => {
		const res = await net.fetch(asset.url, { cache: "no-store" });
		if (!res.ok || !res.body) throw new Error(`Real-ESRGAN download: ${res.status} ${res.statusText}`);
		const parts: Buffer[] = [];
		let done = 0;
		const reader = res.body.getReader();
		for (;;) {
			const { value, done: finished } = await reader.read();
			if (finished) break;
			done += value.byteLength;
			if (done > asset.bytes * 2) throw new Error("Real-ESRGAN download is larger than expected.");
			parts.push(Buffer.from(value));
			onProgress(done, asset.bytes);
		}
		const zip = Buffer.concat(parts);
		const sum = createHash("sha256").update(zip).digest("hex");
		if (sum !== asset.sha256) throw new Error(`Real-ESRGAN download: checksum ${sum} is not the pinned ${asset.sha256}`);
		const staging = `${home()}.partial`;
		fs.rmSync(staging, { recursive: true, force: true });
		for (const entry of readZip(zip, keptFromZip)) {
			const file = path.join(staging, ...entry.name.split("/"));
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, entry.data, { mode: entry.name.startsWith("models/") ? 0o644 : 0o755 });
		}
		fs.rmSync(home(), { recursive: true, force: true });
		fs.renameSync(staging, home());
		log("local-ai", `Real-ESRGAN ${REALESRGAN_BUILD} installed`);
	})().finally(() => {
		installing = null;
	});
	return installing;
}

function run(program: string, args: string[], env: NodeJS.ProcessEnv | undefined, timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(program, args, { cwd: path.dirname(program), stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: env ?? process.env });
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr = (stderr + String(d)).slice(-20_000);
		});
		const timer = setTimeout(() => child.kill(), timeoutMs);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(stderr);
			else reject(new Error(`${path.basename(program)} stopped (${code ?? "killed"}): ${stderr.trim().split("\n").slice(-3).join(" ")}`));
		});
	});
}

/** `ffmpeg -i` exits 1 (no output named); what it printed is the answer. */
function videoInfo(file: string): Promise<VideoInfo> {
	const ffmpeg = ffmpegProgram();
	if (!ffmpeg) return Promise.reject(new Error("This app has no FFmpeg to read the video."));
	return new Promise((resolve, reject) => {
		const child = spawn(ffmpeg.file, ["-hide_banner", "-i", file], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: ffmpeg.env });
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		child.on("error", reject);
		child.on("exit", () => {
			const info = parseFfmpegInfo(stderr);
			if (info) resolve(info);
			else reject(new Error("Could not read the video."));
		});
	});
}

export interface UpscaleRequest {
	/** The source on disk. */
	file: string;
	video: boolean;
	/** A multiplier (1.5, 2, 4…) or a width in pixels: one of them. */
	scale?: string;
	width?: string;
	/** A folder of its own for the frames and the result. */
	dir: string;
	onProgress?: (percent: number) => void;
}

export interface UpscaleResult {
	file: string;
	type: string;
	width: number;
	height: number;
}

export async function upscaleOnThisComputer(req: UpscaleRequest): Promise<UpscaleResult> {
	if (!realEsrganInstalled()) throw new Error("Real-ESRGAN is not downloaded on this computer yet.");
	const ffmpeg = ffmpegProgram();
	const progress = req.onProgress ?? (() => {});
	let size: { width: number; height: number } | null;
	let info: VideoInfo | null = null;
	if (req.video) {
		info = await videoInfo(req.file);
		if (info.durationSec > UPSCALE_MAX_SOURCE_SEC) throw new Error(`Clip is ${info.durationSec.toFixed(1)}s. Upscale stops at ${UPSCALE_MAX_SOURCE_SEC}s.`);
		const frames = Math.ceil(info.durationSec * info.fps);
		if (frames > UPSCALE_MAX_FRAMES) throw new Error(`Clip is about ${frames} frames. Upscale stops at ${UPSCALE_MAX_FRAMES} frames.`);
		size = { width: info.width, height: info.height };
	} else {
		size = imageSize(new Uint8Array(fs.readFileSync(req.file).subarray(0, 256 * 1024)));
	}
	if (!size) throw new Error("Could not read the source size.");
	const byWidth = Boolean(req.width?.trim());
	const plan = upscalePlan({
		sourceWidth: size.width,
		sourceHeight: size.height,
		width: byWidth ? req.width : undefined,
		scale: byWidth ? undefined : (req.scale ?? "2"),
		video: req.video,
	}) as { width: number; height: number; nativeScale: number };
	const picked = upscaleModelFor(req.video, plan.nativeScale);
	progress(5);

	if (!req.video) {
		const native = path.join(req.dir, "native.png");
		await run(programFile(), realEsrganArgs(req.file, native, picked.model, picked.scale, modelsDir()), undefined, 10 * 60_000);
		progress(85);
		const got = imageSize(new Uint8Array(fs.readFileSync(native).subarray(0, 64)));
		if (got && got.width === plan.width && got.height === plan.height) return { file: native, type: "image/png", ...plan };
		if (!ffmpeg) throw new Error("This app has no FFmpeg to size the picture.");
		const exact = path.join(req.dir, "upscaled.png");
		await run(ffmpeg.file, ["-hide_banner", "-loglevel", "error", "-y", "-i", native, "-vf", `scale=${plan.width}:${plan.height}:flags=lanczos`, exact], ffmpeg.env, 120_000);
		return { file: exact, type: "image/png", width: plan.width, height: plan.height };
	}

	if (!ffmpeg) throw new Error("This app has no FFmpeg for video.");
	const encoder = detectH264Encoder(ffmpeg);
	if (!encoder) throw new Error("This computer has no H.264 encoder for the upscaled video.");
	const framesIn = path.join(req.dir, "frames");
	const framesOut = path.join(req.dir, "frames-out");
	fs.mkdirSync(framesIn, { recursive: true });
	fs.mkdirSync(framesOut, { recursive: true });
	await run(ffmpeg.file, ["-hide_banner", "-loglevel", "error", "-y", "-i", req.file, "-fps_mode", "passthrough", path.join(framesIn, "%08d.png")], ffmpeg.env, 5 * 60_000);
	progress(15);
	const total = fs.readdirSync(framesIn).length || 1;
	const watch = setInterval(() => progress(15 + Math.round((fs.readdirSync(framesOut).length / total) * 70)), 2000);
	try {
		await run(programFile(), realEsrganArgs(framesIn, framesOut, picked.model, picked.scale, modelsDir()), undefined, 60 * 60_000);
	} finally {
		clearInterval(watch);
	}
	progress(88);
	const out = path.join(req.dir, "upscaled.mp4");
	const fps = String(info?.fps ?? 30);
	// A bitrate for the larger size: about 0.1 bit per pixel per frame, at least 8 Mb/s.
	const bitrate = `${Math.max(8, Math.round((plan.width * plan.height * Number(fps) * 0.1) / 1e6))}M`;
	const args = ["-hide_banner", "-loglevel", "error", "-y", "-framerate", fps, "-i", path.join(framesOut, "%08d.png"), "-i", req.file, "-map", "0:v:0"];
	args.push("-vf", `scale=${plan.width}:${plan.height}:flags=lanczos`, ...h264EncodeArgs(encoder, bitrate));
	if (info?.hasAudio) args.push("-map", "1:a:0?", "-c:a", "aac", "-b:a", "192k", "-shortest");
	else args.push("-an");
	args.push("-movflags", "+faststart", out);
	await run(ffmpeg.file, args, ffmpeg.env, 10 * 60_000);
	fs.rmSync(framesIn, { recursive: true, force: true });
	fs.rmSync(framesOut, { recursive: true, force: true });
	return { file: out, type: "video/mp4", width: plan.width, height: plan.height };
}
