/**
 * Video2X-style upscale: ffmpeg extract → realesrgan-ncnn-vulkan → remux audio.
 * Runs after Wan unloads (POST /free). Do not raise generate size instead.
 */

import { spawnFfprobe } from "./ffprobe-run.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	upscaleBinariesPresent,
	upscaleBinPath,
	upscaleModelFiles,
	upscaleModelsDir,
} from "./upscale-binaries.mjs";
import { h264Args, withNvencFit } from "./h264-encode.mjs";

export const DEFAULT_SCALE = 2;
export const MAX_SCALE = 4;
export const MAX_OUT_LONG = 3840;
export const MAX_SOURCE_SEC = 45;
export const MAX_FRAMES = 720;
export const DEFAULT_MODEL = "realesr-animevideov3";

const STILL_RE = /\.(png|jpe?g|webp|bmp)$/i;

export function resolveScale(raw) {
	return Number(raw) === 4 ? 4 : 2;
}

export function resolveUpscaleModel(requested, scale) {
	const req = String(requested ?? "")
		.trim()
		.toLowerCase();
	if (req === "x4plus" || req === "realesrgan-x4plus") {
		return scale === 4 ? "realesrgan-x4plus" : DEFAULT_MODEL;
	}
	if (req === "x4plus-anime" || req === "realesrgan-x4plus-anime") {
		return scale === 4 ? "realesrgan-x4plus-anime" : DEFAULT_MODEL;
	}
	return DEFAULT_MODEL;
}

export function clampScale(width, height, scale) {
	const w = Math.max(1, Number(width) || 1);
	const h = Math.max(1, Number(height) || 1);
	let s = scale === 4 ? 4 : 2;
	if (Math.max(w, h) * s > MAX_OUT_LONG) {
		if (s === 4 && Math.max(w, h) * 2 <= MAX_OUT_LONG) return 2;
		throw new Error(
			`Source ${w}×${h} is already too large to upscale (long side would exceed ${MAX_OUT_LONG}).`,
		);
	}
	return s;
}

/** Long side at/above this is already enough for a 2048 TRELLIS atlas. */
export const TRELLIS_SKIP_LONG = 1536;

/**
 * Scale for a TRELLIS source still: 4× (x4plus) when it fits, else 2×, else skip.
 * @returns {2 | 4 | null}
 */
export function stillScaleForTrellis(width, height) {
	const w = Math.max(0, Number(width) || 0);
	const h = Math.max(0, Number(height) || 0);
	const long = Math.max(w, h);
	if (long < 8 || long >= TRELLIS_SKIP_LONG) return null;
	try {
		return clampScale(w, h, 4);
	} catch {
		return null;
	}
}

export function outputSize(width, height, scale) {
	return { width: width * scale, height: height * scale };
}

export function resolveUpscaleSource(args = {}) {
	const video = String(args.video ?? args.url ?? "").trim();
	const image = String(args.image ?? "").trim();
	const src = video || image;
	if (!src || !/^https?:\/\//i.test(src)) {
		throw new Error("editor_upscale_video needs video (http URL of the clip to 2×).");
	}
	const still = Boolean(image && !video) || STILL_RE.test(src.split("?")[0] ?? "");
	return { url: src, still };
}

function runCmd(cmd, args, timeoutMs, cwd) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			stdio: ["ignore", "pipe", "pipe"],
			cwd,
		});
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
			reject(new Error(`${cmd} timeout: ${stderr.slice(-400)}`));
		}, timeoutMs);
		child.on("exit", (code) => {
			clearTimeout(t);
			if (code === 0) resolve();
			else reject(new Error(`${cmd} ${code}: ${stderr.slice(-400)}`));
		});
		child.on("error", (e) => {
			clearTimeout(t);
			reject(e);
		});
	});
}

