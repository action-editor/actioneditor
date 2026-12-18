/**
 * Speechless clip timeline: one vision caption per timestamp, and ffmpeg
 * scene-score logs for the windows a clip idea asked to refine.
 * The browser decides which times to read. This module does not invent a
 * 1-second scan of the whole file. lib/clip-timeline.ts mirrors the pure
 * parts (the walk, the keyframe policy, the scene windows) for a tab, and
 * test/clip-timeline.test.ts holds the two in lockstep.
 *
 * The walk resumes and persists: frames an earlier run captioned
 * (`existing`) are kept and their times not described again, and
 * `onMoments` gets the new frames MOMENT_CHUNK at a time, so a pre-empted
 * box loses one batch at most.
 */

/**
 * @typedef {{ caption: string, setting?: string, action?: string, mood?: string, camera?: string }} FrameDescription
 * @typedef {{ t: number, description: string, imageUrl?: string, structured?: FrameDescription }} TimelineFrame
 * @typedef {{ durationSec: number, frames: TimelineFrame[], sceneChanges: Array<{ t: number, score: number }>, existingCount: number, momentsError?: string, missedTimes?: number[] }} ClipTimeline
 */

import { spawn } from "node:child_process";
import { throwIfJobCancelled, trackChild } from "./job-cancel.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	extractJpegFrame,
	extractJpegFrameArgs,
	probeVideoDuration,
	scaleJpegLongSide,
} from "./ffmpeg-media.mjs";
import { uploadJobArtifact } from "./artifact-upload.mjs";
import { sourceCache } from "./source-cache.mjs";
import { visionStrideSec } from "./vision-density.mjs";
import { describeOneStillStructured } from "./vision-job.mjs";

const TIMELINE_LONG_SIDE = 768;
const MAX_TIMES = 120;
/** New captions per onMoments call. */
export const MOMENT_CHUNK = 8;
/** Two keyframes closer than this are one. */
export const KEYFRAME_MIN_GAP_SEC = 1.5;

export function coarseStepSec(durationSec) {
	if (!(durationSec > 0)) return 1;
	if (durationSec > 15 * 60) return 60;
	if (durationSec > 5 * 60) return 30;
	if (durationSec > 2 * 60) return 15;
	if (durationSec > 60) return 10;
	if (durationSec >= 30) return 5;
	if (durationSec >= 10) return 3;
	return 1;
}

export function coarseSampleTimes(durationSec) {
	if (!(durationSec > 0)) return [];
	const step = coarseStepSec(durationSec);
	const times = [];
	for (let t = 0; t < durationSec; t += step) {
		times.push(Math.round(t * 1000) / 1000);
		if (times.length >= MAX_TIMES) break;
	}
	return times;
}

/** showinfo pts_time + lavfi.scene_score. Same pairing as the app parser. */
export function sceneChangesFromLog(log, minScore = 0.3) {
	const changes = [];
	let pendingTime = null;
	for (const line of String(log ?? "").split("\n")) {
		const timeMatch = /pts_time:([0-9.]+)/.exec(line);
		const scoreMatch = /scene_score[=:]([0-9.]+)/.exec(line);
		if (timeMatch) pendingTime = Number(timeMatch[1]);
		if (!scoreMatch || pendingTime == null) continue;
		const score = Number(scoreMatch[1]);
		if (score >= minScore) {
			changes.push({
				t: Math.round(pendingTime * 1000) / 1000,
				score,
			});
		}
		pendingTime = null;
	}
	return changes;
}

/** "Every 5 seconds": 0, 5, 10… inside the video, MAX_TIMES at most (lib/clip-timeline.ts everySecTimes). */
export function everySecTimes(everySec, durationSec) {
	const step = typeof everySec === "number" ? everySec : Number(everySec);
	if (!Number.isFinite(step) || step <= 0) return [];
	const end = Math.max(0, Number(durationSec) || 0);
	const times = [];
	for (let t = 0; t <= end && times.length < MAX_TIMES; t += step) times.push(Math.round(t * 1000) / 1000);
	return times;
}

