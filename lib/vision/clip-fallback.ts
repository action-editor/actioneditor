/**
 * Scene timeline for a file whose transcript has no usable speech.
 * Spoken files stay on word timestamps. This module plans samples, stores
 * frame lines, and turns those lines into clip ideas that may ask for a
 * tighter look between two times.
 */

import { ideasTranscriptGate } from "@/lib/clip/transcript-gate";

export type VisionFrame = {
	t: number;
	description: string;
	image_url?: string;
};

export type RefineWindow = {
	everySec: number;
	fromSec: number;
	toSec: number;
};

export type VisionClipIdea = {
	title: string;
	reason: string;
	text: string;
	score: number;
	hook_quality: number;
	completeness: number;
	engagement: number;
	suggested_platform: string;
	detection_method: "heuristic";
	word_count: number;
	start_sec: number;
	end_sec: number;
	refine?: { start?: RefineWindow; end?: RefineWindow };
};

export type SceneChange = { t: number; score: number };

export const REFINE_MIN_STEP_SEC = 1;
export const REFINE_MAX_FRAMES = 24;
/** One edge, not the whole file. A minute at 5s is 13 frames. */
export const REFINE_MAX_WINDOW_SEC = 90;

const FEW_CONTENT_WORDS = 4;

const HALLUCINATION =
	/^(you|yeah|hmm+|uh+|um+|typing|blank_audio|blank audio|music|silence|applause|noise)$/i;

export function isSpeechlessTranscript(input: {
	status?: string | null;
	text?: string | null;
	wordCount?: number;
}): boolean {
	if (input.status === "skipped") return true;
	if (input.status !== "done") return false;
	const text = String(input.text ?? "")
		.trim()
		.toLowerCase()
		.replace(/\s+/g, " ");
	if (!text) return (input.wordCount ?? 0) < 10;
	const tokens = text
		.split(" ")
		.map((word) => word.replace(/^[[(]+|[)\]]+$/g, ""))
		.filter(Boolean);
	const content = tokens.filter((word) => !HALLUCINATION.test(word));
	return content.length < FEW_CONTENT_WORDS;
}

/**
 * Spoken files keep today's gate. A finished speechless file, or a file with
 * no transcript and a stored scene list, takes the scene path. A transcript
 * that is still running stays on wait.
 */
export function clipSourceGate(input: {
	status?: string | null;
	text?: string | null;
	wordCount: number;
	visionFrameCount?: number;
}): "use" | "wait" | "missing" | "vision" {
	if (
		isSpeechlessTranscript({
			status: input.status,
			text: input.text,
			wordCount: input.wordCount,
		})
	) {
		return "vision";
	}
	const spoken = ideasTranscriptGate(input.status ?? undefined, input.wordCount);
	if (spoken === "use" || spoken === "wait") return spoken;
	if ((input.visionFrameCount ?? 0) >= 2) return "vision";
	return spoken;
}

/** First-pass spacing. Short raws stay coarser than one frame per second. */
export function coarseStepSec(durationSec: number): number {
	if (!(durationSec > 0)) return 1;
	if (durationSec > 15 * 60) return 60;
	if (durationSec > 5 * 60) return 30;
	if (durationSec > 2 * 60) return 15;
	if (durationSec > 60) return 10;
	if (durationSec >= 30) return 5;
	if (durationSec >= 10) return 3;
	return 1;
}

export function coarseSampleTimes(durationSec: number): number[] {
	if (!(durationSec > 0)) return [];
	const step = coarseStepSec(durationSec);
	const times: number[] = [];
	for (let t = 0; t < durationSec; t += step) {
		times.push(roundSec(t));
		if (times.length >= 600) break;
	}
	return times;
}

export function normalizeVisionFrames(raw: unknown): VisionFrame[] {
	return mergeVisionFrames([], raw);
}

export function mergeVisionFrames(
	existing: unknown,
	incoming: unknown,
): VisionFrame[] {
	const map = new Map<number, VisionFrame>();
	for (const frame of listFrames(existing)) map.set(frame.t, frame);
	for (const frame of listFrames(incoming)) {
		const prev = map.get(frame.t);
		map.set(frame.t, {
			t: frame.t,
			description: frame.description,
			...(frame.image_url || prev?.image_url
				? { image_url: frame.image_url ?? prev?.image_url }
				: {}),
		});
	}
	return [...map.values()].sort((a, b) => a.t - b.t);
}