function ffprobeJson(path) {
	return new Promise((resolve, reject) => {
		const child = spawnFfprobe(
			["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		let err = "";
		child.stdout?.on("data", (d) => {
			out += String(d);
		});
		child.stderr?.on("data", (d) => {
			err += String(d);
		});
		child.on("exit", (code) => {
			if (code !== 0) {
				reject(new Error(`ffprobe ${code}: ${err || out}`));
				return;
			}
			try {
				resolve(JSON.parse(out));
			} catch (e) {
				reject(e);
			}
		});
		child.on("error", reject);
	});
}

export function parseProbeInfo(probe) {
	const streams = Array.isArray(probe?.streams) ? probe.streams : [];
	const video = streams.find((s) => s.codec_type === "video") ?? {};
	const audio = streams.find((s) => s.codec_type === "audio");
	const width = Number(video.width) || 0;
	const height = Number(video.height) || 0;
	const duration = Number(probe?.format?.duration) || Number(video.duration) || 0;
	let fps = 16;
	const rate = String(video.r_frame_rate || video.avg_frame_rate || "");
	const [num, den] = rate.split("/").map(Number);
	if (num > 0 && den > 0) fps = num / den;
	else if (Number(rate) > 0) fps = Number(rate);
	return {
		width,
		height,
		duration,
		fps: Math.min(60, Math.max(1, fps)),
		hasAudio: Boolean(audio),
		pixFmt: String(video.pix_fmt || ""),
	};
}

/**
 * Whether a probe's pixel format carries an alpha plane (rgba, bgra, ya8,
 * yuva420p, pal8 ...). Real-ESRGAN's animevideov3 ×2 model reads a
 * four-channel still as three and returns a smeared picture (seen on a
 * Qwen compose plate, 2026-11-05), so such a still is flattened to rgb24
 * before the binary sees it.
 */
export function stillHasAlpha(pixFmt) {
	const f = String(pixFmt || "").toLowerCase();
	return /a$|^ya|^yuva|^gbrap|^pal/.test(f) || /rgba|bgra|argb|abgr/.test(f);
}

function lookLikeStill(bytes) {
	if (!bytes || bytes.length < 8) return false;
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return true;
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8) return true;
	if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
		return true;
	}
	return false;
}

/**
 * Real-ESRGAN a still's bytes. Skips when the long side is already large enough
 * for TRELLIS, or when the ncnn binary is missing.
 */