function finiteTimes(raw, limit = MAX_TIMES) {
	if (!Array.isArray(raw)) return [];
	const times = [];
	const seen = new Set();
	for (const value of raw) {
		const t = typeof value === "number" ? value : Number(value);
		if (!Number.isFinite(t) || t < 0) continue;
		const key = t.toFixed(3);
		if (seen.has(key)) continue;
		seen.add(key);
		times.push(Math.round(t * 1000) / 1000);
		if (times.length >= limit) break;
	}
	times.sort((a, b) => a - b);
	return times;
}

function finiteWindows(raw) {
	if (!Array.isArray(raw)) return [];
	const windows = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const fromSec = Number(item.fromSec);
		const toSec = Number(item.toSec);
		if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) {
			continue;
		}
		windows.push({ fromSec, toSec });
		if (windows.length >= 8) break;
	}
	return windows;
}

/** The longest a keyframe walk goes without a still: one every 1 to 4 s (lib/clip-timeline.ts keyframeFloorSec). */
export function keyframeFloorSec(durationSec) {
	return visionStrideSec(durationSec);
}

/**
 * The stills worth describing: every scene change, with a time within
 * `minGapSec` of a stronger one dropped, and between them as many evenly
 * spaced stills as keep every gap to keyframeFloorSec or less. No limit on the
 * count. A cut that close to the start stands in for the still at 0. Ascending
 * (lib/clip-timeline.ts keyframeTimes).
 */
export function keyframeTimes(opts) {
	const d = Number(opts.durationSec);
	const durationSec = Number.isFinite(d) && d > 0 ? d : 0;
	const gap = typeof opts.minGapSec === "number" && opts.minGapSec >= 0 ? opts.minGapSec : KEYFRAME_MIN_GAP_SEC;
	const round = (t) => Math.round(t * 1000) / 1000;
	const near = (kept, t) => kept.some((k) => Math.abs(k - t) < gap);
	const ranked = (Array.isArray(opts.sceneChanges) ? opts.sceneChanges : [])
		.map((change) => ({ t: Number(change?.t), score: Number(change?.score) || 0 }))
		.filter((change) => Number.isFinite(change.t) && change.t >= 0 && (durationSec === 0 || change.t <= durationSec))
		.sort((a, b) => b.score - a.score || a.t - b.t);
	const cuts = [];
	for (const change of ranked) {
		const t = round(change.t);
		if (!near(cuts, t)) cuts.push(t);
	}
	cuts.sort((a, b) => a - b);
	const step = keyframeFloorSec(durationSec);
	const out = [];
	const fill = (from, to) => {
		const parts = Math.ceil((to - from) / step - 1e-9);
		for (let i = 1; i < parts; i += 1) out.push(round(from + (i * (to - from)) / parts));
	};
	let last = 0;
	if (cuts.length && cuts[0] < gap) last = cuts[0];
	else out.push(0);
	for (const cut of cuts) {
		if (cut > last) fill(last, cut);
		out.push(cut);
		last = cut;
	}
	if (durationSec > last) fill(last, durationSec);
	return out;
}

/**
 * The windows the scene log reads: the whole file in equal windows of
 * `maxWindowSec` at most, or, when that would take more than `maxWindows`,
 * `maxWindows` longer ones. Contiguous, from 0 to the end
 * (lib/clip-timeline.ts sceneWindows).
 * @returns {Array<{ fromSec: number, toSec: number }>}
 */
export function sceneWindows(durationSec, maxWindows = 8, maxWindowSec = 600) {
	const d = Number(durationSec);
	if (!Number.isFinite(d) || d <= 0) return [];
	const most = Number.isFinite(maxWindows) && maxWindows >= 1 ? Math.floor(maxWindows) : 8;
	const longest = Number.isFinite(maxWindowSec) && maxWindowSec > 0 ? maxWindowSec : 600;
	const count = Math.min(most, Math.ceil(d / longest));
	const size = d / count;
	const edge = (i) => (i >= count ? d : Math.round(i * size * 1000) / 1000);
	const windows = [];
	for (let i = 0; i < count; i += 1) windows.push({ fromSec: edge(i), toSec: edge(i + 1) });
	return windows;
}

