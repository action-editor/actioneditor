/**
 * One still in memory: `{ data, width, height }`, packed RGB. A still is decoded
 * once and every model takes its own size from that copy in-process, because a
 * separate ffmpeg for each size took 44 percent of the index's time per still
 * (Casita file, 2026-11-04).
 */

import { spawn } from "node:child_process";
import { trackChild } from "./job-cancel.mjs";

const DECODE_TIMEOUT_MS = 120_000;

function isSpace(c) {
	return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
}

/** A binary PPM (P6), which is what ffmpeg writes below: the header carries the size. */
export function parsePpm(bytes) {
	if (bytes.length < 8 || bytes[0] !== 0x50 || bytes[1] !== 0x36) {
		throw new Error("the decoder did not return a picture");
	}
	let at = 2;
	const fields = [];
	while (fields.length < 3) {
		while (at < bytes.length && isSpace(bytes[at])) at += 1;
		if (bytes[at] === 0x23) {
			while (at < bytes.length && bytes[at] !== 0x0a) at += 1;
			continue;
		}
		let n = 0;
		let digits = 0;
		while (at < bytes.length && bytes[at] >= 0x30 && bytes[at] <= 0x39) {
			n = n * 10 + bytes[at] - 0x30;
			digits += 1;
			at += 1;
		}
		if (!digits) throw new Error("the decoder returned a bad picture header");
		fields.push(n);
	}
	at += 1;
	const [width, height, max] = fields;
	const size = width * height * 3;
	if (!width || !height || max !== 255 || bytes.length - at < size) {
		throw new Error("the decoder returned a short picture");
	}
	return { data: new Uint8Array(bytes.buffer, bytes.byteOffset + at, size), width, height };
}

const TO_PPM = ["-frames:v", "1", "-f", "image2pipe", "-c:v", "ppm", "-pix_fmt", "rgb24", "pipe:1"];

