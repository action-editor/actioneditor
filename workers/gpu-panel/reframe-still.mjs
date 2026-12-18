/** Fit stills into a new frame with ffmpeg. Comfy paints or cuts; this only composites. */

import { spawn } from "node:child_process";

function run(bin, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		let stdout = "";
		child.stdout?.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(`${stdout}\n${stderr}`);
			else reject(new Error(`${bin} ${code}: ${stderr.slice(-400)}`));
		});
	});
}

function runRaw(bin, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
		const chunks = [];
		let stderr = "";
		child.stdout?.on("data", (chunk) => chunks.push(chunk));
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(Buffer.concat(chunks));
			else reject(new Error(`${bin} ${code}: ${stderr.slice(-400)}`));
		});
	});
}

export async function videoHasAudio(file) {
	const out = await run("ffprobe", [
		"-v", "error",
		"-select_streams", "a",
		"-show_entries", "stream=codec_type",
		"-of", "csv=p=0",
		file,
	]);
	return Boolean(String(out).trim());
}

/** Keep the picture as it is and add the speech track, trimmed to the picture. */
export async function muxSpeech(video, audio, dest) {
	const probed = await run("ffprobe", [
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "csv=p=0",
		video,
	]);
	const duration = Number(String(probed).trim());
	const args = [
		"-y", "-i", video, "-i", audio,
		"-map", "0:v:0", "-map", "1:a:0",
		"-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-ar", "24000", "-ac", "1",
	];
	if (Number.isFinite(duration) && duration > 0) args.push("-t", duration.toFixed(3));
	args.push(dest);
	await run("ffmpeg", args);
	return dest;
}

export async function probeImageSize(file) {
	const out = await run("ffprobe", [
		"-v", "error",
		"-select_streams", "v:0",
		"-show_entries", "stream=width,height",
		"-of", "csv=p=0:s=x",
		file,
	]);
	const [width, height] = out.trim().split("x").map((n) => Number(n));
	if (!width || !height) throw new Error("Could not read the image size.");
	return { width, height };
}

