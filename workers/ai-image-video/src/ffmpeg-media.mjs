/**
 * ffmpeg helpers for still-hold I2V skip and muxing mixed TTS onto scene video.
 */

import { spawnFfprobe } from "./ffprobe-run.mjs";
import { spawn } from "node:child_process";
import { trackChild } from "./job-cancel.mjs";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectFaceRect, detectFaceTrack } from "./face-box.mjs";
import { photoPasteFilter, pullBackFilter } from "./pose-change.mjs";
import {
	bustCropRect,
	cropFilterFromRect,
	faceTrackHits,
	faceTrackUsableCount,
	frameUsable,
	headCropInFrame,
	headCropRect,
	overlayTalkingFilter,
	parseCropdetect,
	speakerCropFilter,
	speakerCropRect,
	TALKING_PLATE_MIN_SIDE,
	talkingNeedsOverlay,
} from "./speaker-face.mjs";
import { h264Args, withNvencFit, withNvencFitGraph } from "./h264-encode.mjs";

export {
	bustCropRect,
	cropFilterFromRect,
	detectFaceRect,
	detectFaceTrack,
	faceTrackHits,
	faceTrackUsableCount,
	frameUsable,
	headCropInFrame,
	headCropRect,
	overlayTalkingFilter,
	parseCropdetect,
	speakerCropFilter,
	speakerCropRect,
	TALKING_PLATE_MIN_SIDE,
	talkingNeedsOverlay,
};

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

