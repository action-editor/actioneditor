/**
 * On-screen text for the vision index: PP-OCRv4 mobile detection (line boxes)
 * and recognition (what each line says). CPU ONNX, no Comfy, no CUDA.
 * Two recognizers: the multilingual one reads CJK and Latin but drops English
 * word spaces; the English one keeps them. Latin lines use the English read.
 *
 * Video is decoded once at ocrStepSec into raw RGB, so text that is on screen
 * for under a second is still seen. Lines that repeat frame to frame are
 * merged into one span with a start and an end.
 */

import { onnxCardWanted, openOrtSession } from "./ort-session.mjs";
import { addStepTime, step } from "./step-timer.mjs";
import { ocrStepSec } from "./vision-density.mjs";
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { optPath } from "./opt-path.mjs";

const DET_NAME = "ppocr-v4-det.onnx";
const REC_NAME = "ppocr-v4-rec.onnx";
const KEYS_NAME = "ppocr-keys-v1.txt";
const EN_REC_NAME = "ppocr-v3-en-rec.onnx";
const EN_KEYS_NAME = "ppocr-en-dict.txt";

/** Pinned sources. RapidOCR ONNX exports and PaddleOCR's dictionary (Apache-2.0). */
export const TEXT_OCR_FILES = [
	{
		name: DET_NAME,
		url: "https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx",
		minBytes: 4_000_000,
	},
	{
		name: REC_NAME,
		url: "https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx",
		minBytes: 10_000_000,
	},
	{
		name: KEYS_NAME,
		url: "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/8cce9b6fd7ccb50226d0c38f94054d81c29b8184/ppocr/utils/ppocr_keys_v1.txt",
		minBytes: 20_000,
	},
	{
		name: EN_REC_NAME,
		url: "https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173/PP-OCRv3/en_PP-OCRv3_rec_infer.onnx",
		minBytes: 8_000_000,
	},
	{
		name: EN_KEYS_NAME,
		url: "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/8cce9b6fd7ccb50226d0c38f94054d81c29b8184/ppocr/utils/en_dict.txt",
		minBytes: 150,
	},
];

/** Images bake into /opt/vision-index. A CPU studio without root uses ~/ec-models. */
export function textOcrDirs() {
	return [
		process.env.VISION_TEXT_DIR,
		optPath("/opt/vision-index"),
		join(homedir(), "ec-models", "vision-index"),
	].filter(Boolean);
}

function complete(dir) {
	return TEXT_OCR_FILES.every((f) => {
		try {
			return statSync(join(dir, f.name)).size >= f.minBytes;
		} catch {
			return false;
		}
	});
}

export function textOcrDir() {
	return textOcrDirs().find((dir) => complete(dir)) ?? null;
}

export function textOcrReady() {
	return textOcrDir() !== null;
}