const DESCRIPTION_FIELDS = ["setting", "action", "mood", "camera"];

/** A time's key: milliseconds, so two times that round to the same 3 dp match. */
function timeKey(t) {
	return Math.round(t * 1000);
}

/**
 * A describer's answer → the caption, and the structured copy when it gave an object.
 * @returns {{ description: string, structured?: FrameDescription }}
 */
function readDescription(raw) {
	if (!raw || typeof raw !== "object") return { description: String(raw ?? "").trim() };
	const caption = typeof raw.caption === "string" ? raw.caption.trim() : "";
	/** @type {FrameDescription} */
	const structured = { caption };
	for (const key of DESCRIPTION_FIELDS) {
		const value = raw[key];
		if (typeof value === "string" && value.trim()) structured[key] = value.trim();
	}
	Object.assign(structured, describeDetails(raw));
	return { description: caption, structured };
}

/** The lists and on-screen text of a describe answer, cleaned like lib/clip-timeline.ts describeDetails. */
export function describeDetails(raw) {
	const out = {};
	if (!raw || typeof raw !== "object") return out;
	for (const key of ["people", "logos", "products"]) {
		const list = raw[key];
		if (!Array.isArray(list)) continue;
		const seen = new Set();
		const names = [];
		for (const item of list) {
			const name = typeof item === "string" ? item.replace(/\s+/g, " ").trim().slice(0, 120) : "";
			if (!name || seen.has(name.toLowerCase())) continue;
			seen.add(name.toLowerCase());
			names.push(name);
			if (names.length >= 12) break;
		}
		if (names.length) out[key] = names;
	}
	const text = typeof raw.onScreenText === "string" ? raw.onScreenText.replace(/\s+/g, " ").trim().slice(0, 500) : "";
	if (text) out.onScreenText = text;
	return out;
}

/**
 * Frames from an earlier run, cleaned: a time and a caption each, the first per time, in time order.
 * @returns {TimelineFrame[]}
 */
function seedFrames(raw) {
	if (!Array.isArray(raw)) return [];
	const byTime = new Map();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const t = item.t;
		const description = typeof item.description === "string" ? item.description.trim() : "";
		if (typeof t !== "number" || !Number.isFinite(t) || t < 0 || !description) continue;
		const key = timeKey(t);
		if (byTime.has(key)) continue;
		/** @type {TimelineFrame} */
		const frame = { t: key / 1000, description };
		if (typeof item.imageUrl === "string" && item.imageUrl) frame.imageUrl = item.imageUrl;
		const { structured } = readDescription(item.structured);
		if (structured) frame.structured = structured;
		byTime.set(key, frame);
	}
	return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/**
 * Describe `times` and/or collect scene changes inside `windows`.
 * `describeJpeg` and `sceneLog` are injected in tests. `describeJpeg`
 * answers with the caption or the whole describe object; an empty caption
 * adds no frame.
 *
 * `existing` frames (an earlier run's) are kept, and their times, matched
 * to 3 dp, count as done without a describe; one past `durationSec` is
 * dropped. `onMoments` gets each MOMENT_CHUNK newly captioned frames, then
 * the rest when the describing ends (also when it throws); a failing call
 * does not stop the run and comes back as `momentsError`.
 * @returns {Promise<ClipTimeline>}
 */
