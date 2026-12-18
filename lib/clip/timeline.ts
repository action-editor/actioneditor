/**
 * The pure parts of a scene timeline (media_understand with clipTimeline),
 * shared by the tab handler (packages/actioneditor-editor/services/browser-clip-timeline.ts)
 * and mirrored from the box's workers/ai-image-video/src/vision-clip-timeline.mjs
 * (test/clip-timeline.test.ts holds the two in lockstep): which times are
 * described, which windows are scanned for cuts, which times are keyframes,
 * and the walk itself with the frame, caption and scene work injected.
 *
 * The walk resumes and persists: frames an earlier run captioned
 * (`existing`) are kept and their times not described again, and
 * `onMoments` gets the new frames MOMENT_CHUNK at a time, so a run that is
 * cut short loses one batch at most.
 *
 * The scene score is ffmpeg's `select=scene` one (libavfilter/f_select.c):
 * the mean absolute difference of two consecutive frames in 8-bit units,
 * taken against the previous difference, over 100. The box reads it from
 * ffmpeg's log; the tab computes it over sampled stills.
 */

import { visionStrideSec } from "@/lib/source/vision/density";
import { coarseSampleTimes } from "@/lib/vision/clip-fallback";

export const TIMELINE_LONG_SIDE = 768;
export const MAX_TIMELINE_TIMES = 120;
export const MAX_TIMELINE_WINDOWS = 8;
export const SCENE_MIN_SCORE = 0.3;
/** New captions per onMoments call. */
export const MOMENT_CHUNK = 8;
/** Two keyframes closer than this are one. */
export const KEYFRAME_MIN_GAP_SEC = 1.5;

/** One still's describe answer: the caption, and what the model said of the place, the action, the tone and the framing. */
export interface FrameDescription {
	caption: string;
	setting?: string;
	action?: string;
	mood?: string;
	camera?: string;
	/** Named public figures the model recognised; present only when it named some. */
	people?: string[];
	logos?: string[];
	products?: string[];
	/** Visible text in reading order; present only when there was some. */
	onScreenText?: string;
}

/** The describe fields that name things or read text: lists of names, and one line of text. */
export const DESCRIPTION_LIST_FIELDS = ["people", "logos", "products"] as const;