/** Fit a still inside WxH without cropping the subject. */
export function letterboxFilter(width, height) {
	const w = Math.max(2, Math.round(Number(width)) || 2);
	const h = Math.max(2, Math.round(Number(height)) || 2);
	return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`;
}

const COMPOSE_MAX_PIXELS = 1328 * 1328;

/** Same aspect, fewer pixels, so a phone photo fits the image model. */
export async function fitStillToPixels(imageBytes, maxPixels = COMPOSE_MAX_PIXELS) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-fit-"));
	const src = join(dir, "in.bin");
	const dest = join(dir, "out.png");
	try {
		await writeFile(src, imageBytes);
		const size = await probeSize(src);
		if (size.width * size.height <= maxPixels) return imageBytes;
		const scale = Math.sqrt(maxPixels / (size.width * size.height));
		let w = Math.max(64, Math.round((size.width * scale) / 16) * 16);
		let h = Math.max(64, Math.round((size.height * scale) / 16) * 16);
		while (w * h > maxPixels && (w > 64 || h > 64)) {
			if (w >= h && w > 64) w -= 16;
			else h = Math.max(64, h - 16);
		}
		await run([
			"-i",
			src,
			"-frames:v",
			"1",
			"-update",
			"1",
			"-vf",
			`scale=${w}:${h}:flags=lanczos`,
			dest,
		]);
		return await readFile(dest);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export async function letterboxStill(imageBytes, width, height) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-letterbox-"));
	const src = join(dir, "in.bin");
	const dest = join(dir, "out.png");
	try {
		await writeFile(src, imageBytes);
		// iPhone JPEGs decode as more than one frame. image2 refuses a
		// single .png unless we keep the first frame and overwrite it.
		await run([
			"-i",
			src,
			"-frames:v",
			"1",
			"-update",
			"1",
			"-vf",
			letterboxFilter(width, height),
			dest,
		]);
		return await readFile(dest);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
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

export async function stillHoldMp4(imageBytes, durationSec, fps = 16) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-hold-"));
	const img = join(dir, "still.png");
	const out = join(dir, "hold.mp4");
	try {
		await writeFile(img, imageBytes);
		// yuv420p needs even W/H. Odd or huge stills used to die in ffmpeg
		// with "height not divisible by 2" and no scale filter.
		await run([
			"-loop",
			"1",
			"-i",
			img,
			"-t",
			String(durationSec),
			"-r",
			String(fps),
			"-vf",
			withNvencFit("scale='min(iw,1920)':'min(ih,1920)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2"),
			...h264Args({ crf: 16 }),
			"-pix_fmt",
			"yuv420p",
			"-an",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Loop a bed under speech. Speech stays the length; bed is ducked ~-18 dB. */
export async function mixSpeechWithBed(speechBytes, bedPath, durationSec, bedGain = 0.14) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-bed-"));
	const speech = join(dir, "speech.wav");
	const out = join(dir, "mix.wav");
	const dur = Math.max(1, Number(durationSec) || 4);
	try {
		await writeFile(speech, speechBytes);
		await run([
			"-i",
			speech,
			"-stream_loop",
			"-1",
			"-i",
			bedPath,
			"-filter_complex",
			`[1:a]volume=${bedGain},afade=t=in:st=0:d=0.25,afade=t=out:st=${Math.max(0.3, dur - 0.4)}:d=0.35[bed];[0:a][bed]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[a]`,
			"-map",
			"[a]",
			"-t",
			String(dur),
			"-ar",
			"24000",
			"-ac",
			"1",
			"-c:a",
			"pcm_s16le",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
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

/** Shrink a still so the long side is at most `longSide` (default 1280). */
export async function scaleJpegLongSide(imageBytes, longSide = 1280) {
	const cap = Math.max(64, Math.round(Number(longSide) || 1280));
	const dir = await mkdtemp(join(tmpdir(), "openreel-jpeg-scale-"));
	const src = join(dir, "in.bin");
	const dest = join(dir, "out.jpg");
	try {
		await writeFile(src, imageBytes);
		await run([
			"-i",
			src,
			"-vf",
			`scale=${cap}:${cap}:force_original_aspect_ratio=decrease`,
			"-q:v",
			"3",
			dest,
		]);
		return new Uint8Array(await readFile(dest));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function extractJpegFrame(videoBytes, opts = {}) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-frame-"));
	// A path on disk (source-cache.mjs) is read where it is.
	const vid = typeof videoBytes === "string" ? videoBytes : join(dir, "in.mp4");
	const out = join(dir, "frame.jpg");
	try {
		if (typeof videoBytes !== "string") await writeFile(vid, videoBytes);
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

function probeSize(path) {
	return new Promise((resolve, reject) => {
		const child = spawnFfprobe(
			[
				"-v",
				"error",
				"-select_streams",
				"v:0",
				"-show_entries",
				"stream=width,height",
				"-of",
				"csv=p=0",
				path,
			],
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
			const [w, h] = out
				.trim()
				.split(/[x,]/)
				.map((n) => Number(n));
			if (code === 0 && w > 0 && h > 0) resolve({ width: w, height: h });
			else reject(new Error(`ffprobe size ${code}: ${err || out}`));
		});
		child.on("error", reject);
	});
}

export async function probeVideoSize(videoBytes) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-size-"));
	const vid = join(dir, "in.mp4");
	try {
		await writeFile(vid, videoBytes);
		return await probeSize(vid);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Non-black content box (portrait still letterboxed into Wan 16:9). */
export async function detectLetterboxRect(videoBytes) {
	if (!videoBytes?.byteLength) return null;
	const dir = await mkdtemp(join(tmpdir(), "openreel-cropdetect-"));
	const vid = join(dir, "in.mp4");
	try {
		await writeFile(vid, videoBytes);
		const stderr = await new Promise((resolve, reject) => {
			const child = spawn(
				"ffmpeg",
				["-i", vid, "-vf", "cropdetect=24:16:0", "-t", "0.4", "-f", "null", "-"],
				{ stdio: ["ignore", "ignore", "pipe"] },
			);
			trackChild(child);
			let err = "";
			child.stderr?.on("data", (d) => {
				err += String(d);
			});
			const t = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// gone
				}
				reject(new Error("cropdetect timeout"));
			}, 20_000);
			child.on("exit", () => {
				clearTimeout(t);
				resolve(err);
			});
			child.on("error", (e) => {
				clearTimeout(t);
				reject(e);
			});
		});
		return parseCropdetect(stderr);
	} catch (e) {
		console.warn("[talking_scene] cropdetect skipped", e?.message ?? e);
		return null;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

function evenPx(n) {
	return Math.max(2, Math.trunc(Number(n) / 2) * 2);
}

/** Enlarge a talking crop so the face detector sees a real face, not a 40px mouth. */
export async function scaleMinSideMp4(videoBytes, minSide = TALKING_PLATE_MIN_SIDE) {
	const { width, height } = await probeVideoSize(videoBytes);
	const m = Math.min(width, height);
	const need = Math.max(64, Number(minSide) || TALKING_PLATE_MIN_SIDE);
	if (!(m > 0) || m >= need) return videoBytes;
	const scale = need / m;
	const w = evenPx(width * scale);
	const h = evenPx(height * scale);
	const dir = await mkdtemp(join(tmpdir(), "openreel-talk-scale-"));
	const vid = join(dir, "in.mp4");
	const out = join(dir, "scale.mp4");
	try {
		await writeFile(vid, videoBytes);
		await run([
			"-i",
			vid,
			"-vf",
			withNvencFit(`scale=${w}:${h}`),
			...h264Args({ crf: 18 }),
			"-pix_fmt",
			"yuv420p",
			"-an",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Cover-fit a still to the Wan frame, crop the talking box, hold it as a
 * close-up plate. Used when I2V frames lose the face (look-down, cartoon).
 */
export async function stillHoldTalkingPlate(
	imageBytes,
	durationSec,
	videoSize,
	rect,
	minSide = TALKING_PLATE_MIN_SIDE,
) {
	const vw = evenPx(videoSize?.width);
	const vh = evenPx(videoSize?.height);
	if (vw < 16 || vh < 16) {
		return stillHoldMp4(imageBytes, durationSec, 16);
	}
	const box = rect?.w && rect?.h ? rect : headCropRect(vw, vh);
	const m = Math.min(box.w, box.h);
	const scale = m > 0 && m < minSide ? minSide / m : 1;
	const tw = evenPx(box.w * scale);
	const th = evenPx(box.h * scale);
	const dir = await mkdtemp(join(tmpdir(), "openreel-talk-still-"));
	const img = join(dir, "still.png");
	const out = join(dir, "plate.mp4");
	const dur = Math.max(0.5, Number(durationSec) || 2);
	try {
		await writeFile(img, imageBytes);
		await run([
			"-loop",
			"1",
			"-i",
			img,
			"-t",
			String(dur),
			"-r",
			"16",
			"-vf",
			withNvencFit(`scale=${vw}:${vh}:force_original_aspect_ratio=increase,crop=${vw}:${vh},crop=${box.w}:${box.h}:${box.x}:${box.y},scale=${tw}:${th}`),
			...h264Args({ crf: 16 }),
			"-pix_fmt",
			"yuv420p",
			"-an",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * The photo set into a grey picture at `layout` (standRoomLayout), as a PNG:
 * what klein is given to draw the room around.
 */
export async function photoOnCanvas(imageBytes, layout) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-canvas-"));
	const img = join(dir, "photo.png");
	const out = join(dir, "canvas.png");
	try {
		await writeFile(img, imageBytes);
		await run([
			"-f",
			"lavfi",
			"-i",
			`color=c=0x808080:s=${layout.width}x${layout.height}`,
			"-i",
			img,
			"-filter_complex",
			`[1:v]scale=${layout.w}:${layout.h}:flags=lanczos[p];[0:v][p]overlay=${layout.x}:${layout.y}`,
			"-frames:v",
			"1",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * One part of a picture as a PNG. `band` is in shares of the picture: { x, y, w, h }. With `size` the part is
 * stretched to that many pixels: klein draws at the shape of what it is given, and a strip 11 times as wide as
 * it is tall came back 3392 by 304 and olive green (job c59734df). `format` "jpg" gives a JPEG.
 */
export async function cropImageBand(imageBytes, band, size = null, format = "png") {
	const dir = await mkdtemp(join(tmpdir(), "openreel-band-"));
	const img = join(dir, "photo.img");
	const out = join(dir, format === "jpg" ? "band.jpg" : "band.png");
	try {
		await writeFile(img, imageBytes);
		await run([
			"-i",
			img,
			"-vf",
			`crop=iw*${band.w}:ih*${band.h}:iw*${band.x}:ih*${band.y}` +
				(size ? `,scale=${size.width}:${size.height}:flags=bicubic,setsar=1` : ""),
			"-frames:v",
			"1",
			...(format === "jpg" ? ["-q:v", "2"] : []),
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** A picture as `columns` by `rows` cells: the mean RGB of each, row by row. */
export async function pictureCells(imageBytes, columns, rows) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-cells-"));
	const img = join(dir, "picture.img");
	const out = join(dir, "cells.rgb");
	try {
		await writeFile(img, imageBytes);
		await run(["-i", img, "-vf", `scale=${columns}:${rows}:flags=area`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", out]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * The photo laid back over its place in the wide still (photoPasteFilter), as
 * a PNG. Returns null when the place cannot be used.
 */
export async function pastePhotoIntoWide(wideBytes, photoBytes, place, photoRgb, middleRgb) {
	const filter = photoPasteFilter(place, photoRgb, middleRgb);
	if (!filter) return null;
	const dir = await mkdtemp(join(tmpdir(), "openreel-paste-"));
	const wide = join(dir, "wide.png");
	const img = join(dir, "photo.png");
	const out = join(dir, "out.png");
	try {
		await writeFile(wide, wideBytes);
		await writeFile(img, photoBytes);
		await run(["-i", wide, "-i", img, "-filter_complex", filter, "-frames:v", "1", out]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Open a clip on the photo's framing and pull back to the wide shot
 * (pullBackFilter), with the photo itself laid over the first frames when it
 * is given. Returns the clip as given when it is too short or the place
 * cannot be used.
 */
export async function pullBackFromPhoto(videoBytes, rect, fps = 16, photoBytes = null) {
	if (!videoBytes?.byteLength) return videoBytes;
	const size = await probeVideoSize(videoBytes);
	const photo = Boolean(photoBytes?.byteLength);
	const filter = pullBackFilter(rect, { width: size?.width, height: size?.height, fps, photo });
	if (!filter) return videoBytes;
	const dir = await mkdtemp(join(tmpdir(), "openreel-pullback-"));
	const vid = join(dir, "in.mp4");
	const img = join(dir, "photo.png");
	const out = join(dir, "out.mp4");
	try {
		await writeFile(vid, videoBytes);
		if (photo) await writeFile(img, photoBytes);
		await run(
			[
				"-i",
				vid,
				...(photo ? ["-loop", "1", "-framerate", String(fps), "-t", "4", "-i", img] : []),
				"-filter_complex",
				withNvencFitGraph(filter, "v"),
				"-map",
				"[vnv]",
				"-r",
				String(fps),
				...h264Args({ crf: 16 }),
				"-pix_fmt",
				"yuv420p",
				"-an",
				out,
			],
			300_000,
		);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function cropMp4(videoBytes, rect) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-crop-"));
	const vid = join(dir, "in.mp4");
	const out = join(dir, "crop.mp4");
	try {
		await writeFile(vid, videoBytes);
		await run([
			"-i",
			vid,
			"-vf",
			withNvencFit(cropFilterFromRect(rect)),
			...h264Args({ crf: 18 }),
			"-pix_fmt",
			"yuv420p",
			"-an",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Cover the start of Wan with the start still (closed mouth).
 *  Photo talking: ~200ms. Stylized + speech: pass a huge holdSec so the
 *  still covers the whole hop and the viseme atlas opens the mouth. */
export async function holdClosedStart(videoBytes, stillBytes, holdSec = 0.2) {
	if (!videoBytes?.byteLength || !stillBytes?.byteLength) return videoBytes;
	const size = await probeVideoSize(videoBytes);
	const vw = evenPx(size?.width);
	const vh = evenPx(size?.height);
	if (vw < 16 || vh < 16) return videoBytes;
	const dir = await mkdtemp(join(tmpdir(), "openreel-closed-hold-"));
	const vid = join(dir, "in.mp4");
	const img = join(dir, "still.png");
	const out = join(dir, "held.mp4");
	try {
		await writeFile(vid, videoBytes);
		const dur = await probeDuration(vid).catch(() => 0);
		const requested = Number(holdSec);
		const whole = Number.isFinite(requested) && (requested >= 8 || (dur > 0 && requested >= dur - 0.02));
		const hold = whole
			? Math.max(dur + 0.05, 0.08)
			: Math.min(0.45, Math.max(0.08, requested || 0.2));
		const outDur = dur > 0.05 ? dur : hold;
		await writeFile(img, stillBytes);
		// -loop 1 + filter_complex ignores -shortest (output grows forever).
		// Cap both the still and the mux to the plate length.
		await run([
			"-i",
			vid,
			"-loop",
			"1",
			"-t",
			String(outDur),
			"-i",
			img,
			"-filter_complex",
			withNvencFitGraph(`[1:v]scale=${vw}:${vh}:force_original_aspect_ratio=increase,crop=${vw}:${vh}[still];[0:v][still]overlay=0:0:enable='lt(t,${hold})'`),
			...h264Args({ crf: 16 }),
			"-pix_fmt",
			"yuv420p",
			"-an",
			"-t",
			String(outDur),
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Paste a MuseTalk close-up back onto the original wide shot. */
export async function overlayTalkingRegion(baseBytes, talkingBytes, rect) {
	if (!rect?.w || !rect?.h) return talkingBytes;
	const dir = await mkdtemp(join(tmpdir(), "openreel-talk-over-"));
	const base = join(dir, "base.mp4");
	const talk = join(dir, "talk.mp4");
	const out = join(dir, "wide.mp4");
	try {
		await writeFile(base, baseBytes);
		await writeFile(talk, talkingBytes);
		await run([
			"-i",
			base,
			"-i",
			talk,
			"-filter_complex",
			withNvencFitGraph(overlayTalkingFilter(rect)),
			"-an",
			...h264Args({ crf: 18 }),
			"-pix_fmt",
			"yuv420p",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Opening, mid, CTA, plus a 1fps nudity grid capped at maxFrames. */
export function qcSampleTimes(durationSec, opts = {}) {
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const maxGrid = Math.min(12, Math.max(1, Number(opts.maxGrid) || 12));
	const layout = [
		0,
		Math.min(dur * 0.25, dur),
		Math.min(dur * 0.5, dur),
		Math.max(0, dur - 0.05),
	];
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
	const step = Math.max(1, dur / maxGrid);
	for (let t = 0; t < dur && out.length < layout.length + maxGrid; t += step) {
		push(t);
	}
	return out.sort((a, b) => a - b);
}

export async function sideCropMp4(videoBytes, side, keep = 0.45) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-side-"));
	const vid = join(dir, "in.mp4");
	const out = join(dir, "side.mp4");
	try {
		await writeFile(vid, videoBytes);
		await run([
			"-i",
			vid,
			"-vf",
			withNvencFit(speakerCropFilter(side === "right" ? "right" : "left", keep)),
			...h264Args({ crf: 18 }),
			"-pix_fmt",
			"yuv420p",
			"-an",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Top-of-frame bust crop so MuseTalk sees a face instead of a 40px mouth
 * on a full-body walk. Matches ImageToVideo `_upper_body_crop` (keep≈0.62,
 * 18% side margins, 16px snap).
 */
export async function bustCropMp4(videoBytes, keep = 0.62) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-bust-"));
	const vid = join(dir, "in.mp4");
	const out = join(dir, "bust.mp4");
	const k = Math.min(0.95, Math.max(0.3, Number(keep) || 0.62));
	try {
		await writeFile(vid, videoBytes);
		await run([
			"-i",
			vid,
			"-vf",
			withNvencFit(`crop=iw-2*trunc(iw*0.18/16)*16:trunc(ih*${k}/16)*16:trunc(iw*0.18/16)*16:0,scale=trunc(iw/2)*2:trunc(ih/2)*2`),
			...h264Args({ crf: 18 }),
			"-pix_fmt",
			"yuv420p",
			"-an",
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Cut a take to `durationSec`. Re-encodes so the cut is not keyframe-locked. */
export async function trimMp4(videoBytes, durationSec) {
	const t = Math.max(0.25, Number(durationSec) || 0.25);
	const dir = await mkdtemp(join(tmpdir(), "openreel-trim-"));
	const src = join(dir, "in.mp4");
	const out = join(dir, "out.mp4");
	try {
		await writeFile(src, videoBytes);
		try {
			await run([
				"-i",
				src,
				"-t",
				t.toFixed(3),
				"-an",
				"-c:v",
				"copy",
				out,
			]);
		} catch {
			await run([
				"-i",
				src,
				"-t",
				t.toFixed(3),
				"-an",
				"-vf",
				withNvencFit(""),
				...h264Args({ crf: 18 }),
				"-pix_fmt",
				"yuv420p",
				out,
			]);
		}
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function muxVideoAudio(videoBytes, audioBytes) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-mux-"));
	const vid = join(dir, "in.mp4");
	const aud = join(dir, "in.wav");
	const out = join(dir, "out.mp4");
	try {
		await writeFile(vid, videoBytes);
		await writeFile(aud, audioBytes);
		const videoDur = await probeDuration(vid);
		// Never loop picture to pad speech or durationSec. The file is the
		// Wan take — a short last frame is the next hop's start, not frame 0.
		await run([
			"-i",
			vid,
			"-i",
			aud,
			"-c:v",
			"copy",
			"-c:a",
			"aac",
			"-ar",
			"24000",
			"-ac",
			"1",
			"-t",
			videoDur.toFixed(3),
			out,
		]);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export function shouldSkipWan(args = {}) {
	const videoUrl = typeof args.videoUrl === "string" ? args.videoUrl.trim() : "";
	if (videoUrl && /^https?:\/\//i.test(videoUrl)) return true;
	const prompt = String(args.motionPrompt ?? args.prompt ?? "").trim();
	const closeUp = args.closeUp === true;
	if (closeUp && !prompt) return true;
	if (closeUp && /^(still|hold|no motion)$/i.test(prompt)) return true;
	return false;
}