export async function buildClipTimeline(opts) {
	const durationSec = Number(opts.durationSec) || 0;
	const spaced = everySecTimes(opts.everySec, durationSec);
	const times = finiteTimes(
		Array.isArray(opts.times) && opts.times.length
			? opts.times
			: spaced.length
				? spaced
				: opts.windows?.length
					? []
					: coarseSampleTimes(durationSec),
		opts.allTimes ? Number.POSITIVE_INFINITY : MAX_TIMES,
	);
	const windows = finiteWindows(opts.windows);
	// A clip's existing frames come from its whole source file: none past its end.
	const seeded = seedFrames(opts.existing).filter((frame) => durationSec <= 0 || frame.t <= durationSec);
	const seen = new Set(seeded.map((frame) => timeKey(frame.t)));
	const todo = times.filter((t) => !seen.has(timeKey(t)));
	/** @type {TimelineFrame[]} */
	const fresh = [];
	const total = times.length + windows.length;
	let done = times.length - todo.length;
	if (done > 0) opts.onProgress?.({ done, total, message: `Resuming: ${done} already described` });
	/** @type {TimelineFrame[]} */
	let pending = [];
	/** @type {string | undefined} */
	let momentsError;
	/** Times the describer gave nothing usable for: reported, a later run tries them again. */
	const missedTimes = [];
	const flush = async () => {
		const batch = pending;
		pending = [];
		if (!batch.length || !opts.onMoments) return;
		try {
			await opts.onMoments(batch);
		} catch (error) {
			momentsError ??= (error instanceof Error ? error.message : String(error ?? "")) || "onMoments failed";
		}
	};
	try {
		for (const t of todo) {
			throwIfJobCancelled();
			done += 1;
			opts.onProgress?.({ done, total, message: `Describing ${t}s` });
			const jpeg = await opts.extractFrame(t);
			const { description, structured } = readDescription(await opts.describeJpeg(jpeg));
			if (!description) {
				missedTimes.push(t);
				continue;
			}
			/** @type {TimelineFrame} */
			const frame = { t, description };
			if (opts.keepImages && opts.uploadJpeg) {
				const imageUrl = await opts.uploadJpeg(jpeg, t);
				if (imageUrl) frame.imageUrl = imageUrl;
			}
			if (structured) frame.structured = structured;
			fresh.push(frame);
			pending.push(frame);
			if (pending.length >= MOMENT_CHUNK) await flush();
		}
	} catch (error) {
		// What was captioned before the failure (or the cancel) is the next run's `existing`.
		await flush();
		throw error;
	}
	await flush();
	const sceneChanges = [];
	for (const window of windows) {
		throwIfJobCancelled();
		done += 1;
		opts.onProgress?.({
			done,
			total,
			message: `Scene changes ${window.fromSec}s–${window.toSec}s`,
		});
		let log = "";
		try {
			log = await opts.sceneLog(window.fromSec, window.toSec);
		} catch {
			log = "";
		}
		sceneChanges.push(...sceneChangesFromLog(log));
	}
	const frames = [...seeded, ...fresh].sort((a, b) => a.t - b.t);
	/** @type {ClipTimeline} */
	const timeline = { durationSec, frames, sceneChanges, existingCount: seeded.length };
	if (momentsError !== undefined) timeline.momentsError = momentsError;
	if (missedTimes.length) timeline.missedTimes = missedTimes;
	return timeline;
}