export function formatSceneLines(frames: VisionFrame[]): string {
	return normalizeVisionFrames(frames)
		.map((frame) => `${frame.t}s: ${frame.description}`)
		.join("\n");
}

/**
 * Sample times inside matched clips that do not already have a scene line.
 * A covered span adds nothing, so a spoken file is not described end to end.
 */
export function timesInsideSpans(
	spans: Array<{ start_sec: number; end_sec: number }>,
	existing: unknown,
	stepSec = 5,
	maxTimes = 40,
): number[] {
	const frames = normalizeVisionFrames(existing);
	const times: number[] = [];
	const seen = new Set<string>();
	for (const span of spans) {
		if (!(span.end_sec > span.start_sec)) continue;
		const covered = frames.some(
			(frame) => frame.t >= span.start_sec - 1 && frame.t <= span.end_sec + 1,
		);
		if (covered) continue;
		const step = Math.max(1, stepSec);
		for (let t = span.start_sec; t <= span.end_sec && times.length < maxTimes; t += step) {
			const rounded = Math.round(t * 1000) / 1000;
			const key = rounded.toFixed(3);
			if (seen.has(key)) continue;
			seen.add(key);
			times.push(rounded);
		}
	}
	return times;
}

/** Descriptions whose time falls inside a matched clip, with a one-second pad. */
export function sceneLinesForSpan(
	frames: unknown,
	startSec: number,
	endSec: number,
): string {
	const start = Math.max(0, startSec - 1);
	const end = endSec + 1;
	const inside = normalizeVisionFrames(frames).filter(
		(frame) => frame.t >= start && frame.t <= end,
	);
	return formatSceneLines(inside);
}

export type CappedRefine =
	| {
			accepted: true;
			everySec: number;
			fromSec: number;
			toSec: number;
			times: number[];
	  }
	| { accepted: false; reason: "whole_file" | "too_many_frames" | "empty" };

/** Reject a window that would read the whole file one second at a time. */
export function capRefineWindow(
	request: RefineWindow,
	durationSec: number,
): CappedRefine {
	const fromSec = Math.max(0, request.fromSec);
	const upper =
		durationSec > 0 ? Math.min(durationSec, request.toSec) : request.toSec;
	const toSec = upper;
	if (!(toSec > fromSec)) return { accepted: false, reason: "empty" };
	const span = toSec - fromSec;
	if (durationSec > 0 && span >= durationSec * 0.9) {
		return { accepted: false, reason: "whole_file" };
	}
	if (span > REFINE_MAX_WINDOW_SEC) {
		return { accepted: false, reason: "whole_file" };
	}
	const everySec = Math.max(
		REFINE_MIN_STEP_SEC,
		Number.isFinite(request.everySec) ? request.everySec : REFINE_MIN_STEP_SEC,
	);
	const count = Math.floor(span / everySec) + 1;
	if (count > REFINE_MAX_FRAMES) {
		return { accepted: false, reason: "too_many_frames" };
	}
	const times: number[] = [];
	for (let t = fromSec; t <= toSec + 1e-6; t += everySec) {
		times.push(roundSec(Math.min(t, toSec)));
	}
	return { accepted: true, everySec, fromSec, toSec, times };
}

/**
 * ffmpeg scene score is the clock. The vision model is only asked about a
 * new shot, not every grid time that looks the same.
 */
export function sceneDetectArgs(
	inputPath: string,
	fromSec: number,
	toSec: number,
): string[] {
	return [
		"-hide_banner",
		"-copyts",
		"-ss",
		String(fromSec),
		"-to",
		String(toSec),
		"-i",
		inputPath,
		"-vf",
		"select='gt(scene,0.3)',showinfo",
		"-an",
		"-f",
		"null",
		"-",
	];
}

export function parseSceneScoreLog(log: string, minScore = 0.3): SceneChange[] {
	const changes: SceneChange[] = [];
	let pendingTime: number | null = null;
	for (const line of log.split("\n")) {
		const timeMatch = /pts_time:([0-9.]+)/.exec(line);
		const scoreMatch = /scene_score[=:]([0-9.]+)/.exec(line);
		if (timeMatch) pendingTime = Number(timeMatch[1]);
		if (!scoreMatch || pendingTime == null) continue;
		const score = Number(scoreMatch[1]);
		if (score >= minScore) changes.push({ t: roundSec(pendingTime), score });
		pendingTime = null;
	}
	return changes;
}