/** Drop solid black bars so a letterboxed still is extended from the photo, not the bars. */
export async function trimSolidBars(src, dest) {
	const { width, height } = await probeImageSize(src);
	const log = await run("ffmpeg", [
		"-v", "info", "-i", src,
		"-vf", "cropdetect=limit=24:round=2:skip=0",
		"-frames:v", "1",
		"-f", "null", "-",
	]);
	const found = [...String(log).matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
	if (!found.length) return src;
	const last = found[found.length - 1];
	const cropW = Number(last[1]);
	const cropH = Number(last[2]);
	const cropX = Number(last[3]);
	const cropY = Number(last[4]);
	if (cropW >= width - 4 && cropH >= height - 4) return src;
	if (cropW < 64 || cropH < 64) return src;
	if (cropW * cropH < width * height * 0.12) return src;
	// Step inside the bar so the soft gray edge of the black is not left as a line.
	let x = cropX;
	let y = cropY;
	let w = cropW;
	let h = cropH;
	const inset = 4;
	if (x > 0) {
		x += inset;
		w -= inset;
	}
	if (y > 0) {
		y += inset;
		h -= inset;
	}
	if (x + w < width - 1) w -= inset;
	if (y + h < height - 1) h -= inset;
	w -= w % 2;
	h -= h % 2;
	if (w < 64 || h < 64) return src;
	await run("ffmpeg", ["-y", "-i", src, "-vf", `crop=${w}:${h}:${x}:${y}`, dest]);
	return dest;
}

function containedSize(sourceWidth, sourceHeight, width, height) {
	const scale = Math.min(width / sourceWidth, height / sourceHeight);
	const drawnW = Math.max(2, Math.min(width, Math.round(sourceWidth * scale)));
	const drawnH = Math.max(2, Math.min(height, Math.round(sourceHeight * scale)));
	return { drawnW, drawnH, padX: width - drawnW, padY: height - drawnH };
}

/** Median color of a strip, and whether almost all of it is that color. */
async function edgeColor(file, crop) {
	const raw = await runRaw("ffmpeg", [
		"-v", "error", "-i", file,
		"-vf", `format=rgb24,crop=${crop}`,
		"-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
	]);
	const samples = [];
	for (let i = 0; i + 2 < raw.length; i += 12) samples.push([raw[i], raw[i + 1], raw[i + 2]]);
	if (!samples.length) return null;
	const median = (index) => {
		const values = samples.map((pixel) => pixel[index]).sort((a, b) => a - b);
		return values[values.length >> 1];
	};
	const color = [median(0), median(1), median(2)];
	let match = 0;
	for (const pixel of samples) {
		if (Math.max(...pixel.map((channel, index) => Math.abs(channel - color[index]))) <= 28) match += 1;
	}
	return { color, uniform: match / samples.length >= 0.9 };
}

/**
 * Fill a flat background out to the frame. A busy edge returns false so a model can paint it.
 * Black bars should already be trimmed; this continues the photo's own color.
 */
export async function extendFlatColor(src, dest, width, height) {
	const { width: sw, height: sh } = await probeImageSize(src);
	if (sw < 20 || sh < 20) return false;
	const { drawnW, drawnH, padX, padY } = containedSize(sw, sh, width, height);
	if (padX <= 2 && padY <= 2) {
		await scaleExact(src, dest, width, height);
		return true;
	}
	const inset = 2;
	const thick = 8;
	const colors = [];
	if (padX > 2) {
		const stripH = Math.max(2, sh - inset * 2);
		colors.push(await edgeColor(src, `${thick}:${stripH}:${inset}:${inset}`));
		colors.push(await edgeColor(src, `${thick}:${stripH}:${Math.max(0, sw - inset - thick)}:${inset}`));
	}
	if (padY > 2) {
		const stripW = Math.max(2, sw - inset * 2);
		colors.push(await edgeColor(src, `${stripW}:${thick}:${inset}:${inset}`));
		colors.push(await edgeColor(src, `${stripW}:${thick}:${inset}:${Math.max(0, sh - inset - thick)}`));
	}
	if (colors.some((entry) => !entry?.uniform)) return false;
	const base = colors[0].color;
	if (colors.some((entry) => entry.color.some((channel, index) => Math.abs(channel - base[index]) > 18))) return false;
	const hex = base.map((channel) => channel.toString(16).padStart(2, "0")).join("");
	await run("ffmpeg", [
		"-y", "-i", src,
		"-vf", `scale=${drawnW}:${drawnH},pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x${hex}`,
		dest,
	]);
	return true;
}

/** Sharp photo on a smeared copy of its own edges, so a model continues the photo instead of a new scene. */
export async function paintEdges(src, dest, width, height) {
	const { width: sw, height: sh } = await probeImageSize(src);
	const { drawnW, drawnH, padX, padY } = containedSize(sw, sh, width, height);
	if (padX <= 2 && padY <= 2) {
		await scaleExact(src, dest, width, height);
		return dest;
	}
	const left = Math.floor(padX / 2);
	const right = padX - left;
	const top = Math.floor(padY / 2);
	const bottom = padY - top;
	await run("ffmpeg", [
		"-y", "-i", src,
		"-filter_complex",
		[
			`[0:v]scale=${drawnW}:${drawnH},split[sharp][base]`,
			`[base]pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,fillborders=left=${left}:right=${right}:top=${top}:bottom=${bottom}:mode=smear,gblur=sigma=16[bg]`,
			"[bg][sharp]overlay=(main_w-overlay_w)/2:(main_h-overlay_h)/2",
		].join(";"),
		dest,
	]);
	return dest;
}

export async function cropImage(src, dest, x, y, width, height) {
	await run("ffmpeg", ["-y", "-i", src, "-vf", `crop=${width}:${height}:${x}:${y}`, dest]);
	return dest;
}

export async function scaleExact(src, dest, width, height) {
	await run("ffmpeg", ["-y", "-i", src, "-vf", `scale=${width}:${height}`, dest]);
	return dest;
}

export async function coverImage(src, dest, width, height) {
	await run("ffmpeg", [
		"-y", "-i", src,
		"-vf", `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`,
		dest,
	]);
	return dest;
}

export async function mergeMask(subject, mask, dest) {
	await run("ffmpeg", [
		"-y", "-i", subject, "-i", mask,
		"-filter_complex", "[1:v][0:v]scale2ref[m][base];[m]format=gray[mg];[base][mg]alphamerge",
		dest,
	]);
	return dest;
}

/** Put the original subject back on top of a painted plate, contained and centered. */
export async function pasteContained(plate, subject, dest, width, height) {
	await run("ffmpeg", [
		"-y", "-i", plate, "-i", subject,
		"-filter_complex",
		`[0:v]scale=${width}:${height}[bg];[1:v]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(main_w-overlay_w)/2:(main_h-overlay_h)/2`,
		dest,
	]);
	return dest;
}

export async function placeCutouts(plate, cutouts, layout, dest) {
	const args = ["-y", "-i", plate];
	for (const file of cutouts) args.push("-i", file);
	const filters = [];
	let last = "0:v";
	layout.forEach((box, index) => {
		const tag = `c${index}`;
		const next = index === layout.length - 1 ? "out" : `m${index}`;
		filters.push(`[${index + 1}:v]scale=${box.width}:${box.height}[${tag}]`);
		filters.push(`[${last}][${tag}]overlay=${box.x}:${box.y}[${next}]`);
		last = next;
	});
	args.push("-filter_complex", filters.join(";"), "-map", "[out]", dest);
	await run("ffmpeg", args);
	return dest;
}