export async function upscaleStillBytes(bytes, opts = {}) {
	if (!bytes || !bytes.length) {
		return { bytes, skipped: true, scale: 1, model: null, width: 0, height: 0 };
	}
	if (!upscaleBinariesPresent()) {
		throw new Error("Real-ESRGAN is not on this box yet.");
	}
	const dir = await mkdtemp(join(tmpdir(), "openreel-still-up-"));
	try {
		const input = join(dir, "in.png");
		const output = join(dir, "out.png");
		await writeFile(input, bytes);
		const probe = parseProbeInfo(await ffprobeJson(input));
		let source = input;
		if (stillHasAlpha(probe.pixFmt)) {
			source = join(dir, "in-rgb.png");
			await runCmd("ffmpeg", ["-nostdin", "-y", "-loglevel", "error", "-i", input, "-pix_fmt", "rgb24", source], 120_000);
		}
		const wanted =
			opts.scale != null
				? clampScale(probe.width, probe.height, resolveScale(opts.scale))
				: stillScaleForTrellis(probe.width, probe.height);
		if (!wanted) {
			return {
				bytes,
				skipped: true,
				scale: 1,
				model: null,
				width: probe.width,
				height: probe.height,
			};
		}
		const model = resolveUpscaleModel(wanted === 4 ? "x4plus" : DEFAULT_MODEL, wanted);
		await upscalePath(source, output, model, wanted);
		const outProbe = parseProbeInfo(await ffprobeJson(output));
		const out = outputSize(probe.width, probe.height, wanted);
		return {
			bytes: new Uint8Array(await readFile(output)),
			skipped: false,
			scale: wanted,
			model,
			width: outProbe.width || out.width,
			height: outProbe.height || out.height,
		};
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function upscalePath(input, output, model, scale) {
	const files = upscaleModelFiles(model, scale);
	if (!files.every((p) => existsSync(p))) {
		throw new Error(`Real-ESRGAN model ${model} ×${scale} is not on this image.`);
	}
	await runCmd(
		upscaleBinPath(),
		["-i", input, "-o", output, "-n", model, "-s", String(scale), "-m", upscaleModelsDir(), "-f", "png"],
		600_000,
	);
}

export async function runUpscaleJob(job, { fetchBytes, freeComfy } = {}) {
	if (!upscaleBinariesPresent()) {
		throw new Error(
			"Real-ESRGAN is not on this box yet. Wait for first-boot Comfy install (comfy_install) to finish.",
		);
	}
	const args = job?.args ?? {};
	const { url, still: stillHint } = resolveUpscaleSource(args);
	if (!fetchBytes) throw new Error("upscale job missing fetchBytes");
	const bytes = await fetchBytes(url);
	const still = stillHint || lookLikeStill(bytes);
	const scaleIn = resolveScale(args.scale);
	const modelIn = resolveUpscaleModel(args.model, scaleIn);

	if (typeof freeComfy === "function") {
		await freeComfy();
	}

	const dir = await mkdtemp(join(tmpdir(), "openreel-upscale-"));
	try {
		if (still) {
			const ext = STILL_RE.test(url.split("?")[0] ?? "")
				? (url.split("?")[0].match(STILL_RE)?.[0] ?? ".png")
				: ".png";
			const input = join(dir, `in${ext}`);
			const output = join(dir, "out.png");
			await writeFile(input, bytes);
			const probe = parseProbeInfo(await ffprobeJson(input));
			const scale = clampScale(probe.width, probe.height, scaleIn);
			const model = resolveUpscaleModel(args.model, scale);
			await upscalePath(input, output, model, scale);
			const outProbe = parseProbeInfo(await ffprobeJson(output));
			const out = outputSize(probe.width, probe.height, scale);
			return {
				bytes: new Uint8Array(await readFile(output)),
				contentType: "image/png",
				width: outProbe.width || out.width,
				height: outProbe.height || out.height,
				scale,
				model,
				durationSec: 0,
			};
		}

		const input = join(dir, "in.mp4");
		await writeFile(input, bytes);
		const out = await upscaleVideoFile(input, join(dir, "out.mp4"), {
			scale: scaleIn,
			model: modelIn,
			workDir: dir,
		});
		return {
			bytes: new Uint8Array(await readFile(out.path)),
			contentType: "video/mp4",
			width: out.width,
			height: out.height,
			scale: out.scale,
			model: out.model,
			durationSec: out.durationSec,
		};
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Upscale a video file on disk to another path: extract frames, run
 * Real-ESRGAN over them, remux with the source audio. Shared by the upscale
 * job and the interview, which upscales each line before the join.
 */
export async function upscaleVideoFile(input, output, { scale: scaleIn = 2, model: modelIn, workDir } = {}) {
	if (!upscaleBinariesPresent()) throw new Error("Real-ESRGAN is not on this box.");
	const dir = workDir || (await mkdtemp(join(tmpdir(), "openreel-upscale-")));
	const framesIn = join(dir, `frames-${process.hrtime.bigint()}`);
	const framesOut = `${framesIn}-out`;
	try {
		await mkdir(framesIn, { recursive: true });
		await mkdir(framesOut, { recursive: true });
		const probe = parseProbeInfo(await ffprobeJson(input));
		if (probe.width < 8 || probe.height < 8) {
			throw new Error("Could not read source video size.");
		}
		if (probe.duration > MAX_SOURCE_SEC) {
			throw new Error(
				`Clip is ${probe.duration.toFixed(1)}s; editor_upscale_video caps source at ${MAX_SOURCE_SEC}s.`,
			);
		}
		const estFrames = Math.ceil(probe.duration * probe.fps);
		if (estFrames > MAX_FRAMES) {
			throw new Error(
				`Clip is ~${estFrames} frames; editor_upscale_video caps at ${MAX_FRAMES} frames.`,
			);
		}
		const scale = clampScale(probe.width, probe.height, scaleIn);
		const model = resolveUpscaleModel(modelIn, scale);

		await runCmd(
			"ffmpeg",
			["-y", "-i", input, "-vsync", "0", join(framesIn, "%08d.png")],
			180_000,
		);
		await upscalePath(framesIn, framesOut, model, scale);
		const remux = [
			"-y",
			"-framerate",
			String(probe.fps),
			"-i",
			join(framesOut, "%08d.png"),
			"-i",
			input,
			"-map",
			"0:v:0",
			// A tiny source upscaled can still be under NVENC's minimum.
			"-vf",
			withNvencFit(""),
			...h264Args({ crf: 16 }),
			"-pix_fmt",
			"yuv420p",
		];
		if (probe.hasAudio) {
			remux.push("-map", "1:a:0?", "-c:a", "aac", "-b:a", "192k", "-shortest");
		} else {
			remux.push("-an");
		}
		remux.push(output);
		await runCmd("ffmpeg", remux, 180_000);

		const out = outputSize(probe.width, probe.height, scale);
		return { path: output, width: out.width, height: out.height, scale, model, durationSec: probe.duration };
	} finally {
		await rm(framesIn, { recursive: true, force: true }).catch(() => {});
		await rm(framesOut, { recursive: true, force: true }).catch(() => {});
		if (!workDir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