function writableDir(dir) {
	try {
		mkdirSync(dir, { recursive: true });
		accessSync(dir, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Download the three OCR files when no directory has them. Older images and
 * the CPU studio call this on boot. Never throws; returns the ready dir.
 */
export async function ensureTextOcrWeights() {
	const ready = textOcrDir();
	if (ready) return ready;
	const dir = textOcrDirs().find((d) => writableDir(d));
	if (!dir) return null;
	try {
		for (const f of TEXT_OCR_FILES) {
			const dest = join(dir, f.name);
			if (existsSync(dest) && statSync(dest).size >= f.minBytes) continue;
			const res = await fetch(f.url, { signal: AbortSignal.timeout(300_000) });
			if (!res.ok) throw new Error(`${f.name}: HTTP ${res.status}`);
			const bytes = Buffer.from(await res.arrayBuffer());
			if (bytes.length < f.minBytes) throw new Error(`${f.name}: ${bytes.length} bytes`);
			writeFileSync(`${dest}.partial`, bytes);
			renameSync(`${dest}.partial`, dest);
		}
		console.log(`[text-ocr] weights ready in ${dir}`);
		return dir;
	} catch (e) {
		console.warn("[text-ocr] weight download failed:", e?.message ?? e);
		return null;
	}
}

// ── Detection (DBNet) ────────────────────────────────────────────────────

const DET_MAX_SIDE = 960;
const DET_BIN_THRESH = 0.3;
const DET_BOX_THRESH = 0.6;
const DET_UNCLIP = 1.6;
/** Lines shorter than this share of frame height are unreadable at clip size. */
const TEXT_MIN_HEIGHT_FRAC = 0.01;
const MAX_TEXT_BOXES = 40;

/**
 * DBNet probability map → axis-aligned text line boxes in frame pixels.
 * Each 4-connected blob above the binary threshold is one line. DBNet
 * predicts a shrunk core, so each box is grown by area * unclip / perimeter.
 */
export function textBoxesFromProbMap(prob, mapW, mapH, opts) {
	const { frameW, frameH } = opts;
	const thresh = opts.thresh ?? DET_BIN_THRESH;
	const boxThresh = opts.boxThresh ?? DET_BOX_THRESH;
	const unclip = opts.unclip ?? DET_UNCLIP;
	const sx = frameW / mapW;
	const sy = frameH / mapH;
	const minHeight = Math.max(4, frameH * TEXT_MIN_HEIGHT_FRAC);
	const seen = new Uint8Array(mapW * mapH);
	const stack = new Int32Array(mapW * mapH);
	const boxes = [];
	for (let start = 0; start < prob.length; start++) {
		if (seen[start] || prob[start] <= thresh) continue;
		let top = 0;
		stack[top++] = start;
		seen[start] = 1;
		let minX = mapW;
		let minY = mapH;
		let maxX = -1;
		let maxY = -1;
		let sum = 0;
		let count = 0;
		while (top > 0) {
			const p = stack[--top];
			const x = p % mapW;
			const y = (p - x) / mapW;
			sum += prob[p];
			count += 1;
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
			if (x > 0 && !seen[p - 1] && prob[p - 1] > thresh) {
				seen[p - 1] = 1;
				stack[top++] = p - 1;
			}
			if (x < mapW - 1 && !seen[p + 1] && prob[p + 1] > thresh) {
				seen[p + 1] = 1;
				stack[top++] = p + 1;
			}
			if (y > 0 && !seen[p - mapW] && prob[p - mapW] > thresh) {
				seen[p - mapW] = 1;
				stack[top++] = p - mapW;
			}
			if (y < mapH - 1 && !seen[p + mapW] && prob[p + mapW] > thresh) {
				seen[p + mapW] = 1;
				stack[top++] = p + mapW;
			}
		}
		const w = maxX - minX + 1;
		const h = maxY - minY + 1;
		if (Math.min(w, h) < 3) continue;
		const score = sum / count;
		if (score < boxThresh) continue;
		const grow = (w * h * unclip) / (2 * (w + h));
		const x1 = Math.max(0, (minX - grow) * sx);
		const y1 = Math.max(0, (minY - grow) * sy);
		const x2 = Math.min(frameW, (maxX + 1 + grow) * sx);
		const y2 = Math.min(frameH, (maxY + 1 + grow) * sy);
		if (y2 - y1 < minHeight) continue;
		boxes.push({ x: x1, y: y1, width: x2 - x1, height: y2 - y1, score });
	}
	boxes.sort((a, b) => b.width * b.height - a.width * a.height);
	return boxes.slice(0, MAX_TEXT_BOXES);
}

/** Bilinear sample of an RGB region into a BGR, mean/std 0.5 CHW tensor. */
function bgrTensor(rgb, srcW, srcH, region, outW, outH, padW = outW) {
	const tensor = new Float32Array(3 * outH * padW);
	const plane = outH * padW;
	const sx = region.width / outW;
	const sy = region.height / outH;
	for (let y = 0; y < outH; y++) {
		const fy = Math.min(srcH - 1, Math.max(0, region.y + (y + 0.5) * sy - 0.5));
		const y0 = Math.floor(fy);
		const y1 = Math.min(srcH - 1, y0 + 1);
		const wy = fy - y0;
		for (let x = 0; x < outW; x++) {
			const fx = Math.min(srcW - 1, Math.max(0, region.x + (x + 0.5) * sx - 0.5));
			const x0 = Math.floor(fx);
			const x1 = Math.min(srcW - 1, x0 + 1);
			const wx = fx - x0;
			const o = y * padW + x;
			for (let c = 0; c < 3; c++) {
				const a = rgb[(y0 * srcW + x0) * 3 + c];
				const b = rgb[(y0 * srcW + x1) * 3 + c];
				const d = rgb[(y1 * srcW + x0) * 3 + c];
				const e = rgb[(y1 * srcW + x1) * 3 + c];
				const v = (a * (1 - wx) + b * wx) * (1 - wy) + (d * (1 - wx) + e * wx) * wy;
				tensor[(2 - c) * plane + o] = (v / 255 - 0.5) / 0.5;
			}
		}
	}
	return tensor;
}

// ── Recognition (SVTR-LCNet, CTC) ────────────────────────────────────────

const REC_HEIGHT = 48;
const REC_MIN_WIDTH = 320;
const REC_MAX_WIDTH = 1600;
/** Recognized lines below this mean character confidence are dropped. */
export const TEXT_MIN_CONFIDENCE = 0.6;

/**
 * Greedy CTC over [T, C] softmax rows. Class 0 is blank, classes 1..N are
 * the dictionary, and the last class is a space. Repeats collapse.
 */
export function ctcDecode(probs, steps, classes, keys) {
	let text = "";
	let confSum = 0;
	let chars = 0;
	let prev = -1;
	for (let t = 0; t < steps; t++) {
		let best = 0;
		let bestP = -1;
		const row = t * classes;
		for (let c = 0; c < classes; c++) {
			const p = probs[row + c];
			if (p > bestP) {
				bestP = p;
				best = c;
			}
		}
		if (best !== 0 && best !== prev) {
			const ch = best === classes - 1 && best > keys.length ? " " : keys[best - 1];
			if (ch !== undefined) {
				text += ch;
				confSum += bestP;
				chars += 1;
			}
		}
		prev = best;
	}
	return { text: text.trim(), confidence: chars ? confSum / chars : 0 };
}

let sessions = null;

async function loadSessions() {
	if (sessions) return sessions;
	const dir = textOcrDir();
	if (!dir) return null;
	const ort = await import("onnxruntime-node");
	const wantCard = onnxCardWanted();
	const [det, rec, enRec] = await step("session.load", () =>
		Promise.all([
			openOrtSession(join(dir, DET_NAME), { label: "ocr-det", wantCard }),
			openOrtSession(join(dir, REC_NAME), { label: "ocr-rec", wantCard }),
			openOrtSession(join(dir, EN_REC_NAME), { label: "ocr-en-rec", wantCard }),
		]),
	);
	const readKeys = (name) => {
		const keys = readFileSync(join(dir, name), "utf8").split(/\r?\n/);
		if (keys.at(-1) === "") keys.pop();
		return keys;
	};
	sessions = { ort, det, rec, enRec, keys: readKeys(KEYS_NAME), enKeys: readKeys(EN_KEYS_NAME) };
	return sessions;
}

function detSize(frameW, frameH) {
	const scale = Math.min(1, DET_MAX_SIDE / Math.max(frameW, frameH));
	const round32 = (v) => Math.max(32, Math.round((v * scale) / 32) * 32);
	return { w: round32(frameW), h: round32(frameH) };
}

/** Multilingual read for CJK and other scripts; English read for Latin lines. */
export function pickRead(multi, english) {
	if (/[^\x20-\x7e]/.test(multi.text)) return multi;
	if (english.text && english.confidence >= TEXT_MIN_CONFIDENCE) return english;
	return multi;
}

/** Text lines (box + what it says) on one RGB frame. */
export async function readFrameText(rgb, frameW, frameH) {
	const s = await loadSessions();
	if (!s) return [];
	const { w, h } = detSize(frameW, frameH);
	const full = { x: 0, y: 0, width: frameW, height: frameH };
	const detOut = await step("ocr.detect", () =>
		s.det.run({
			[s.det.inputNames[0]]: new s.ort.Tensor("float32", bgrTensor(rgb, frameW, frameH, full, w, h), [1, 3, h, w]),
		}),
	);
	const map = detOut[s.det.outputNames[0]];
	const mapH = map.dims[map.dims.length - 2];
	const mapW = map.dims[map.dims.length - 1];
	const boxes = textBoxesFromProbMap(map.data, mapW, mapH, { frameW, frameH });
	const lines = [];
	for (const box of boxes) {
		const contentW = Math.max(
			8,
			Math.min(REC_MAX_WIDTH, Math.ceil((REC_HEIGHT * box.width) / Math.max(1, box.height))),
		);
		const padW = Math.max(REC_MIN_WIDTH, contentW);
		const input = new s.ort.Tensor(
			"float32",
			bgrTensor(rgb, frameW, frameH, box, contentW, REC_HEIGHT, padW),
			[1, 3, REC_HEIGHT, padW],
		);
		const decode = async (session, keys) => {
			const out = (await step("ocr.read", () => session.run({ [session.inputNames[0]]: input })))[session.outputNames[0]];
			return ctcDecode(out.data, out.dims[1], out.dims[2], keys);
		};
		const read = pickRead(await decode(s.rec, s.keys), await decode(s.enRec, s.enKeys));
		// DBNet also fires on faces and texture; those read as nothing.
		if (!read.text || read.confidence < TEXT_MIN_CONFIDENCE) continue;
		lines.push({ ...box, text: read.text, textScore: read.confidence });
	}
	return lines;
}

// ── Spans ────────────────────────────────────────────────────────────────

const SPAN_IOU = 0.5;
/** Frames a line may go unseen (blur, a missed detect) before its span ends. */
const SPAN_GAP_FRAMES = 1;

function iou(a, b) {
	const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
	const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
	if (w <= 0 || h <= 0) return 0;
	const inter = w * h;
	return inter / (a.width * a.height + b.width * b.height - inter);
}

function normalizeText(s) {
	return String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Levenshtein ratio on normalized text: OCR flickers a character or two. */
export function textSimilarity(a, b) {
	const x = normalizeText(a);
	const y = normalizeText(b);
	if (x === y) return 1;
	if (!x.length || !y.length) return 0;
	const prev = new Array(y.length + 1);
	for (let j = 0; j <= y.length; j++) prev[j] = j;
	for (let i = 1; i <= x.length; i++) {
		let last = prev[0];
		prev[0] = i;
		for (let j = 1; j <= y.length; j++) {
			const tmp = prev[j];
			prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (x[i - 1] === y[j - 1] ? 0 : 1));
			last = tmp;
		}
	}
	return 1 - prev[y.length] / Math.max(x.length, y.length);
}

/**
 * Merge per-frame lines into spans. A line continues a span when its box
 * overlaps and it says the same thing; a new caption in the same place starts
 * a new span. `step` is seconds between frames.
 */
export function buildTextSpans(frames, step, frameW, frameH) {
	const tracker = createTextSpanTracker(step, frameW, frameH);
	for (const frame of frames) tracker.add(frame);
	return tracker.finish();
}

/**
 * buildTextSpans a frame at a time, for a pass that saves as it reads.
 * `drain(t, maxOpenSec)` hands over the finished spans, ending any line that
 * has been on screen maxOpenSec (it carries on as a new span), and
 * `safeSec(next)` is where a re-read must start to rebuild every span still
 * open: the saved spans before it are complete.
 */
export function createTextSpanTracker(step, frameW, frameH) {
	const open = [];
	let closed = [];
	const row = (s) => ({
		tSec: s.start,
		tEndSec: s.end + step,
		text: s.text,
		textScore: s.textScore,
		score: s.scoreSum / s.seen,
		box: s.box,
		frameWidth: frameW,
		frameHeight: frameH,
	});
	const take = () => {
		const out = closed.sort((a, b) => a.start - b.start).map(row);
		closed = [];
		return out;
	};
	return {
		add(frame) {
			const used = new Set();
			for (const line of frame.lines) {
				let match = null;
				for (const span of open) {
					if (used.has(span)) continue;
					if (iou(span.last, line) < SPAN_IOU) continue;
					if (textSimilarity(span.text, line.text) < 0.8) continue;
					match = span;
					break;
				}
				if (match) {
					used.add(match);
					match.end = frame.t;
					match.last = line;
					const x = Math.min(match.box.x, line.x);
					const y = Math.min(match.box.y, line.y);
					match.box = {
						x,
						y,
						width: Math.max(match.box.x + match.box.width, line.x + line.width) - x,
						height: Math.max(match.box.y + match.box.height, line.y + line.height) - y,
					};
					match.scoreSum += line.score;
					match.seen += 1;
					if (line.textScore > match.textScore) {
						match.text = line.text;
						match.textScore = line.textScore;
					}
				} else {
					const span = {
						start: frame.t,
						end: frame.t,
						last: line,
						box: { x: line.x, y: line.y, width: line.width, height: line.height },
						text: line.text,
						textScore: line.textScore,
						scoreSum: line.score,
						seen: 1,
					};
					open.push(span);
					used.add(span);
				}
			}
			for (let i = open.length - 1; i >= 0; i--) {
				if (frame.t - open[i].end > step * (SPAN_GAP_FRAMES + 0.5)) {
					closed.push(open[i]);
					open.splice(i, 1);
				}
			}
		},
		drain(t, maxOpenSec) {
			for (let i = open.length - 1; i >= 0; i--) {
				if (t - open[i].start >= maxOpenSec) {
					closed.push(open[i]);
					open.splice(i, 1);
				}
			}
			return take();
		},
		safeSec(next) {
			return open.reduce((min, span) => Math.min(min, span.start), next);
		},
		finish() {
			closed.push(...open);
			open.length = 0;
			return take();
		},
	};
}

// ── Decoding ─────────────────────────────────────────────────────────────

const TEXT_MAX_SIDE = 1280;

function probe(path) {
	return new Promise((resolve) => {
		const child = spawn("ffprobe", [
			"-v", "error",
			"-select_streams", "v:0",
			"-show_entries", "stream=width,height:stream_side_data=rotation:stream_tags=rotate",
			"-of", "json",
			path,
		]);
		let out = "";
		child.stdout?.on("data", (d) => {
			out += String(d);
		});
		child.on("error", () => resolve(null));
		child.on("exit", () => {
			try {
				const s = JSON.parse(out).streams?.[0] ?? {};
				let w = Number(s.width) || 0;
				let h = Number(s.height) || 0;
				const rot = Math.abs(
					Number(s.side_data_list?.find((d) => d.rotation != null)?.rotation ?? s.tags?.rotate ?? 0),
				);
				if (rot === 90 || rot === 270) [w, h] = [h, w];
				resolve(w && h ? { width: w, height: h } : null);
			} catch {
				resolve(null);
			}
		});
	});
}

function outputSize(w, h) {
	const scale = Math.min(1, TEXT_MAX_SIDE / Math.max(w, h));
	const even = (v) => Math.max(2, Math.round((v * scale) / 2) * 2);
	return { width: even(w), height: even(h) };
}

/** OCR frames between two saves of a long read. */
export const TEXT_BATCH_FRAMES = 300;

/**
 * Every line of on-screen text in a video, as spans. One ffmpeg process
 * streams raw RGB at one frame every ocrStepSec, with no limit on the count.
 * [] without weights. `opts.startSec` starts part way through a file;
 * `opts.onBatch(spans, safeSec)` gets the finished spans as the read goes, and
 * the read then returns [] (createTextSpanTracker says what safeSec means).
 */
export async function indexVideoText(bytes, durationSec, onProgress, opts = {}) {
	if (!textOcrReady()) return [];
	const startSec = Math.max(0, Number(opts.startSec) || 0);
	if (startSec > 0 && durationSec > 0 && startSec >= durationSec) return [];
	const onBatch = typeof opts.onBatch === "function" ? opts.onBatch : null;
	const dir = await mkdtemp(join(tmpdir(), "vixt-"));
	// A path on disk (source-cache.mjs) is read where it is.
	const input = typeof bytes === "string" ? bytes : join(dir, "in.bin");
	try {
		if (typeof bytes !== "string") await writeFile(input, bytes);
		const src = await probe(input);
		if (!src) return [];
		const { width, height } = outputSize(src.width, src.height);
		const step = ocrStepSec(durationSec);
		const fps = 1 / step;
		const frameBytes = width * height * 3;
		const child = spawn("ffmpeg", [
			"-v", "error",
			...(startSec > 0 ? ["-ss", String(startSec)] : []),
			"-i", input,
			"-vf", `fps=${fps.toFixed(4)},scale=${width}:${height}`,
			"-pix_fmt", "rgb24",
			"-f", "rawvideo",
			"pipe:1",
		], { stdio: ["ignore", "pipe", "pipe"] });
		child.stderr?.resume();
		const expected = Math.max(1, Math.ceil(((durationSec || 1) - startSec) * fps));
		const tracker = createTextSpanTracker(step, width, height);
		let pending = Buffer.alloc(0);
		let index = 0;
		// What is left of a text pass once detect, read and save are counted is
		// this wait for ffmpeg's next frame.
		let frameFrom = performance.now();
		const work = (async () => {
			for await (const chunk of child.stdout) {
				pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
				while (pending.length >= frameBytes) {
					const rgb = pending.subarray(0, frameBytes);
					pending = pending.subarray(frameBytes);
					const t = startSec + index * step;
					index += 1;
					addStepTime("ocr.frame", performance.now() - frameFrom);
					const lines = await readFrameText(rgb, width, height);
					tracker.add({ t, lines });
					if (onBatch && index % TEXT_BATCH_FRAMES === 0) {
						const spans = tracker.drain(t, TEXT_BATCH_FRAMES * step);
						await onBatch(spans, tracker.safeSec(t + step));
					}
					if (index % 20 === 0) {
						await onProgress?.({
							progress: 96,
							message: `Reading on-screen text ${index} of ~${expected}`,
							value: index,
							max: expected,
						});
					}
					frameFrom = performance.now();
				}
			}
		})();
		const exited = new Promise((resolve) => child.on("exit", resolve));
		await work;
		await exited;
		if (!onBatch) return tracker.finish();
		await onBatch(tracker.finish(), Math.max(durationSec || 0, startSec + index * step));
		return [];
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** On-screen text in one still image (already raw RGB at its own size). */
export async function indexImageText(rgb, width, height) {
	if (!textOcrReady()) return [];
	const lines = await readFrameText(rgb, width, height);
	return buildTextSpans([{ t: 0, lines }], 0, width, height);
}