/** Keep the scene-change times inside a capped window. */
export function visionTimesForChanges(
	capped: CappedRefine,
	changes: SceneChange[],
): number[] {
	if (!capped.accepted) return [];
	const inside = changes.filter(
		(change) => change.t >= capped.fromSec && change.t <= capped.toSec,
	);
	if (inside.length === 0) return capped.times;
	return inside.map((change) => change.t);
}

/**
 * Times the vision model should read inside one refine window.
 * A window with no scene change adds nothing: the coarse cut stays.
 * A change is described, then every 1s in the gap that moved.
 */
export function refineDescribeTimes(
	window: RefineWindow,
	changes: SceneChange[],
	durationSec: number,
): number[] {
	const capped = capRefineWindow(window, durationSec);
	if (!capped.accepted) return [];
	const inside = changes.filter(
		(change) => change.t >= capped.fromSec && change.t <= capped.toSec,
	);
	if (inside.length === 0) return [];
	const times = new Set<number>();
	for (const change of inside) {
		times.add(change.t);
		const follow = followUpOneSecondWindow(change.t, 5, durationSec);
		if (!follow.accepted) continue;
		for (const t of follow.times) times.add(t);
	}
	return [...times].sort((a, b) => a - b);
}

/** After a 5s pass finds the cut, look every 1s inside that gap only. */
export function followUpOneSecondWindow(
	changeSec: number,
	gapSec: number,
	durationSec: number,
): CappedRefine {
	const gap = Math.max(REFINE_MIN_STEP_SEC, Math.min(gapSec, 5));
	return capRefineWindow(
		{
			everySec: 1,
			fromSec: Math.max(0, changeSec - gap),
			toSec: changeSec,
		},
		durationSec,
	);
}

export function ideasFromSceneLines(
	frames: unknown,
	options?: {
		minDurationSec?: number;
		maxDurationSec?: number;
		maxSegments?: number;
		durationSec?: number;
	},
): VisionClipIdea[] {
	const sorted = normalizeVisionFrames(frames);
	if (sorted.length < 2) return [];
	const minDur = options?.minDurationSec ?? 8;
	const maxDur = options?.maxDurationSec ?? 90;
	const maxSegments = Math.max(1, options?.maxSegments ?? 4);
	const duration =
		options?.durationSec && options.durationSec > 0
			? options.durationSec
			: sorted[sorted.length - 1].t;
	const step = medianGap(sorted);
	const ideas: VisionClipIdea[] = [];
	let cursor = 0;
	for (let i = 1; i < sorted.length && ideas.length < maxSegments; i++) {
		if (sorted[i].t < cursor) continue;
		if (sameText(sorted[i].description, sorted[i - 1].description)) continue;
		const start = sorted[i].t;
		let end = 0;
		for (let j = i + 1; j < sorted.length; j++) {
			const span = sorted[j].t - start;
			if (span > maxDur) break;
			end = sorted[j].t;
			if (span >= minDur) break;
		}
		if (end - start < minDur || end - start > maxDur) continue;
		if (ideas.some((prev) => prev.end_sec > start && prev.start_sec < end))
			continue;
		const text = sorted
			.filter((frame) => frame.t >= start && frame.t <= end)
			.map((frame) => frame.description)
			.join(" ");
		ideas.push(makeIdea(start, end, text, step, duration));
		cursor = end;
	}
	return ideas.map((idea) => resolveIdeaBounds(idea, sorted));
}

export function resolveIdeaBounds(
	idea: VisionClipIdea,
	frames: unknown,
): VisionClipIdea {
	const sorted = normalizeVisionFrames(frames);
	let start = idea.start_sec;
	let end = idea.end_sec;
	const refine = { ...idea.refine };
	if (refine.start) {
		const snapped = snapToDescriptionChange(refine.start, sorted);
		if (snapped != null && snapped < end) {
			start = snapped;
			delete refine.start;
		}
	}
	if (refine.end) {
		const snapped = snapToDescriptionChange(refine.end, sorted);
		if (snapped != null && snapped > start) {
			end = snapped;
			delete refine.end;
		}
	}
	if (end - start < 1) return idea;
	const next: VisionClipIdea = { ...idea, start_sec: start, end_sec: end };
	if (refine.start || refine.end) next.refine = refine;
	return next;
}

export function refineReadTimes(
	ideas: VisionClipIdea[],
	durationSec: number,
	frames: unknown,
): number[] {
	const have = new Set(normalizeVisionFrames(frames).map((frame) => frame.t));
	const times: number[] = [];
	for (const idea of ideas) {
		for (const window of [idea.refine?.start, idea.refine?.end]) {
			if (!window) continue;
			const capped = capRefineWindow(window, durationSec);
			if (!capped.accepted) continue;
			for (const t of capped.times) {
				if (!have.has(t)) times.push(t);
			}
		}
	}
	return [...new Set(times)].sort((a, b) => a - b);
}

