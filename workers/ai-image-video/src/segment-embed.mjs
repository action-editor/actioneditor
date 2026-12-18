/**
 * Sentence windows on a box: CLIP ViT-B/32, the model and the recipe the
 * browser uses (packages/openreel-ui/services/browser-segments.ts), so a
 * file indexed here and one indexed in a tab are searched together. The same
 * 8-bit weights file, the same four frames a window, each made into the
 * model's input by the shared routine (clip-input.mjs), and the same
 * tokenizer (clip-tokenizer.mjs). A window's vector is the unit mean of its
 * frames' unit vectors.
 *
 * It runs on the CPU (about 30 ms a frame): the 8-bit graph gains nothing
 * from the card, and nothing else on the box has to stop for it.
 *
 * ffmpeg hands back the first frame at or after the time asked for; a
 * browser shows the frame that contains it. Asking 0.95 of a frame earlier
 * lands on the browser's frame (23 of 23 at 25 and 30 frames a second,
 * 2026-11-14).
 *
 * Weights, baked into the vision image (scripts/bake-vision-weights.sh):
 *   /opt/vision-index/clip-vit-b32-vision-q8.onnx
 *   /opt/vision-index/clip-vit-b32-text-q8.onnx
 *   /opt/vision-index/clip-vit-b32.tokenizer.json
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { clipInput } from "./clip-input.mjs";
import { CLIP_TEXT_MAX, createClipTokenizer } from "./clip-tokenizer.mjs";
import { probeVideoDuration } from "./ffmpeg-stills.mjs";
import { openOrtSession, ortBackends } from "./ort-session.mjs";
import { retryFileOnce, sourceCache } from "./source-cache.mjs";
import { extractVideoFrame } from "./still-image.mjs";
import { visionStrideSec } from "./vision-density.mjs";

const VISION_MODEL = process.env.CLIP_VISION_ONNX || "/opt/vision-index/clip-vit-b32-vision-q8.onnx";
const TEXT_MODEL = process.env.CLIP_TEXT_ONNX || "/opt/vision-index/clip-vit-b32-text-q8.onnx";
const TOKENIZER = process.env.CLIP_TOKENIZER_JSON || "/opt/vision-index/clip-vit-b32.tokenizer.json";

/** The name the app stores these rows under (lib/source-vision/segments.ts SEGMENT_CLIP_MODEL). */
export const SEGMENT_MODEL = "clip_vit_b32";
/** Times listed per window (the app's SEGMENT_FRAMES). */
const FRAMES = 8;
/** Frames embedded per window (the app's SEGMENT_EMBED_FRAMES). */
export const EMBED_FRAMES = 4;
const DIM = 512;
const SIDE = 224;
const NOT_ON_DISK = "the CLIP ViT-B/32 files are not on disk";

let visionSession = null;
let textSession = null;
let tokenizer = null;

export function videoEmbedReady() {
	return existsSync(VISION_MODEL);
}
export function textEmbedReady() {
	return existsSync(TEXT_MODEL) && existsSync(TOKENIZER);
}
/** Both halves: what a box reports as `segmentsClip` in its heartbeat. */
export function segmentsClipReady() {
	return videoEmbedReady() && textEmbedReady();
}

function roundSec(n) {
	return Number(n.toFixed(2));
}

export function segmentWindows(durationSec) {
	const dur = Math.max(0, Number(durationSec) || 0);
	if (dur <= 0) return [{ t0: 0, t1: 0, times: [0] }];
	const stride = visionStrideSec(dur);
	const windows = [];
	for (let i = 0; i * stride < dur; i++) {
		const t = i * stride;
		const t0 = roundSec(t);
		const t1 = roundSec(Math.min(dur, t + stride));
		const span = Math.max(t1 - t0, 0.05);
		const times = [];
		for (let i = 0; i < FRAMES; i++) {
			times.push(roundSec(Math.min(t1, t0 + (span * i) / FRAMES)));
		}
		windows.push({ t0, t1, times });
	}
	return windows.length ? windows : [{ t0: 0, t1: roundSec(dur), times: [0] }];
}

/** The frames of a window that are embedded: `count` spread over its listed times, first and last included. */
export function windowEmbedTimes(window, count = EMBED_FRAMES) {
	const times = window.times;
	if (times.length <= count) return [...new Set(times)];
	const out = [];
	for (let i = 0; i < count; i++) {
		out.push(times[Math.min(times.length - 1, Math.round((i * (times.length - 1)) / Math.max(1, count - 1)))]);
	}
	return [...new Set(out)];
}

/** The time to ask ffmpeg for so it hands back the frame a browser shows at `t`. */
export function browserFrameSeek(t, fps) {
	const rate = Number(fps);
	if (!(rate > 0)) return Math.max(0, t);
	return Math.max(0, Number((t - 0.95 / rate).toFixed(4)));
}

function unit(values) {
	let sum = 0;
	for (const n of values) sum += n * n;
	const norm = Math.sqrt(sum);
	if (!(norm > 0)) return Array.from(values);
	return Array.from(values, (n) => n / norm);
}