function runToBytes(args, input) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-v", "error", "-nostdin", ...args], {
			stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
		});
		trackChild(child);
		const chunks = [];
		let stderr = "";
		child.stdout.on("data", (d) => chunks.push(d));
		child.stderr.on("data", (d) => {
			stderr += String(d);
		});
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			reject(new Error(`ffmpeg timeout: ${stderr.slice(-300)}`));
		}, DECODE_TIMEOUT_MS);
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(Buffer.concat(chunks));
			else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-300)}`));
		});
		if (input) {
			// A decoder that quits early closes the pipe; its exit code says why.
			child.stdin.on("error", () => {});
			child.stdin.end(input);
		}
	});
}

/** An encoded image (JPEG, PNG, WebP and so on) as one in-memory still. */
export async function decodeImageBytes(bytes) {
	return parsePpm(await runToBytes(["-i", "pipe:0", ...TO_PPM], bytes));
}

export function videoFrameArgs(path, ss) {
	const seek = Number.isFinite(ss) && ss > 0 ? ["-ss", String(ss)] : [];
	return [...seek, "-i", path, ...TO_PPM];
}

/**
 * The frame at `ss`. A seek past the last frame decodes nothing, so like the
 * JPEG grab it falls back to the first frame, then the middle.
 */
export async function extractVideoFrame(path, { ss, durationSec } = {}) {
	const mid = typeof durationSec === "number" && durationSec > 0 ? durationSec / 2 : 0.5;
	let lastErr = null;
	for (const at of [ss, 0, mid]) {
		try {
			return parsePpm(await runToBytes(videoFrameArgs(path, at)));
		} catch (e) {
			lastErr = e;
		}
	}
	throw new Error(`could not decode a frame from the video (${lastErr?.message ?? "no frame"})`);
}

/** Which source pixels make one output pixel, and how much of each: a triangle filter as wide as the shrink. */
function axisWeights(from, to) {
	const scale = from / to;
	const support = Math.max(1, scale);
	const starts = new Int32Array(to);
	const counts = new Int32Array(to);
	const lists = [];
	for (let i = 0; i < to; i++) {
		const center = (i + 0.5) * scale;
		const first = Math.max(0, Math.floor(center - support));
		const last = Math.min(from - 1, Math.ceil(center + support) - 1);
		const weights = [];
		let sum = 0;
		for (let s = first; s <= last; s++) {
			const w = Math.max(0, 1 - Math.abs(s + 0.5 - center) / support);
			weights.push(w);
			sum += w;
		}
		starts[i] = first;
		counts[i] = weights.length;
		lists.push(Float32Array.from(weights, (w) => w / sum));
	}
	return { starts, counts, lists };
}

const axisCache = new Map();

function weightsFor(from, to) {
	const key = `${from}>${to}`;
	let row = axisCache.get(key);
	if (!row) {
		row = axisWeights(from, to);
		// Crops come in many sizes; the frame and model sizes are the ones worth keeping.
		if (axisCache.size >= 64) axisCache.clear();
		axisCache.set(key, row);
	}
	return row;
}

/** A stretched copy at exactly `w` by `h`, as ffmpeg's scale with no aspect handling did. */
export function resizeRgb(frame, w, h) {
	const { data, width, height } = frame;
	if (width === w && height === h) return data;
	const xs = weightsFor(width, w);
	const ys = weightsFor(height, h);
	const mid = new Float32Array(w * height * 3);
	for (let y = 0; y < height; y++) {
		const row = y * width * 3;
		const outRow = y * w * 3;
		for (let x = 0; x < w; x++) {
			const start = xs.starts[x];
			const count = xs.counts[x];
			const list = xs.lists[x];
			let r = 0;
			let g = 0;
			let b = 0;
			for (let k = 0; k < count; k++) {
				const p = row + (start + k) * 3;
				const wt = list[k];
				r += data[p] * wt;
				g += data[p + 1] * wt;
				b += data[p + 2] * wt;
			}
			const o = outRow + x * 3;
			mid[o] = r;
			mid[o + 1] = g;
			mid[o + 2] = b;
		}
	}
	const out = new Uint8Array(w * h * 3);
	const stride = w * 3;
	for (let y = 0; y < h; y++) {
		const start = ys.starts[y];
		const count = ys.counts[y];
		const list = ys.lists[y];
		const outRow = y * stride;
		for (let i = 0; i < stride; i++) {
			let v = 0;
			for (let k = 0; k < count; k++) v += mid[(start + k) * stride + i] * list[k];
			out[outRow + i] = v < 0 ? 0 : v > 255 ? 255 : v + 0.5;
		}
	}
	return out;
}

/** The box in frame pixels, kept inside the frame and at least 8 pixels each way where the frame allows. */
export function cropRgb(frame, box) {
	const { data, width, height } = frame;
	const w = Math.min(width, Math.max(8, Math.round(box.width)));
	const h = Math.min(height, Math.max(8, Math.round(box.height)));
	const x = Math.min(width - w, Math.max(0, Math.round(box.x)));
	const y = Math.min(height - h, Math.max(0, Math.round(box.y)));
	const out = new Uint8Array(w * h * 3);
	for (let row = 0; row < h; row++) {
		const from = ((y + row) * width + x) * 3;
		out.set(data.subarray(from, from + w * 3), row * w * 3);
	}
	return { data: out, width: w, height: h };
}

/** Scaled by `scale` into the top left of a black `side` square, in the detector's layout. */
export function letterboxRgb(frame, side, scale) {
	const w = Math.min(side, Math.max(2, Math.round(frame.width * scale)));
	const h = Math.min(side, Math.max(2, Math.round(frame.height * scale)));
	const scaled = resizeRgb(frame, w, h);
	const out = new Uint8Array(side * side * 3);
	for (let row = 0; row < h; row++) {
		out.set(scaled.subarray(row * w * 3, (row + 1) * w * 3), row * side * 3);
	}
	return out;
}