export function visionClipPlan(input: {
	frames: unknown;
	durationSec: number | null;
	minDurationSec?: number;
	maxDurationSec?: number;
	maxSegments?: number;
}):
	| {
			kind: "needs_samples";
			sampleEverySec: number | null;
			sampleTimes: number[];
	  }
	| { kind: "ideas"; ideas: VisionClipIdea[]; refineReads: number[] } {
	const frames = normalizeVisionFrames(input.frames);
	if (frames.length < 2) {
		const durationSec = input.durationSec ?? 0;
		return {
			kind: "needs_samples",
			sampleEverySec: durationSec > 0 ? coarseStepSec(durationSec) : null,
			sampleTimes: coarseSampleTimes(durationSec),
		};
	}
	const durationSec =
		input.durationSec && input.durationSec > 0
			? input.durationSec
			: frames[frames.length - 1].t;
	const ideas = ideasFromSceneLines(frames, {
		minDurationSec: input.minDurationSec,
		maxDurationSec: input.maxDurationSec,
		maxSegments: input.maxSegments,
		durationSec,
	});
	return {
		kind: "ideas",
		ideas,
		refineReads: refineReadTimes(ideas, durationSec, frames),
	};
}

function makeIdea(
	start: number,
	end: number,
	text: string,
	step: number,
	durationSec: number,
): VisionClipIdea {
	const title = text.split(" ").slice(0, 8).join(" ") || "Scene clip";
	const idea: VisionClipIdea = {
		title,
		reason: "Scene change with no usable speech",
		text,
		score: 0.7,
		hook_quality: 7,
		completeness: 7,
		engagement: 7,
		suggested_platform: "all",
		detection_method: "heuristic",
		word_count: 0,
		start_sec: start,
		end_sec: end,
	};
	if (step > 5) {
		const startWindow = acceptEdge(
			{ everySec: 5, fromSec: Math.max(0, start - step), toSec: start },
			durationSec,
		);
		const endWindow = acceptEdge(
			{ everySec: 5, fromSec: end, toSec: Math.min(durationSec, end + step) },
			durationSec,
		);
		if (startWindow || endWindow) {
			idea.refine = {
				...(startWindow ? { start: startWindow } : {}),
				...(endWindow ? { end: endWindow } : {}),
			};
		}
	}
	return idea;
}

function acceptEdge(
	request: RefineWindow,
	durationSec: number,
): RefineWindow | undefined {
	const capped = capRefineWindow(request, durationSec);
	if (!capped.accepted) return undefined;
	return {
		everySec: capped.everySec,
		fromSec: capped.fromSec,
		toSec: capped.toSec,
	};
}

function snapToDescriptionChange(
	window: RefineWindow,
	frames: VisionFrame[],
): number | null {
	let prev: string | null = null;
	for (const frame of frames) {
		if (frame.t <= window.fromSec) {
			prev = frame.description;
			continue;
		}
		if (frame.t >= window.toSec) break;
		if (prev != null && !sameText(frame.description, prev)) return frame.t;
		prev = frame.description;
	}
	return null;
}

function listFrames(raw: unknown): VisionFrame[] {
	if (!Array.isArray(raw)) return [];
	const frames: VisionFrame[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as {
			t?: unknown;
			description?: unknown;
			image_url?: unknown;
		};
		const t = typeof row.t === "number" ? row.t : Number(row.t);
		const description =
			typeof row.description === "string" ? row.description.trim() : "";
		if (!Number.isFinite(t) || t < 0 || !description) continue;
		const frame: VisionFrame = {
			t: roundSec(t),
			description: description.slice(0, 500),
		};
		if (typeof row.image_url === "string" && row.image_url.trim()) {
			frame.image_url = row.image_url.trim();
		}
		frames.push(frame);
	}
	return frames;
}

function medianGap(frames: VisionFrame[]): number {
	const gaps: number[] = [];
	for (let i = 1; i < frames.length; i++) {
		const gap = frames[i].t - frames[i - 1].t;
		if (gap > 0) gaps.push(gap);
	}
	if (gaps.length === 0) return 0;
	gaps.sort((a, b) => a - b);
	return gaps[Math.floor(gaps.length / 2)];
}

function sameText(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function roundSec(n: number): number {
	return Math.round(n * 1000) / 1000;
}