/** The unit mean of unit vectors: one window from its frames. */
export function meanUnit(vectors) {
	const sum = new Array(vectors[0]?.length ?? 0).fill(0);
	for (const v of vectors) for (let i = 0; i < sum.length; i++) sum[i] += v[i];
	return unit(sum);
}

/** Where the CLIP sessions run, for /readyz; null until a session opened. */
export function segmentBackend() {
	const now = ortBackends();
	return {
		vision: now["clip-vision"] ?? null,
		text: now["clip-text"] ?? now["clip-text-query"] ?? null,
		...(now.error ? { error: now.error } : {}),
	};
}

function output(session, out, name) {
	return out[session.outputNames.includes(name) ? name : session.outputNames[0]].data;
}

/** One picture (`{ data, width, height }`, packed RGB) as a unit vector. */
export async function embedPicture(frame) {
	const ort = await import("onnxruntime-node");
	if (!visionSession) visionSession = await openOrtSession(VISION_MODEL, { label: "clip-vision", wantCard: false });
	const tensor = new ort.Tensor("float32", clipInput(frame.data, frame.width, frame.height, 3), [1, 3, SIDE, SIDE]);
	const out = await visionSession.run({ [visionSession.inputNames[0]]: tensor });
	return unit(Array.from(output(visionSession, out, "image_embeds")).slice(0, DIM));
}

async function runTextSession(session, query) {
	const ort = await import("onnxruntime-node");
	if (!tokenizer) tokenizer = createClipTokenizer(JSON.parse(readFileSync(TOKENIZER, "utf8")));
	const ids = tokenizer(query).slice(0, CLIP_TEXT_MAX);
	const feeds = {};
	for (const name of session.inputNames) {
		const values = name.includes("mask") ? ids.map(() => 1n) : ids.map((n) => BigInt(n));
		feeds[name] = new ort.Tensor("int64", BigInt64Array.from(values), [1, ids.length]);
	}
	const out = await session.run(feeds);
	return unit(Array.from(output(session, out, "text_embeds")).slice(0, DIM));
}

async function embedText(query) {
	if (!textSession) textSession = await openOrtSession(TEXT_MODEL, { label: "clip-text", wantCard: false });
	return runTextSession(textSession, query);
}

/**
 * The text encoder outside the job loop, for a search query while the
 * replica's one job slot holds an hours-long index
 * (POST /control/embed-text in workers/vision/src/server.mjs). Its own session:
 * an index pass releasing its sessions (releaseEmbedSession) never closes it
 * under a query. One query at a time.
 */
let queryCpuSession = null;
let queryChain = Promise.resolve();

export function embedQueryNow(query) {
	const run = queryChain.then(async () => {
		if (!queryCpuSession) {
			queryCpuSession = await openOrtSession(TEXT_MODEL, { label: "clip-text-query", wantCard: false });
		}
		return runTextSession(queryCpuSession, query);
	});
	queryChain = run.catch(() => {});
	return run;
}

/** runSegmentQuery for the control route: the same reply, on the query session. */
export async function runSegmentQueryNow(args = {}) {
	const query = String(args.query ?? "").trim();
	if (!query) return { ok: false, error: "query required" };
	if (!textEmbedReady()) return { ok: false, error: NOT_ON_DISK };
	const embedding = await embedQueryNow(query);
	return { ok: true, embedding, model: SEGMENT_MODEL };
}

export async function releaseEmbedSession() {
	const closing = [visionSession, textSession];
	visionSession = null;
	textSession = null;
	for (const session of closing) {
		if (session?.release) await session.release().catch(() => {});
	}
}