function ffmpegStderr(args, timeoutMs = 0) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", ...args], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		trackChild(child);
		let stderr = "";
		const timer =
			timeoutMs > 0
				? setTimeout(() => {
						try {
							child.kill("SIGKILL");
						} catch {
							// gone
						}
					}, timeoutMs)
				: null;
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", (error) => {
			if (timer) clearTimeout(timer);
			reject(error);
		});
		child.on("exit", (code) => {
			if (timer) clearTimeout(timer);
			if (code === 0) resolve(stderr);
			else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-400)}`));
		});
	});
}

/**
 * One still from the video already on disk, so a long source file is not
 * written out again for every still; null when ffmpeg cannot take it there
 * (the caller falls back to extractJpegFrame and its retries).
 */
async function stillFromFile(videoPath, dir, t) {
	const out = join(dir, `still-${timeKey(t)}.jpg`);
	try {
		await ffmpegStderr(extractJpegFrameArgs(videoPath, out, { ss: t }), 60_000);
		return new Uint8Array(await readFile(out));
	} catch {
		return null;
	} finally {
		await rm(out, { force: true }).catch(() => {});
	}
}

async function uploadFrame(uploadUrl, jpeg, part) {
	if (!uploadUrl) return null;
	const u = new URL(uploadUrl);
	u.searchParams.set("part", part);
	u.searchParams.set("ext", "jpg");
	return uploadJobArtifact(u.toString(), jpeg, "image/jpeg");
}

/**
 * The clipTimeline job: download, probe, then buildClipTimeline with ffmpeg
 * stills, Qwen3-VL describes and ffmpeg scene logs. `opts.existing` and
 * `opts.onMoments` go to the walk as they are (resume and per-chunk saves).
 *
 * `opts.keyframes` (source_index_moments) reads the whole file in place of
 * asked times: a scene log over sceneWindows first, then one caption per
 * keyframeTimes (the cuts, then a floor), and the result carries the scan's
 * scene changes. `opts.image` takes the file as one still, captioned at 0.
 * `opts.stillPrefix` keeps the stills of several files in one job apart
 * (the upload names a still by its job and time).
 * @returns {Promise<ClipTimeline>}
 */
export async function runVisionClipTimeline(opts) {
	const videoUrl = String(opts.videoUrl ?? "").trim();
	if (!videoUrl) throw new Error("videoUrl is required");
	// One copy on the box's disk, resumed after a reset and shared with the
	// other passes (source-cache.mjs). The helpers below take its path.
	const src = await sourceCache().acquire({ ...(opts.file ?? {}), url: videoUrl });
	const videoPath = src.path;
	const videoBytes = videoPath;
	const image = opts.image === true;
	let dir = null;
	try {
		const durationSec = image ? 0 : await probeVideoDuration(videoBytes);
		dir = await mkdtemp(join(tmpdir(), "openreel-scene-"));
		/** A keyframe or image pass's own times, spacing and windows replace the asked ones. */
		const walk = (pass = {}) => buildClipTimeline({
			durationSec,
			times: opts.times,
			everySec: opts.everySec,
			windows: opts.windows,
			keepImages: opts.keepImages !== false,
			existing: opts.existing,
			onMoments: opts.onMoments,
			onProgress: opts.onProgress,
			...pass,
			extractFrame: async (t) => {
				const raw =
					(image ? null : await stillFromFile(videoPath, dir, t)) ??
					(await extractJpegFrame(videoBytes, { ss: t, durationSec }));
				return scaleJpegLongSide(raw, TIMELINE_LONG_SIDE);
			},
			describeJpeg: (jpeg) => describeOneStillStructured(jpeg),
			uploadJpeg: (jpeg, t) =>
				uploadFrame(
					opts.uploadUrl ?? null,
					jpeg,
					`${opts.stillPrefix ?? ""}t${t.toFixed(2).replace(".", "p")}`,
				),
			sceneLog: (fromSec, toSec) =>
				ffmpegStderr([
					"-hide_banner",
					"-copyts",
					"-ss",
					String(fromSec),
					"-to",
					String(toSec),
					"-i",
					videoPath,
					"-vf",
					"select='gt(scene,0.3)',showinfo",
					"-an",
					"-f",
					"null",
					"-",
				]).catch(() => ""),
		});
		if (image) return await walk({ times: [0], everySec: undefined, windows: [] });
		if (opts.keyframes !== true) return await walk();
		const scan = await walk({ times: [], everySec: undefined, windows: sceneWindows(durationSec) });
		const described = await walk({
			times: keyframeTimes({ durationSec, sceneChanges: scan.sceneChanges }),
			allTimes: true,
			everySec: undefined,
			windows: [],
		});
		return { ...described, sceneChanges: scan.sceneChanges };
	} finally {
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
		src.release();
	}
}