/** A describe answer's lists and on-screen text, cleaned: strings deduplicated case-insensitively, 12 names at most, text one line. */
export function describeDetails(raw: Record<string, unknown> | null | undefined): Pick<FrameDescription, "people" | "logos" | "products" | "onScreenText"> {
	const out: Pick<FrameDescription, "people" | "logos" | "products" | "onScreenText"> = {};
	if (!raw) return out;
	for (const key of DESCRIPTION_LIST_FIELDS) {
		const list = raw[key];
		if (!Array.isArray(list)) continue;
		const seen = new Set<string>();
		const names: string[] = [];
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

export interface TimelineFrame {
	t: number;
	/** The caption; every reader of a timeline reads this. */
	description: string;
	imageUrl?: string;
	/** The whole describe answer, when the describer returned one. */
	structured?: FrameDescription;
}

export interface SceneChange {
	t: number;
	score: number;
}

export interface ClipTimeline {
	durationSec: number;
	frames: TimelineFrame[];
	sceneChanges: SceneChange[];
	/** How many of `frames` came from `existing` rather than this run. */
	existingCount: number;
	/** The first onMoments failure; the run went on and `frames` has every caption. */
	momentsError?: string;
	/** Times the describer gave nothing usable for: a later run tries them again. */
	missedTimes?: number[];
}

/** The box's coarse list: the app's spacing, capped at 120 stills. */
export function timelineSampleTimes(durationSec: number): number[] {
	return coarseSampleTimes(durationSec).slice(0, MAX_TIMELINE_TIMES);
}

export function finiteTimes(raw: unknown, limit: number = MAX_TIMELINE_TIMES): number[] {
	if (!Array.isArray(raw)) return [];
	const times: number[] = [];
	const seen = new Set<string>();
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

export function finiteWindows(raw: unknown): Array<{ fromSec: number; toSec: number }> {
	if (!Array.isArray(raw)) return [];
	const windows: Array<{ fromSec: number; toSec: number }> = [];
	for (const item of raw as Array<Record<string, unknown>>) {
		if (!item || typeof item !== "object") continue;
		const fromSec = Number(item.fromSec);
		const toSec = Number(item.toSec);
		if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) continue;
		windows.push({ fromSec, toSec });
		if (windows.length >= MAX_TIMELINE_WINDOWS) break;
	}
	return windows;
}

/** "Every 5 seconds": 0, 5, 10… inside the video, 120 at most. Empty for a spacing that is not a positive number. */
export function everySecTimes(everySec: unknown, durationSec: number): number[] {
	const step = typeof everySec === "number" ? everySec : Number(everySec);
	if (!Number.isFinite(step) || step <= 0) return [];
	const end = Math.max(0, durationSec);
	const times: number[] = [];
	for (let t = 0; t <= end && times.length < MAX_TIMELINE_TIMES; t += step) times.push(Math.round(t * 1000) / 1000);
	return times;
}

/** The times a timeline describes: the asked ones, a spacing, none with only windows, else the coarse list. */
export function timelineTimes(opts: { times?: unknown; everySec?: unknown; windows?: unknown; durationSec: number; allTimes?: boolean }): number[] {
	const asked = Array.isArray(opts.times) && opts.times.length ? opts.times : null;
	const spaced = asked ? null : everySecTimes(opts.everySec, opts.durationSec);
	const windows = finiteWindows(opts.windows);
	return finiteTimes(
		asked ?? (spaced?.length ? spaced : windows.length ? [] : timelineSampleTimes(opts.durationSec)),
		opts.allTimes ? Number.POSITIVE_INFINITY : MAX_TIMELINE_TIMES,
	);
}

/**
 * Mean absolute difference of two RGBA stills in 8-bit units, alpha skipped:
 * what ffmpeg's scene detector calls mafd (SAD over the samples, divided by
 * their count).
 */
export function meanFrameDifference(prev: ArrayLike<number>, cur: ArrayLike<number>): number {
	const n = Math.min(prev.length, cur.length);
	if (n === 0) return 0;
	let sad = 0;
	let count = 0;
	for (let i = 0; i < n; i += 4) {
		sad += Math.abs(prev[i] - cur[i]) + Math.abs(prev[i + 1] - cur[i + 1]) + Math.abs(prev[i + 2] - cur[i + 2]);
		count += 3;
	}
	return count === 0 ? 0 : sad / count;
}

/** ffmpeg's scene score from this frame's mafd and the previous one: min(mafd, |mafd − prev|) / 100, clipped to [0, 1]. */
export function sceneScore(mafd: number, prevMafd: number | null): number {
	const diff = prevMafd == null ? mafd : Math.abs(mafd - prevMafd);
	return Math.max(0, Math.min(1, Math.min(mafd, diff) / 100));
}

/** The longest a keyframe walk goes without a still: one every 1 to 4 s (lib/source/vision/density.ts). */
export function keyframeFloorSec(durationSec: number): number {
	return visionStrideSec(durationSec);
}

/**
 * The stills worth describing: every scene change, with a time within
 * `minGapSec` of a stronger one dropped, and between them as many evenly
 * spaced stills as keep every gap to keyframeFloorSec or less. No limit on the
 * count. A cut that close to the start stands in for the still at 0. Ascending.
 */
export function keyframeTimes(opts: {
	durationSec: number;
	sceneChanges?: Array<{ t: number; score?: number }>;
	minGapSec?: number;
}): number[] {
	const d = Number(opts.durationSec);
	const durationSec = Number.isFinite(d) && d > 0 ? d : 0;
	const gap = typeof opts.minGapSec === "number" && opts.minGapSec >= 0 ? opts.minGapSec : KEYFRAME_MIN_GAP_SEC;
	const round = (t: number) => Math.round(t * 1000) / 1000;
	const near = (kept: number[], t: number) => kept.some((k) => Math.abs(k - t) < gap);
	const ranked = (Array.isArray(opts.sceneChanges) ? opts.sceneChanges : [])
		.map((change) => ({ t: Number(change?.t), score: Number(change?.score) || 0 }))
		.filter((change) => Number.isFinite(change.t) && change.t >= 0 && (durationSec === 0 || change.t <= durationSec))
		.sort((a, b) => b.score - a.score || a.t - b.t);
	const cuts: number[] = [];
	for (const change of ranked) {
		const t = round(change.t);
		if (!near(cuts, t)) cuts.push(t);
	}
	cuts.sort((a, b) => a - b);
	const step = keyframeFloorSec(durationSec);
	const out: number[] = [];
	const fill = (from: number, to: number) => {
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
 * `maxWindows` longer ones. Contiguous, from 0 to the end.
 */
export function sceneWindows(durationSec: number, maxWindows = MAX_TIMELINE_WINDOWS, maxWindowSec = 600): Array<{ fromSec: number; toSec: number }> {
	const d = Number(durationSec);
	if (!Number.isFinite(d) || d <= 0) return [];
	const most = Number.isFinite(maxWindows) && maxWindows >= 1 ? Math.floor(maxWindows) : MAX_TIMELINE_WINDOWS;
	const longest = Number.isFinite(maxWindowSec) && maxWindowSec > 0 ? maxWindowSec : 600;
	const count = Math.min(most, Math.ceil(d / longest));
	const size = d / count;
	const edge = (i: number) => (i >= count ? d : Math.round(i * size * 1000) / 1000);
	const windows: Array<{ fromSec: number; toSec: number }> = [];
	for (let i = 0; i < count; i += 1) windows.push({ fromSec: edge(i), toSec: edge(i + 1) });
	return windows;
}

const DESCRIPTION_FIELDS = ["setting", "action", "mood", "camera"] as const;

/** A time's key: milliseconds, so two times that round to the same 3 dp match. */
function timeKey(t: number): number {
	return Math.round(t * 1000);
}

/** A describer's answer → the caption, and the structured copy when it gave an object. */
function readDescription(raw: unknown): { description: string; structured?: FrameDescription } {
	if (!raw || typeof raw !== "object") return { description: String(raw ?? "").trim() };
	const obj = raw as Record<string, unknown>;
	const caption = typeof obj.caption === "string" ? obj.caption.trim() : "";
	const structured: FrameDescription = { caption };
	for (const key of DESCRIPTION_FIELDS) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) structured[key] = value.trim();
	}
	Object.assign(structured, describeDetails(obj));
	return { description: caption, structured };
}

/** Frames from an earlier run, cleaned: a time and a caption each, the first per time, in time order. */
function seedFrames(raw: unknown): TimelineFrame[] {
	if (!Array.isArray(raw)) return [];
	const byTime = new Map<number, TimelineFrame>();
	for (const item of raw as Array<Record<string, unknown> | null>) {
		if (!item || typeof item !== "object") continue;
		const t = item.t;
		const description = typeof item.description === "string" ? item.description.trim() : "";
		if (typeof t !== "number" || !Number.isFinite(t) || t < 0 || !description) continue;
		const key = timeKey(t);
		if (byTime.has(key)) continue;
		const frame: TimelineFrame = { t: key / 1000, description };
		if (typeof item.imageUrl === "string" && item.imageUrl) frame.imageUrl = item.imageUrl;
		const { structured } = readDescription(item.structured);
		if (structured) frame.structured = structured;
		byTime.set(key, frame);
	}
	return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/**
 * Describe `times` and collect the cuts inside `windows`, as the box's
 * buildClipTimeline does. `extractFrame`, `describeFrame`, `uploadFrame`
 * and `sceneChanges` are the caller's (ffmpeg + Qwen3-VL on the box, the
 * video element + the picture model in a tab). `describeFrame` answers with
 * the caption or the whole describe object; an empty caption adds no frame.
 *
 * `existing` frames (an earlier run's) are kept, and their times, matched
 * to 3 dp, count as done without a describe; one past `durationSec` is
 * dropped. `onMoments` gets each MOMENT_CHUNK newly captioned frames, then
 * the rest when the describing ends (also when it throws); a failing call
 * does not stop the run and comes back as `momentsError`.
 */
export async function buildClipTimeline<F>(opts: {
	durationSec: number;
	times?: unknown;
	/** A keyframe walk: every time in `times`, past the 120 an asked-for list gets. */
	allTimes?: boolean;
	everySec?: unknown;
	windows?: unknown;
	keepImages?: boolean;
	existing?: TimelineFrame[] | null;
	onMoments?: ((frames: TimelineFrame[]) => Promise<void> | void) | null;
	onProgress?: (info: { done: number; total: number; message: string }) => void;
	extractFrame: (t: number) => Promise<F>;
	describeFrame: (frame: F) => Promise<string | FrameDescription | null | undefined>;
	uploadFrame?: ((frame: F, t: number) => Promise<string | null>) | null;
	sceneChanges: (fromSec: number, toSec: number) => Promise<SceneChange[]>;
}): Promise<ClipTimeline> {
	const durationSec = Number(opts.durationSec) || 0;
	const times = timelineTimes({ times: opts.times, everySec: opts.everySec, windows: opts.windows, durationSec, allTimes: opts.allTimes });
	const windows = finiteWindows(opts.windows);
	// A clip's existing frames come from its whole source file: none past its end.
	const seeded = seedFrames(opts.existing).filter((frame) => durationSec <= 0 || frame.t <= durationSec);
	const seen = new Set(seeded.map((frame) => timeKey(frame.t)));
	const todo = times.filter((t) => !seen.has(timeKey(t)));
	const fresh: TimelineFrame[] = [];
	const total = times.length + windows.length;
	let done = times.length - todo.length;
	if (done > 0) opts.onProgress?.({ done, total, message: `Resuming: ${done} already described` });
	let pending: TimelineFrame[] = [];
	let momentsError: string | undefined;
	const missedTimes: number[] = [];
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
			done += 1;
			opts.onProgress?.({ done, total, message: `Describing ${t}s` });
			const frame = await opts.extractFrame(t);
			const { description, structured } = readDescription(await opts.describeFrame(frame));
			if (!description) {
				missedTimes.push(t);
				continue;
			}
			const row: TimelineFrame = { t, description };
			if (opts.keepImages && opts.uploadFrame) {
				const imageUrl = await opts.uploadFrame(frame, t);
				if (imageUrl) row.imageUrl = imageUrl;
			}
			if (structured) row.structured = structured;
			fresh.push(row);
			pending.push(row);
			if (pending.length >= MOMENT_CHUNK) await flush();
		}
	} catch (error) {
		// What was captioned before the failure is the next run's `existing`.
		await flush();
		throw error;
	}
	await flush();
	const sceneChanges: SceneChange[] = [];
	for (const window of windows) {
		done += 1;
		opts.onProgress?.({ done, total, message: `Scene changes ${window.fromSec}s–${window.toSec}s` });
		try {
			sceneChanges.push(...(await opts.sceneChanges(window.fromSec, window.toSec)));
		} catch {
			// A window that cannot be read adds nothing, as on the box.
		}
	}
	const frames = [...seeded, ...fresh].sort((a, b) => a.t - b.t);
	const timeline: ClipTimeline = { durationSec, frames, sceneChanges, existingCount: seeded.length };
	if (momentsError !== undefined) timeline.momentsError = momentsError;
	if (missedTimes.length) timeline.missedTimes = missedTimes;
	return timeline;
}