/** Frames a second of the first video stream, or 0 when it cannot be read. */
function probeFrameRate(path) {
	return new Promise((resolve) => {
		const child = spawn(
			"ffprobe",
			["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate,r_frame_rate", "-of", "csv=p=0", path],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		let out = "";
		child.stdout.on("data", (d) => {
			out += String(d);
		});
		child.on("error", () => resolve(0));
		child.on("close", () => resolve(parseFrameRate(out)));
	});
}

/** "30000/1001,30000/1001" (ffprobe's csv) as a number; the average rate first, then the nominal one. */
export function parseFrameRate(text) {
	for (const part of String(text).split(/[,\s]+/)) {
		const m = /^(\d+)(?:\/(\d+))?$/.exec(part.trim());
		if (!m) continue;
		const rate = Number(m[1]) / Number(m[2] ?? 1);
		if (Number.isFinite(rate) && rate > 0 && rate < 1000) return rate;
	}
	return 0;
}

/** `provider::fileId`, the key `args.resume.windows` and the app's persist layer use. */
function fileKey(file) {
	const provider = String(file?.provider ?? "").trim();
	const fileId = String(file?.fileId ?? "").trim();
	return provider && fileId ? `${provider}::${fileId}` : "";
}

/**
 * The window starts `args.resume.windows[provider::fileId]` says a previous
 * holder already saved for this file (lib/fleet/vision-replica.ts builds it
 * from the running result's `doneWindows`). Rounded like segmentWindows, so
 * a start compares equal to the window it names.
 */
export function resumeWindowList(resume, file) {
	const key = fileKey(file);
	const table = resume && typeof resume === "object" ? resume.windows : null;
	const list = key && table && typeof table === "object" ? table[key] : null;
	if (!Array.isArray(list)) return [];
	return list.filter((n) => typeof n === "number" && Number.isFinite(n)).map(roundSec);
}

/**
 * Embed one file's windows. `hooks.skipWindows` (a Set of window starts) are
 * left out as already saved; `hooks.onWindow({ file, window, index, total,
 * durationSec })` runs after each embedded window, so the caller can report
 * progress and save as it goes.
 */
async function indexOne(file, hooks = {}) {
	if (!videoEmbedReady()) {
		return { provider: file.provider, fileId: file.fileId, error: NOT_ON_DISK };
	}
	// One copy on the box's disk, shared with the other passes (source-cache.mjs).
	const src = await sourceCache().acquire(file);
	try {
		const videoPath = src.path;
		const durationSec = await probeVideoDuration(videoPath);
		const fps = await probeFrameRate(videoPath);
		const windows = segmentWindows(durationSec);
		const skip = hooks.skipWindows instanceof Set ? hooks.skipWindows : new Set();
		const encoded = [];
		let resumedWindows = 0;
		for (let index = 0; index < windows.length; index++) {
			const window = windows[index];
			if (skip.has(window.t0)) {
				resumedWindows += 1;
				continue;
			}
			const vectors = [];
			for (const t of windowEmbedTimes(window)) {
				// Like the tab, never past the last frame.
				const at = durationSec > 0 ? Math.min(t, Math.max(0, durationSec - 0.05)) : 0;
				vectors.push(await embedPicture(await extractVideoFrame(videoPath, { ss: browserFrameSeek(at, fps), durationSec })));
			}
			const done = { t0: window.t0, t1: window.t1, embedding: meanUnit(vectors) };
			encoded.push(done);
			if (typeof hooks.onWindow === "function") {
				await hooks.onWindow({ file, window: done, index, total: windows.length, durationSec });
			}
		}
		return {
			provider: file.provider,
			fileId: file.fileId,
			durationSec,
			model: SEGMENT_MODEL,
			windows: encoded,
			windowCount: windows.length,
			resumedWindows,
		};
	} finally {
		src.release();
	}
}

/**
 * `hooks.onFile(result)` runs after each file's windows are encoded. When it
 * answers true the app saved them (vision-dispatch.mjs segmentChunk), and the
 * done result carries only that file's summary with `chunked: true`, so the
 * app's done handler does not write the rows twice.
 */
export async function runSegmentIndex(args = {}, hooks = {}) {
	const files = Array.isArray(args.files) ? args.files : [];
	if (!files.length) return { ok: false, error: "files required" };
	const index = typeof hooks.indexOne === "function" ? hooks.indexOne : indexOne;
	if (index === indexOne && !videoEmbedReady()) {
		return { ok: false, error: NOT_ON_DISK };
	}
	const out = [];
	let chunked = false;
	for (const file of files) {
		try {
			// One more try after a network error, skipping the windows the
			// first try already handed on, so none is sent twice.
			const handed = new Set(resumeWindowList(args.resume, file));
			const result = await retryFileOnce(file.name || file.fileId, () =>
				index(file, {
					skipWindows: new Set(handed),
					onWindow: async (info) => {
						handed.add(info.window.t0);
						if (typeof hooks.onWindow === "function") await hooks.onWindow(info);
					},
				}),
			);
			if (typeof hooks.onFile === "function" && (await hooks.onFile(result)) === true) {
				chunked = true;
				out.push({
					provider: result.provider,
					fileId: result.fileId,
					durationSec: result.durationSec,
					windowCount: result.windowCount ?? result.windows?.length ?? 0,
					resumedWindows: result.resumedWindows ?? 0,
					chunked: true,
				});
			} else {
				out.push(result);
			}
		} catch (e) {
			// A refused save (vision-dispatch.mjs marks it) means this box no
			// longer holds the job: stop, the holder finishes the pass.
			if (e?.stopPass === true) throw e;
			out.push({
				provider: file.provider,
				fileId: file.fileId,
				error: e?.message ?? String(e),
			});
		}
	}
	return chunked ? { ok: true, chunked: true, model: SEGMENT_MODEL, files: out } : { ok: true, model: SEGMENT_MODEL, files: out };
}

export async function runSegmentQuery(args = {}) {
	const query = String(args.query ?? "").trim();
	if (!query) return { ok: false, error: "query required" };
	if (!textEmbedReady()) return { ok: false, error: NOT_ON_DISK };
	const embedding = await embedText(query);
	return { ok: true, embedding, model: SEGMENT_MODEL };
}

/**
 * Run a segment job and close its sessions after. CLIP is on the CPU, so
 * Chrome, Comfy and the language model keep the card and stay up; the pool
 * is taken only so the callers did not have to change.
 */
export async function withSegmentGpu(_pool, fn) {
	try {
		return await fn();
	} finally {
		await releaseEmbedSession();
	}
}
